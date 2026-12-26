/**
 * 微信已下载文件的只读归档引擎（M1-C1..C4 / W1..W4）。
 *
 * 红线：
 * - 微信原目录只读：只以共享读方式打开源文件，绝不写入、重命名、删除或修改源文件属性；
 * - 原样层 wechat/raw 只读：所有副本写入由本引擎按计算出的路径完成，其他工具写入 raw 一律拒绝；
 * - 不自动抓取聊天记录、不解密微信数据库、不 Hook/注入微信进程、不做 UI 自动化、不读取微信数据目录；不推断文件属于哪个聊天；
 * - 未下载的文件不在归档范围（只复制源目录中已存在的普通文件）。
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, stat, unlink, utimes } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { DEFAULT_ALLOWED_EXTENSIONS, DEFAULT_BACKUP_LOOKBACK_DAYS } from '../core/config.js';
import type { ToolCtx } from '../tools/types.js';
import {
  checkExcluded,
  classifyKind,
  isAllowedExtension,
  isExcludedDirectory,
  monthFromDate,
  monthFromSegments,
  normalizeAllowedExtensions,
} from './exclude.js';
import {
  listRawManifestLocations,
  parseRawManifest,
  removeFileIfExists,
  writeRawManifest,
} from './manifest.js';
import {
  isInsideOrEqual,
  resolveArchiveRel,
  resolveSourceDirs,
  toPosix,
  wechatPaths,
} from './paths.js';
import type { ArchiveReport, PendingRetrySample, RawManifestRow, WechatKind } from './types.js';

const CHUNK_SIZE = 64 * 1024;
const DEFAULT_STABILITY_DELAY_MS = 50;

export interface ReadHandle {
  read(buffer: Buffer, offset: number, length: number, position: number | null): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

export interface ArchiveHooks {
  sleep?: (ms: number) => Promise<void>;
  /** 共享读打开源文件；测试可注入以确定性模拟独占占用（EPERM/EACCES/EBUSY）。 */
  openRead?: (filePath: string) => Promise<ReadHandle>;
  stabilityDelayMs?: number;
}

export interface ArchiveOptions {
  /** 回溯天数覆盖（0 表示不限）；缺省取 config.wechat.backupPolicy.lookbackDays，再缺省 105。 */
  lookbackDays?: number;
  /** 当前时间（测试注入用）；缺省取系统时间。 */
  now?: Date | number;
}

interface WalkPolicy {
  allowedExtensions: Set<string>;
  /** 修改时间下界（epoch 毫秒）；null 表示不限。 */
  minMtimeMs: number | null;
}

interface WalkStats {
  excluded: number;
  excludedByExtension: number;
  excludedByAge: number;
  failed: ArchiveReport['failed'];
}

function defaultOpenRead(filePath: string): Promise<ReadHandle> {
  // fs.open(..., 'r') 走 libuv 默认共享模式（FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE），
  // 不独占、不修改源文件任何属性。
  return open(filePath, 'r').then((handle) => ({
    read: (buffer: Buffer, offset: number, length: number, position: number | null) =>
      handle.read(buffer, offset, length, position),
    close: () => handle.close(),
  }));
}

/** Windows 上被独占锁定 / 无读权限时 Node 的错误码；对应需求里的 PermissionError 语义。 */
export function isBusyError(err: unknown): boolean {
  const candidate = err as (NodeJS.ErrnoException & { name?: string }) | undefined;
  const code = candidate?.code;
  return (
    code === 'EPERM' ||
    code === 'EACCES' ||
    code === 'EBUSY' ||
    code === 'ETXTBSY' ||
    candidate?.name === 'PermissionError'
  );
}

function errorCode(err: unknown): string {
  return (err as NodeJS.ErrnoException | undefined)?.code ?? 'ERROR';
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function sourceKey(sourcePath: string): string {
  const resolved = resolve(sourcePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function safeFileName(name: string): string {
  const cleaned = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim();
  const fallback = cleaned === '' ? 'unnamed' : cleaned;
  if (fallback.length <= 180) return fallback;
  const ext = extname(fallback);
  return `${fallback.slice(0, 180 - ext.length)}${ext}`;
}

function insertHashSuffix(rel: string, tag: string): string {
  const ext = extname(rel);
  return `${rel.slice(0, rel.length - ext.length)}__${tag}${ext}`;
}

interface SourceCandidate {
  sourcePath: string;
  relSegments: string[];
  fileName: string;
  size: number;
  mtimeMs: number;
}

interface MonthState {
  key: string;
  layout: string;
  month: string;
  monthDir: string;
  filePath: string;
  rows: RawManifestRow[];
  dirty: boolean;
  existed: boolean;
}

interface IndexedRow {
  row: RawManifestRow;
  state: MonthState;
}

interface StableCandidate extends SourceCandidate {
  size: number;
  mtimeMs: number;
  kind: WechatKind;
  month: string;
}

async function walkDirectory(
  dir: string,
  relSegments: string[],
  emit: (candidate: SourceCandidate) => void,
  stats: WalkStats,
  policy: WalkPolicy,
): Promise<void> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    stats.failed.count += 1;
    if (stats.failed.samples.length < 10) {
      stats.failed.samples.push({ path: dir, error: `${errorCode(err)}: 无法读取源目录（保持只读跳过）` });
    }
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const nextRel = [...relSegments, entry.name];
    const nextAbs = join(dir, entry.name);
    // 符号链接（含 Windows 重解析点）一律跳过：不跟随，避免越出源目录或形成环。
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (isExcludedDirectory(nextRel)) {
        stats.excluded += 1;
        continue;
      }
      await walkDirectory(nextAbs, nextRel, emit, stats, policy);
      continue;
    }
    if (!entry.isFile()) continue;
    const decision = checkExcluded(nextRel);
    if (decision.excluded) {
      stats.excluded += 1;
      continue;
    }
    // 扩展名白名单在 lstat 之前判定，不符的文件不触碰属性、不参与后续复制。
    if (!isAllowedExtension(entry.name, policy.allowedExtensions)) {
      stats.excludedByExtension += 1;
      continue;
    }
    let info: import('node:fs').Stats;
    try {
      info = await lstat(nextAbs);
    } catch (err) {
      stats.failed.count += 1;
      if (stats.failed.samples.length < 10) {
        stats.failed.samples.push({ path: nextAbs, error: `${errorCode(err)}: 无法读取文件属性` });
      }
      continue;
    }
    if (!info.isFile()) continue;
    // 回溯窗口按修改时间判定，早于窗口的文件在复制前跳过。
    if (policy.minMtimeMs !== null && Math.floor(info.mtimeMs) < policy.minMtimeMs) {
      stats.excludedByAge += 1;
      continue;
    }
    emit({
      sourcePath: resolve(nextAbs),
      relSegments: nextRel,
      fileName: entry.name,
      size: info.size,
      mtimeMs: Math.floor(info.mtimeMs),
    });
  }
}

async function hashSource(
  openRead: (filePath: string) => Promise<ReadHandle>,
  filePath: string,
  sizeHint: number,
): Promise<{ sha1: string; bytes: number; sizeChanged: boolean }> {
  const handle = await openRead(filePath);
  const hash = createHash('sha1');
  const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
  let bytes = 0;
  try {
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, CHUNK_SIZE, bytes);
      if (bytesRead <= 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      bytes += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return { sha1: hash.digest('hex'), bytes, sizeChanged: bytes !== sizeHint };
}

async function copySourceStream(
  openRead: (filePath: string) => Promise<ReadHandle>,
  sourcePath: string,
  targetPath: string,
  expectedSize: number,
  expectedMtimeMs: number,
): Promise<{ ok: true } | { ok: false; reason: 'busy' | 'unstable' | 'io'; code: string }> {
  let input: ReadHandle | null = null;
  let output: import('node:fs/promises').FileHandle | null = null;
  try {
    try {
      input = await openRead(sourcePath);
    } catch (err) {
      return { ok: false, reason: isBusyError(err) ? 'busy' : 'io', code: errorCode(err) };
    }
    if (existsSync(targetPath)) {
      // 副本可能被上次复制留成只读；覆盖前先清只读位。
      try {
        await chmod(targetPath, 0o644);
      } catch {
        // 忽略：稍后 open('w') 会给出明确错误。
      }
    }
    output = await open(targetPath, 'w', 0o644);
    const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
    let total = 0;
    for (;;) {
      const { bytesRead } = await input.read(buffer, 0, CHUNK_SIZE, total);
      if (bytesRead <= 0) break;
      let written = 0;
      while (written < bytesRead) {
        const result = await output.write(buffer, written, bytesRead - written);
        written += result.bytesWritten;
      }
      total += bytesRead;
    }
    await output.close();
    output = null;
    if (total !== expectedSize) {
      await safeUnlink(targetPath);
      return { ok: false, reason: 'unstable', code: 'ESIZECHANGED' };
    }
    try {
      const after = await stat(sourcePath);
      if (Math.floor(after.size) !== expectedSize || Math.floor(after.mtimeMs) !== expectedMtimeMs) {
        await safeUnlink(targetPath);
        return { ok: false, reason: 'unstable', code: 'ESIZECHANGED' };
      }
    } catch {
      await safeUnlink(targetPath);
      return { ok: false, reason: 'unstable', code: 'EVANISHED' };
    }
    await chmod(targetPath, 0o644);
    const mtimeDate = new Date(expectedMtimeMs);
    await utimes(targetPath, mtimeDate, mtimeDate);
    return { ok: true };
  } catch (err) {
    await safeUnlink(targetPath);
    return { ok: false, reason: isBusyError(err) ? 'busy' : 'io', code: errorCode(err) };
  } finally {
    try {
      if (input) await input.close();
    } catch {
      // 关闭源句柄失败不改变已完成复制的结果。
    }
    try {
      if (output) await output.close();
    } catch {
      // 忽略关闭错误（已进入清理路径）。
    }
  }
}

async function safeUnlink(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch {
    // 目标不存在或删除失败时保持幂等。
  }
}

function createEmptyReport(layout: string): ArchiveReport & { layout: string } {
  return {
    layout,
    added: 0,
    skipped: 0,
    duplicates: 0,
    excluded: 0,
    excludedByExtension: 0,
    excludedByAge: 0,
    pendingRetry: { count: 0, reasons: { locked: 0, unstable: 0 }, samples: [] },
    failed: { count: 0, samples: [] },
    manifestsWritten: [],
    messages: [],
  };
}

interface ArchiveResult extends ArchiveReport {
  layout: string;
  sourceDirs: string[];
  rawLane: string | null;
}

/**
 * 执行一次微信已下载文件只读归档。
 * 源目录为空 / 不可用时返回明确提示而不是抛出；单文件异常记入 failed / pendingRetry，不中断整体。
 */
export async function archiveWechat(
  ctx: ToolCtx,
  hooks: ArchiveHooks = {},
  options: ArchiveOptions = {},
): Promise<ArchiveResult> {
  const layout = ctx.config.wechat.layout;
  const policyConfig = ctx.config.wechat.backupPolicy;
  const lookbackDays =
    options.lookbackDays ?? policyConfig?.lookbackDays ?? DEFAULT_BACKUP_LOOKBACK_DAYS;
  const allowedExtensionList =
    policyConfig?.allowedExtensions && policyConfig.allowedExtensions.length > 0
      ? policyConfig.allowedExtensions
      : DEFAULT_ALLOWED_EXTENSIONS;
  const allowedExtensions = normalizeAllowedExtensions(allowedExtensionList);
  const nowRaw = options.now ?? Date.now();
  const nowMs = nowRaw instanceof Date ? nowRaw.getTime() : Number(nowRaw);
  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const walkPolicy: WalkPolicy = {
    allowedExtensions,
    minMtimeMs: lookbackDays === 0 ? null : effectiveNowMs - lookbackDays * 24 * 60 * 60 * 1000,
  };
  const report = createEmptyReport(layout);
  const paths = wechatPaths(ctx);
  const sourceDirs = resolveSourceDirs(ctx);
  const result: ArchiveResult = {
    ...report,
    sourceDirs,
    rawLane: paths ? paths.rawLane : null,
  };
  if (!paths) {
    result.messages.push('未配置归档根目录（inboxProjectRoot 缺失）；未执行归档。');
    return result;
  }
  if (sourceDirs.length === 0) {
    result.messages.push(
      '未配置微信源目录（wechat.sourceDirs 为空）：没有可归档的文件；未下载的文件不在归档范围，不自动抓取聊天记录、不解密微信数据库、不读取微信数据目录。',
    );
    return result;
  }

  const archive = paths.archive;
  const sleep = hooks.sleep ?? defaultSleep;
  const openRead = hooks.openRead ?? defaultOpenRead;
  const stabilityDelayMs = hooks.stabilityDelayMs ?? DEFAULT_STABILITY_DELAY_MS;
  const pendingSamples: PendingRetrySample[] = [];
  const addPending = (path: string, reason: 'locked' | 'unstable'): void => {
    result.pendingRetry.reasons[reason] += 1;
    result.pendingRetry.count += 1;
    if (pendingSamples.length < 20) pendingSamples.push({ path, reason });
  };
  const addFailure = (path: string, message: string): void => {
    result.failed.count += 1;
    if (result.failed.samples.length < 10) result.failed.samples.push({ path, error: message });
  };

  // 1. 载入既有月清单，建立去重索引（原路径 → 行；sha1 → 归档文件）。
  const states = new Map<string, MonthState>();
  const bySource = new Map<string, IndexedRow>();
  const byHash = new Map<string, IndexedRow>();

  const absOf = (archiveRelPath: string): string => resolveArchiveRel(archive, archiveRelPath);

  for (const location of listRawManifestLocations(archive)) {
    let rows: RawManifestRow[];
    try {
      rows = parseRawManifest(location.filePath);
    } catch (err) {
      addFailure(location.filePath, `${errorCode(err)}: 清单无法解析，已跳过`);
      continue;
    }
    const state: MonthState = {
      key: `${location.layout}/${location.month}`,
      layout: location.layout,
      month: location.month,
      monthDir: join(archive.wechatRaw, location.layout, location.month),
      filePath: location.filePath,
      rows,
      dirty: false,
      existed: true,
    };
    states.set(state.key, state);
    for (const row of rows) {
      if (row.archiveRelPath === '' || row.sha1 === '') continue;
      bySource.set(sourceKey(row.sourcePath), { row, state });
      if (row.status === 'archived' && existsSync(absOf(row.archiveRelPath))) {
        const current = byHash.get(row.sha1);
        if (!current || current.row.status !== 'archived') byHash.set(row.sha1, { row, state });
      }
    }
  }

  const getState = (monthLayout: string, month: string): MonthState => {
    const key = `${monthLayout}/${month}`;
    const existing = states.get(key);
    if (existing) return existing;
    const monthDir = join(archive.wechatRaw, monthLayout, month);
    const state: MonthState = {
      key,
      layout: monthLayout,
      month,
      monthDir,
      filePath: join(monthDir, 'manifest.csv'),
      rows: [],
      dirty: false,
      existed: false,
    };
    states.set(key, state);
    return state;
  };

  const findOtherHashRow = (sha1: string, exclude: RawManifestRow): IndexedRow | null => {
    for (const state of states.values()) {
      for (const row of state.rows) {
        if (row === exclude || row.sha1 !== sha1 || row.status !== 'archived') continue;
        if (existsSync(absOf(row.archiveRelPath))) return { row, state };
      }
    }
    return null;
  };

  const rowsReferencing = (archiveRelPath: string, exclude: RawManifestRow | null): RawManifestRow[] => {
    const found: RawManifestRow[] = [];
    for (const state of states.values()) {
      for (const row of state.rows) {
        if (row !== exclude && row.archiveRelPath === archiveRelPath) found.push(row);
      }
    }
    return found;
  };

  const addRow = (state: MonthState, row: RawManifestRow): void => {
    state.rows.push(row);
    state.dirty = true;
    bySource.set(sourceKey(row.sourcePath), { row, state });
    if (row.status === 'archived' && row.sha1 !== '' && existsSync(absOf(row.archiveRelPath))) {
      byHash.set(row.sha1, { row, state });
    }
  };

  const removeRow = (state: MonthState, row: RawManifestRow): void => {
    const index = state.rows.indexOf(row);
    if (index >= 0) {
      state.rows.splice(index, 1);
      state.dirty = true;
    }
    const key = sourceKey(row.sourcePath);
    if (bySource.get(key)?.row === row) bySource.delete(key);
    if (byHash.get(row.sha1)?.row === row) {
      // 原归档行被替换 / 移除时，同 sha1 的重复行若仍在，提升为 archived 以保持清单可追溯。
      const promoted = findOtherHashRow(row.sha1, row);
      if (promoted) {
        byHash.set(row.sha1, promoted);
      } else {
        byHash.delete(row.sha1);
        for (const st of states.values()) {
          for (const candidate of st.rows) {
            if (candidate !== row && candidate.status === 'duplicate' && candidate.sha1 === row.sha1) {
              if (existsSync(absOf(candidate.archiveRelPath))) {
                candidate.status = 'archived';
                st.dirty = true;
                byHash.set(row.sha1, { row: candidate, state: st });
                return;
              }
            }
          }
        }
      }
    }
  };

  // 2. 枚举源目录候选文件（跳过排除项与符号链接）。
  const candidates: SourceCandidate[] = [];
  const seenSource = new Set<string>();
  const walkStats: WalkStats = {
    excluded: 0,
    excludedByExtension: 0,
    excludedByAge: 0,
    failed: result.failed,
  };
  for (const sourceDir of sourceDirs) {
    if (!existsSync(sourceDir)) {
      result.messages.push(`微信源目录不存在，已跳过：${sourceDir}`);
      continue;
    }
    await walkDirectory(
      sourceDir,
      [],
      (candidate) => {
        const key = sourceKey(candidate.sourcePath);
        if (seenSource.has(key)) return;
        seenSource.add(key);
        candidates.push(candidate);
      },
      walkStats,
      walkPolicy,
    );
  }
  result.excluded = walkStats.excluded;
  result.excludedByExtension = walkStats.excludedByExtension;
  result.excludedByAge = walkStats.excludedByAge;

  // 3. 预筛：manifest 中 size + mtime 未变且归档文件仍存在 → 跳过（不重算 sha1）。
  const toCheck: SourceCandidate[] = [];
  for (const candidate of candidates) {
    const existing = bySource.get(sourceKey(candidate.sourcePath));
    if (
      existing &&
      existing.row.size === candidate.size &&
      existing.row.mtimeMs === candidate.mtimeMs &&
      existsSync(absOf(existing.row.archiveRelPath))
    ) {
      result.skipped += 1;
      continue;
    }
    toCheck.push(candidate);
  }

  // 4. 稳定性确认：两次采样之间大小 / mtime 有变化 → 跳过并记待重试。
  const statOnce = async (filePath: string): Promise<import('node:fs').Stats | null> => {
    try {
      return await stat(filePath);
    } catch (err) {
      addPending(filePath, isBusyError(err) ? 'locked' : 'unstable');
      return null;
    }
  };

  const firstSample = new Map<SourceCandidate, import('node:fs').Stats>();
  for (const candidate of toCheck) {
    const info = await statOnce(candidate.sourcePath);
    if (info) firstSample.set(candidate, info);
  }
  if (firstSample.size > 0) await sleep(stabilityDelayMs);
  const stable: StableCandidate[] = [];
  for (const candidate of toCheck) {
    const before = firstSample.get(candidate);
    if (!before) continue;
    let after: import('node:fs').Stats;
    try {
      after = await stat(candidate.sourcePath);
    } catch (err) {
      addPending(candidate.sourcePath, isBusyError(err) ? 'locked' : 'unstable');
      continue;
    }
    const beforeSize = Math.floor(before.size);
    const beforeMtime = Math.floor(before.mtimeMs);
    const afterSize = Math.floor(after.size);
    const afterMtime = Math.floor(after.mtimeMs);
    if (beforeSize !== afterSize || beforeMtime !== afterMtime) {
      addPending(candidate.sourcePath, 'unstable');
      continue;
    }
    const month =
      monthFromSegments(candidate.relSegments) ?? monthFromDate(new Date(afterMtime));
    stable.push({
      ...candidate,
      size: afterSize,
      mtimeMs: afterMtime,
      kind: classifyKind(candidate.relSegments, candidate.fileName),
      month,
    });
  }

  // 5. 逐个处理：算 sha1 → 去重 / 流式复制 → 写清单行。
  for (const candidate of stable) {
    const existing = bySource.get(sourceKey(candidate.sourcePath)) ?? null;
    let sha1: string;
    try {
      const hashed = await hashSource(openRead, candidate.sourcePath, candidate.size);
      if (hashed.sizeChanged) {
        addPending(candidate.sourcePath, 'unstable');
        continue;
      }
      sha1 = hashed.sha1;
    } catch (err) {
      if (isBusyError(err)) addPending(candidate.sourcePath, 'locked');
      else addFailure(candidate.sourcePath, `${errorCode(err)}: 读取源文件失败`);
      continue;
    }

    // 同内容且已有归档副本：不重复复制（原路径未变、仅元数据变化时原地更新清单行）。
    if (
      existing &&
      existing.row.sha1 === sha1 &&
      existsSync(absOf(existing.row.archiveRelPath))
    ) {
      const previous = existing.row;
      previous.size = candidate.size;
      previous.mtimeMs = candidate.mtimeMs;
      previous.kind = candidate.kind;
      previous.fileName = candidate.fileName;
      previous.updatedAt = new Date().toISOString();
      existing.state.dirty = true;
      result.skipped += 1;
      continue;
    }

    if (existing) removeRow(existing.state, existing.row);
    const owner = byHash.get(sha1);
    if (owner && existsSync(absOf(owner.row.archiveRelPath))) {
      // 跨路径同内容：只保留一份副本，本路径在所在月清单记为 duplicate 并指向同一归档文件。
      const targetState = getState(layout, candidate.month);
      addRow(targetState, {
        sourcePath: candidate.sourcePath,
        size: candidate.size,
        mtimeMs: candidate.mtimeMs,
        sha1,
        archiveRelPath: owner.row.archiveRelPath,
        kind: candidate.kind,
        fileName: candidate.fileName,
        status: 'duplicate',
        updatedAt: new Date().toISOString(),
      });
      result.duplicates += 1;
      continue;
    }

    // 新内容：决定目标相对路径（同月同类型同名冲突时加 sha1 短后缀）。
    const safeName = safeFileName(candidate.fileName);
    const baseRel = toPosix(
      join('wechat', 'raw', layout, candidate.month, candidate.kind, safeName),
    );
    let archiveRelPath = baseRel;
    let targetAbs = absOf(archiveRelPath);
    let previousRel: string | null = null;
    if (existing) previousRel = existing.row.archiveRelPath;
    const canReusePrevious =
      previousRel !== null &&
      previousRel === baseRel &&
      rowsReferencing(previousRel, existing?.row ?? null).length === 0;

    if (existsSync(targetAbs) && !canReusePrevious) {
      archiveRelPath = insertHashSuffix(baseRel, sha1.slice(0, 8));
      targetAbs = absOf(archiveRelPath);
      let counter = 2;
      while (existsSync(targetAbs)) {
        archiveRelPath = insertHashSuffix(baseRel, `${sha1.slice(0, 8)}-${counter}`);
        targetAbs = absOf(archiveRelPath);
        counter += 1;
      }
    }

    // 归档副本只允许落在 wechat/raw 之内（越界防护再校验一次）。
    if (!isInsideOrEqual(archive.wechatRaw, targetAbs)) {
      addFailure(candidate.sourcePath, '拒绝写入：目标不在 wechat/raw 内');
      continue;
    }

    try {
      await mkdir(dirname(targetAbs), { recursive: true });
    } catch (err) {
      addFailure(candidate.sourcePath, `${errorCode(err)}: 无法创建归档目录`);
      continue;
    }

    const copied = await copySourceStream(
      openRead,
      candidate.sourcePath,
      targetAbs,
      candidate.size,
      candidate.mtimeMs,
    );
    if (!copied.ok) {
      if (copied.reason === 'busy') addPending(candidate.sourcePath, 'locked');
      else if (copied.reason === 'unstable') addPending(candidate.sourcePath, 'unstable');
      else addFailure(candidate.sourcePath, `${copied.code}: 复制失败`);
      continue;
    }

    const targetState = getState(layout, candidate.month);
    addRow(targetState, {
      sourcePath: candidate.sourcePath,
      size: candidate.size,
      mtimeMs: candidate.mtimeMs,
      sha1,
      archiveRelPath,
      kind: candidate.kind,
      fileName: safeName,
      status: 'archived',
      updatedAt: new Date().toISOString(),
    });
    result.added += 1;

    // 内容已变化且旧归档路径不再被任何清单行引用时，清理旧副本，避免孤立残留。
    if (
      previousRel !== null &&
      previousRel !== archiveRelPath &&
      rowsReferencing(previousRel, null).length === 0
    ) {
      const oldAbs = absOf(previousRel);
      if (isInsideOrEqual(archive.wechatRaw, oldAbs)) await safeUnlink(oldAbs);
    }
  }

  // 6. 写出有变化的月清单；空清单文件删除（不残留空壳）。
  const dirtyStates = [...states.values()].filter((state) => state.dirty);
  dirtyStates.sort((a, b) => a.filePath.localeCompare(b.filePath));
  for (const state of dirtyStates) {
    if (state.rows.length === 0) {
      if (state.existed) {
        try {
          removeFileIfExists(state.filePath);
          result.manifestsWritten.push(state.filePath);
        } catch (err) {
          addFailure(state.filePath, `${errorCode(err)}: 清理空清单失败`);
        }
      }
      continue;
    }
    state.rows.sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
    try {
      await mkdir(state.monthDir, { recursive: true });
      writeRawManifest(state.filePath, state.rows);
      result.manifestsWritten.push(state.filePath);
    } catch (err) {
      addFailure(state.filePath, `${errorCode(err)}: 写入清单失败`);
    }
  }

  result.pendingRetry.samples = pendingSamples;
  return result;
}
