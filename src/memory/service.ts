// 记忆管理域核心逻辑（M1）：
// - memory_propose 只校验并保存待审条目到本地 pending 文件，不写 INDEX / topics；
// - 新增、就地更新、删除与压缩都走“提议 → 人工确认 → memory_commit”；
// - 无人值守上下文 memory_commit 由 ctx.guard.denyIfUnattended 本地拒绝并写审计；
// - 常驻索引超限时先暂停写入并提示人工整理，不静默丢弃；
// - 项目记忆层可按子项目目录名隔离（memoryProjectRoot 可选配置）。
// - 项目记忆层可按子项目目录名隔离（memoryProjectRoot 可选配置）。
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { DEFAULT_PROPOSAL_TTL_HOURS } from '../core/config.js';
import { expandHome } from '../core/paths.js';
import type { ToolCtx } from '../tools/types.js';
import {
  appendIndexLine,
  buildSourcePointerFile,
  buildTopicFile,
  collapseSingleLine,
  countIndexBytes,
  countIndexEntries,
  countIndexLines,
  emptyIndexMetrics,
  formatIndexLine,
  isEntryExpired,
  isExpiresAtNever,
  isValidIsoDate,
  parseFrontmatter,
  readIndexContent,
  readIndexMetrics,
  resolveMemoryLimits,
  sanitizeTopicBase,
  titleFromBody,
} from './metrics.js';
import {
  MEMORY_CONTENT_MAX_CHARS,
  MEMORY_ENTRY_MODES,
  MEMORY_ENTRY_TYPES,
  MEMORY_PROJECT_NAME_MAX_CHARS,
  MEMORY_PROPOSE_MAX_ITEMS,
  MEMORY_PROPOSAL_TTL_MS,
  MEMORY_SOURCE_TYPES,
  MEMORY_TITLE_MAX_CHARS,
  type MemoryEntryMode,
  type MemoryEntryType,
  type MemoryIndexMetrics,
  type MemoryIndexOver,
  type MemoryLimits,
  type MemoryScope,
  type MemorySourceType,
  type MemoryTopicMeta,
  type NormalizedAddMemoryItem,
  type NormalizedDeleteMemoryItem,
  type NormalizedMemoryItem,
  type PendingMemoryBatch,
  type PendingMemoryEntry,
  type PendingMemoryFile,
} from './types.js';

export class MemoryError extends Error {
  readonly code: string;
  constructor(message: string, code = 'memory_error') {
    super(message);
    this.name = 'MemoryError';
    this.code = code;
  }
}

export interface MemoryLayer {
  scope: MemoryScope;
  base: string;
  indexPath: string;
  topicsDir: string;
  sourcesDir: string;
}

function layerFromBase(scope: MemoryScope, base: string): MemoryLayer {
  return {
    scope,
    base,
    indexPath: join(base, 'INDEX.md'),
    topicsDir: join(base, 'topics'),
    sourcesDir: join(base, 'sources'),
  };
}

export interface MemoryLayers {
  global: MemoryLayer;
  project: MemoryLayer | null;
  projectName: string | null;
}

function parseProjectArg(rawProject: unknown): string | undefined {
  if (rawProject === undefined || rawProject === null) return undefined;
  if (typeof rawProject !== 'string') {
    throw new MemoryError('project 必须是子项目目录名（字符串）');
  }
  const value = rawProject.trim();
  if (value === '') throw new MemoryError('project 不能为空');
  if (Array.from(value).length > MEMORY_PROJECT_NAME_MAX_CHARS) {
    throw new MemoryError(`project 过长（上限 ${MEMORY_PROJECT_NAME_MAX_CHARS} 字符）`);
  }
  if (/[\\/]/.test(value) || value.includes('..') || /[\r\n\u0000]/.test(value)) {
    throw new MemoryError('project 非法：不能包含路径分隔符、.. 或控制字符');
  }
  return value;
}

function resolveProjectLayer(ctx: ToolCtx, project: string | undefined): MemoryLayer | null {
  if (!ctx.config.configured) return null;
  const configuredRoot = ctx.config.memoryProjectRoot?.trim();
  if (project !== undefined) {
    let rootRaw: string | undefined;
    if (configuredRoot) {
      rootRaw = configuredRoot;
    } else if (ctx.paths.archive && ctx.config.inboxProjectRoot.trim() !== '') {
      rootRaw = ctx.config.inboxProjectRoot.trim();
    }
    if (!rootRaw) return null;
    const root = expandHome(rootRaw);
    const base = join(root, project, 'resources', '文档汇总', 'memory');
    if (!isInsideDir(base, root)) {
      throw new MemoryError('project 解析后的路径越出记忆根目录，已拒绝');
    }
    return layerFromBase('project', base);
  }
  if (configuredRoot) {
    const root = expandHome(configuredRoot);
    const base = join(root, 'resources', '文档汇总', 'memory');
    if (!isInsideDir(base, root)) {
      throw new MemoryError('memoryProjectRoot 解析后的路径非法，已拒绝');
    }
    return layerFromBase('project', base);
  }
  if (!ctx.paths.archive) return null;
  return layerFromBase('project', ctx.paths.archive.memory);
}

export function resolveMemoryLayers(ctx: ToolCtx, rawProject?: unknown): MemoryLayers {
  const projectName = parseProjectArg(rawProject);
  const globalLayer = layerFromBase('global', ctx.paths.home.memory);
  const projectLayer = resolveProjectLayer(ctx, projectName);
  return { global: globalLayer, project: projectLayer, projectName: projectName ?? null };
}

// ---------------------------------------------------------------------------
// 待审存储：落盘到全局记忆根 pending/<approvalId>.json，内存 Map 作为缓存；
// 读不到时重新扫描目录，因此进程重启或换进程后仍可提交。
// ---------------------------------------------------------------------------

const pendingEntries = new Map<string, PendingMemoryEntry>();
const pendingBatches = new Map<string, PendingMemoryBatch>();

/** 过期待审文件的清理宽限：超过有效期后再保留 1 小时。 */
const PENDING_CLEANUP_GRACE_MS = 60 * 60 * 1000;
const PENDING_SUMMARY_LIMIT = 20;

/** 仅供测试隔离使用：清空本进程待审缓存（磁盘上的 pending 文件保留，模拟进程重启）。 */
export function resetMemoryPendingStore(): void {
  pendingEntries.clear();
  pendingBatches.clear();
}

function pendingDirOf(ctx: ToolCtx): string {
  return join(ctx.paths.home.memory, 'pending');
}

function pendingFilePathOf(ctx: ToolCtx, approvalId: string): string {
  return join(pendingDirOf(ctx), `${approvalId}.json`);
}

function resolveProposalTtlMs(ctx: ToolCtx): number {
  const hours = ctx.config.memory.proposalTtlHours;
  if (typeof hours === 'number' && Number.isFinite(hours) && hours > 0) {
    return Math.round(hours * 60 * 60 * 1000);
  }
  const fallbackHours =
    typeof DEFAULT_PROPOSAL_TTL_HOURS === 'number' && DEFAULT_PROPOSAL_TTL_HOURS > 0
      ? DEFAULT_PROPOSAL_TTL_HOURS
      : MEMORY_PROPOSAL_TTL_MS / (60 * 60 * 1000);
  return Math.round(fallbackHours * 60 * 60 * 1000);
}

function formatTtlHours(ttlMs: number): string {
  const hours = ttlMs / (60 * 60 * 1000);
  return Number.isInteger(hours) ? String(hours) : String(Math.round(hours * 100) / 100);
}

function isPendingMemoryEntryShape(raw: unknown): raw is PendingMemoryEntry {
  if (!isRecord(raw)) return false;
  if (typeof raw.id !== 'string' || raw.id === '') return false;
  if (typeof raw.approvalId !== 'string' || raw.approvalId === '') return false;
  if (typeof raw.createdAtMs !== 'number' || !Number.isFinite(raw.createdAtMs)) return false;
  if (typeof raw.expiresAtMs !== 'number' || !Number.isFinite(raw.expiresAtMs)) return false;
  if (raw.status !== 'pending' && raw.status !== 'committed' && raw.status !== 'expired') return false;
  if (!isRecord(raw.item)) return false;
  const item = raw.item;
  const mode = item.mode === undefined ? 'add' : item.mode;
  if (typeof mode !== 'string' || !(MEMORY_ENTRY_MODES as readonly string[]).includes(mode)) {
    return false;
  }
  if (item.scope !== 'global' && item.scope !== 'project') return false;
  if (mode === 'delete') {
    if (typeof item.requestedTopic !== 'string' || item.requestedTopic === '') return false;
    if (typeof item.title !== 'string') return false;
  } else {
    if (
      typeof item.title !== 'string' ||
      typeof item.content !== 'string' ||
      typeof item.type !== 'string' ||
      typeof item.source !== 'string' ||
      typeof item.updatedAt !== 'string' ||
      typeof item.expiresAt !== 'string'
    ) {
      return false;
    }
    if (item.requestedTopic !== undefined && typeof item.requestedTopic !== 'string') return false;
  }
  if (item.sourcePath !== undefined && typeof item.sourcePath !== 'string') return false;
  if (raw.baseDir !== undefined && typeof raw.baseDir !== 'string') return false;
  if (raw.targetPath !== undefined && typeof raw.targetPath !== 'string') return false;
  if (raw.targetId !== undefined && typeof raw.targetId !== 'string') return false;
  return true;
}

function isPendingMemoryFileShape(raw: unknown): raw is PendingMemoryFile {
  if (!isRecord(raw)) return false;
  if (raw.version !== 1) return false;
  if (typeof raw.approvalId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(raw.approvalId)) return false;
  if (!isRecord(raw.batch)) return false;
  const batch = raw.batch;
  if (batch.approvalId !== raw.approvalId) return false;
  if (!Array.isArray(batch.itemIds) || batch.itemIds.some((id) => typeof id !== 'string')) return false;
  if (typeof batch.createdAtMs !== 'number' || !Number.isFinite(batch.createdAtMs)) return false;
  if (typeof batch.expiresAtMs !== 'number' || !Number.isFinite(batch.expiresAtMs)) return false;
  if (batch.status !== 'pending' && batch.status !== 'committed' && batch.status !== 'expired') {
    return false;
  }
  if (!Array.isArray(raw.entries) || !raw.entries.every(isPendingMemoryEntryShape)) return false;
  return true;
}

/** 原子写入待审批次文件：先写同目录临时文件再改名，权限 0600。 */
function writePendingBatchFile(ctx: ToolCtx, approvalId: string, batch: PendingMemoryBatch): void {
  const dir = pendingDirOf(ctx);
  mkdirSync(dir, { recursive: true });
  const entries: PendingMemoryEntry[] = [];
  for (const itemId of batch.itemIds) {
    const entry = pendingEntries.get(itemId);
    if (entry) entries.push(entry);
  }
  const payload: PendingMemoryFile = { version: 1, approvalId, batch, entries };
  const targetPath = pendingFilePathOf(ctx, approvalId);
  const tempPath = join(
    dir,
    `.${approvalId}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
  );
  // 多进程同时写同一批次文件可能丢失更新；与凭据文件一样是已知限制，不加锁。
  writeFileSync(tempPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(tempPath, targetPath);
  try {
    chmodSync(targetPath, 0o600);
  } catch {
    // Windows 等平台不支持 POSIX 权限位时忽略。
  }
}

/** 从磁盘扫描待审文件补进内存缓存；读不到 / 文件损坏时忽略该文件。 */
function loadPendingFromDisk(ctx: ToolCtx): void {
  const dir = pendingDirOf(ctx);
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((name) => name.toLowerCase().endsWith('.json'))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return;
  }
  for (const name of names) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    if (!isPendingMemoryFileShape(parsed)) continue;
    pendingBatches.set(parsed.batch.approvalId, parsed.batch);
    for (const entry of parsed.entries) {
      if (entry.approvalId !== parsed.batch.approvalId) continue;
      // 旧版待审文件没有 mode 字段，按新增处理。
      const legacyItem = entry.item as { mode?: string };
      if (!legacyItem.mode) legacyItem.mode = 'add';
      pendingEntries.set(entry.id, entry);
    }
  }
}

/** 清理超过有效期 + 1 小时宽限的待审文件；只在 propose / commit 时触发。 */
function cleanupExpiredPendingFiles(ctx: ToolCtx, nowMs: number): void {
  const dir = pendingDirOf(ctx);
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.toLowerCase().endsWith('.json'));
  } catch {
    return;
  }
  for (const name of names) {
    const filePath = join(dir, name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch {
      continue;
    }
    if (!isPendingMemoryFileShape(parsed)) continue;
    const deadlines = [parsed.batch.expiresAtMs, ...parsed.entries.map((entry) => entry.expiresAtMs)];
    const latestExpiry = Math.max(...deadlines);
    if (nowMs > latestExpiry + PENDING_CLEANUP_GRACE_MS) {
      try {
        unlinkSync(filePath);
      } catch {
        // 已被其他进程清理或正在使用：忽略，下轮再试。
      }
    }
  }
}

function newId(prefix: string, taken: (id: string) => boolean): string {
  for (let i = 0; i < 10; i += 1) {
    const id = `${prefix}_${randomBytes(6).toString('hex')}`;
    if (!taken(id)) return id;
  }
  return `${prefix}_${randomBytes(10).toString('hex')}`;
}

function prunePendingStore(nowMs: number): void {
  const maxRecords = 500;
  if (pendingEntries.size <= maxRecords) return;
  for (const [id, entry] of pendingEntries) {
    if (pendingEntries.size <= maxRecords) break;
    if (entry.status !== 'pending' || nowMs > entry.expiresAtMs) pendingEntries.delete(id);
  }
  for (const [id, batch] of pendingBatches) {
    if (pendingBatches.size <= 200) break;
    if (batch.status !== 'pending' || nowMs > batch.expiresAtMs) pendingBatches.delete(id);
  }
}

function safeAudit(ctx: ToolCtx, entry: Parameters<ToolCtx['audit']['record']>[0]): void {
  try {
    ctx.audit.record(entry);
  } catch (err) {
    process.stderr.write(
      `[admin-assistant] 审计写入失败：${ctx.guard.redact(err instanceof Error ? err.message : err)}\n`,
    );
  }
}

// ---------------------------------------------------------------------------
// 校验与归一化（E3 四字段缺一拒绝）
// ---------------------------------------------------------------------------

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function firstString(record: UnknownRecord, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

const ENTRY_TYPE_ALIASES: Record<string, MemoryEntryType> = {
  偏好: '偏好',
  preference: '偏好',
  preferences: '偏好',
  pref: '偏好',
  联系人: '联系人',
  contact: '联系人',
  contacts: '联系人',
  常用站点: '常用站点',
  常用网站: '常用站点',
  site: '常用站点',
  sites: '常用站点',
  website: '常用站点',
  办事sop: '办事 SOP',
  sop: '办事 SOP',
  流程: '办事 SOP',
  办事流程: '办事 SOP',
  索引指针: '索引指针',
  pointer: '索引指针',
  index: '索引指针',
  ref: '索引指针',
};

const SOURCE_TYPE_ALIASES: Record<string, MemorySourceType> = {
  人工: '人工',
  manual: '人工',
  human: '人工',
  手工: '人工',
  用户: '人工',
  邮件: '邮件',
  mail: '邮件',
  email: '邮件',
  'e-mail': '邮件',
  微信: '微信',
  wechat: '微信',
  网页: '网页',
  web: '网页',
  webpage: '网页',
  page: '网页',
  网站: '网页',
};

function lookupEntryType(token: string): MemoryEntryType | undefined {
  const key = token.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (key === '办事sop') return '办事 SOP';
  return ENTRY_TYPE_ALIASES[key] ?? ENTRY_TYPE_ALIASES[token.trim()];
}

function lookupSourceType(token: string): MemorySourceType | undefined {
  const key = token.trim().toLowerCase();
  return SOURCE_TYPE_ALIASES[key] ?? SOURCE_TYPE_ALIASES[token.trim()];
}

function normalizeEntryType(raw: unknown, index: number): MemoryEntryType {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new MemoryError(`条目[${index}] 缺少必填字段 type（偏好 / 联系人 / 常用站点 / 办事 SOP / 索引指针）`);
  }
  const normalized = lookupEntryType(raw);
  if (!normalized) {
    throw new MemoryError(
      `条目[${index}] 的 type 非法："${collapseSingleLine(raw, 30)}"；只允许 ${MEMORY_ENTRY_TYPES.join(' / ')}`,
    );
  }
  return normalized;
}

function validateSourcePath(rawPath: string | undefined, index: number): string | undefined {
  if (rawPath === undefined) return undefined;
  const path = rawPath.trim();
  if (path === '') return undefined;
  if (/[\r\n\u0000]/.test(path)) {
    throw new MemoryError(`条目[${index}] 的归档文件路径包含换行或控制字符，已拒绝`);
  }
  if (path.length > 500) {
    throw new MemoryError(`条目[${index}] 的归档文件路径过长（超过 500 字符）`);
  }
  return path;
}

function parseSourceField(
  raw: unknown,
  explicitPath: string | undefined,
  index: number,
): { source: MemorySourceType; sourcePath?: string } {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    throw new MemoryError(`条目[${index}] 缺少必填字段 source（人工 / 邮件 / 微信 / 网页）`);
  }

  let source: MemorySourceType | undefined;
  let embeddedPath = '';

  if (typeof raw === 'string') {
    const text = raw.trim();
    const exact = lookupSourceType(text);
    if (exact) {
      source = exact;
    } else {
      const prefixMatch = /^([^\s:：(\[（]+)\s*(.*)$/s.exec(text);
      if (prefixMatch) {
        source = lookupSourceType(prefixMatch[1]);
        embeddedPath = prefixMatch[2] ?? '';
      }
    }
    if (!source) {
      throw new MemoryError(
        `条目[${index}] 的 source 非法；只允许 ${MEMORY_SOURCE_TYPES.join(' / ')}（外部来源须附归档文件路径）`,
      );
    }
    embeddedPath = embeddedPath
      .trim()
      .replace(/^[:：(\[（\s]+/, '')
      .replace(/[)\]）\s]+$/, '');
  } else if (isRecord(raw)) {
    const typeRaw = firstString(raw, ['type', 'kind', 'name', 'category']);
    if (typeRaw === undefined) {
      throw new MemoryError(`条目[${index}] 的 source 对象缺少 type（人工 / 邮件 / 微信 / 网页）`);
    }
    source = lookupSourceType(typeRaw);
    if (!source) {
      throw new MemoryError(
        `条目[${index}] 的 source.type 非法："${collapseSingleLine(typeRaw, 30)}"；只允许 ${MEMORY_SOURCE_TYPES.join(' / ')}`,
      );
    }
    embeddedPath = firstString(raw, ['path', 'file', 'archivePath', 'archive_path', 'source_path', 'sourcePath']) ?? '';
  } else {
    throw new MemoryError(`条目[${index}] 的 source 必须是字符串或对象`);
  }

  const sourcePath = validateSourcePath(explicitPath ?? embeddedPath, index);

  if (source !== '人工' && !sourcePath) {
    throw new MemoryError(
      `条目[${index}] 的 source 为外部来源（${source}）时必须给出归档文件路径（source_path 或 "邮件: <路径>" 形式）`,
    );
  }

  return sourcePath ? { source, sourcePath } : { source };
}

function validateIsoField(
  raw: unknown,
  field: 'updated_at' | 'expires_at',
  index: number,
): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new MemoryError(`条目[${index}] 缺少必填字段 ${field}（ISO 日期${field === 'expires_at' ? '或 never' : ''}）`);
  }
  const value = raw.trim();
  if (field === 'expires_at' && isExpiresAtNever(value)) return 'never';
  if (!isValidIsoDate(value)) {
    throw new MemoryError(
      `条目[${index}] 的 ${field} 不是合法 ISO 日期："${collapseSingleLine(value, 30)}"${field === 'expires_at' ? '（应为 YYYY-MM-DD 或 never）' : ''}`,
    );
  }
  return value;
}

function normalizeScope(
  raw: unknown,
  projectAvailable: boolean,
  index: number,
): MemoryScope {
  if (raw === undefined || raw === null || raw === '') return 'global';
  if (typeof raw !== 'string') throw new MemoryError(`条目[${index}] 的 scope 必须是 global 或 project`);
  const key = raw.trim().toLowerCase();
  let scope: MemoryScope;
  if (key === 'global' || key === '全局' || key === 'auto') scope = 'global';
  else if (key === 'project' || key === '项目') scope = 'project';
  else throw new MemoryError(`条目[${index}] 的 scope 非法："${collapseSingleLine(raw, 20)}"；只允许 global 或 project`);
  if (scope === 'project' && !projectAvailable) {
    throw new MemoryError(
      `条目[${index}] 指定了 project 作用域，但未配置 inboxProjectRoot / memoryProjectRoot，项目记忆层不可用`,
    );
  }
  return scope;
}

function normalizeMemoryItem(
  ctx: ToolCtx,
  raw: unknown,
  index: number,
  mode: 'add' | 'update',
  projectAvailable: boolean,
): NormalizedAddMemoryItem {
  if (!isRecord(raw)) throw new MemoryError(`条目[${index}] 必须是对象`);

  const contentRaw = firstString(raw, ['content', 'text', 'body', 'summary', 'value']);
  if (contentRaw === undefined || contentRaw.trim() === '') {
    throw new MemoryError(`条目[${index}] 缺少必填字段 content（提炼后的记忆内容，不能为空）`);
  }
  const content = contentRaw.trim();
  const contentChars = Array.from(content).length;
  if (contentChars > MEMORY_CONTENT_MAX_CHARS) {
    throw new MemoryError(
      `条目[${index}] 的 content 超过单条长度上限（${contentChars} > ${MEMORY_CONTENT_MAX_CHARS} 字符）；请只写提炼后的内容，不要整段粘贴邮件 / 微信原文`,
    );
  }
  if (ctx.guard.redact(content) !== content) {
    throw new MemoryError(
      `条目[${index}] 的 content 疑似包含密码 / token / 授权码 / 会话密钥等敏感明文，已拒绝（明文永不进入记忆）`,
    );
  }

  const titleRaw = firstString(raw, ['title', 'name']);
  let title: string;
  if (titleRaw === undefined) {
    title = collapseSingleLine(content.split(/\r?\n/)[0] ?? '', 24);
  } else {
    title = titleRaw.trim();
    if (title === '') title = collapseSingleLine(content.split(/\r?\n/)[0] ?? '', 24);
  }
  title = collapseSingleLine(title, MEMORY_TITLE_MAX_CHARS);
  if (title === '') throw new MemoryError(`条目[${index}] 的 title 不能为空`);
  if (ctx.guard.redact(title) !== title) {
    throw new MemoryError(`条目[${index}] 的 title 疑似包含敏感明文，已拒绝`);
  }

  const type = normalizeEntryType(raw.type, index);

  const explicitPath = validateSourcePath(
    firstString(raw, ['source_path', 'sourcePath', 'archive_path', 'archivePath']),
    index,
  );
  const { source, sourcePath } = parseSourceField(raw.source, explicitPath, index);

  const updatedAt = validateIsoField(
    raw.updated_at ?? raw.updatedAt,
    'updated_at',
    index,
  );
  const expiresAt = validateIsoField(
    raw.expires_at ?? raw.expiresAt,
    'expires_at',
    index,
  );

  const scope = normalizeScope(raw.scope ?? raw.layer, projectAvailable, index);

  let requestedTopic: string | undefined;
  const topicRaw = firstString(raw, ['topic']);
  if (topicRaw !== undefined && topicRaw.trim() !== '') {
    const topic = topicRaw.trim();
    if (/[\\/]/.test(topic) || topic.includes('..')) {
      throw new MemoryError(`条目[${index}] 的 topic 不能包含路径分隔符或 ..`);
    }
    requestedTopic = topic;
  }

  const item: NormalizedAddMemoryItem = {
    mode,
    title,
    content,
    type,
    source,
    updatedAt,
    expiresAt,
    scope,
  };
  if (sourcePath) item.sourcePath = sourcePath;
  if (requestedTopic) item.requestedTopic = requestedTopic;
  return item;
}

function normalizeModeArg(raw: unknown, index: number): MemoryEntryMode {
  if (raw === undefined || raw === null || raw === '') return 'add';
  if (typeof raw !== 'string') {
    throw new MemoryError(`条目[${index}] 的 mode 必须是 ${MEMORY_ENTRY_MODES.join(' / ')}`);
  }
  const value = raw.trim().toLowerCase();
  if ((MEMORY_ENTRY_MODES as readonly string[]).includes(value)) return value as MemoryEntryMode;
  throw new MemoryError(
    `条目[${index}] 的 mode 非法："${collapseSingleLine(raw, 20)}"；只允许 ${MEMORY_ENTRY_MODES.join(' / ')}`,
  );
}

function targetIdentifierOf(raw: UnknownRecord, index: number): string {
  const rawId = firstString(raw, ['topic', 'id', 'entry_id', 'entryId', 'target']);
  if (rawId === undefined || rawId.trim() === '') {
    throw new MemoryError(
      `条目[${index}] 需要 topic 指明目标主题（已有主题文件的 stem 或其元数据 id）`,
    );
  }
  let value = rawId.trim();
  if (value.startsWith('topics/')) value = value.slice('topics/'.length);
  value = value.replace(/\.md$/i, '').trim();
  if (value === '' || /[\\/]/.test(value) || value.includes('..') || /[\r\n\u0000]/.test(value)) {
    throw new MemoryError(`条目[${index}] 的 topic 非法（不能包含路径分隔符、.. 或控制字符）`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// memory_propose
// ---------------------------------------------------------------------------

export interface ProposeInput {
  items?: unknown;
  project?: unknown;
}

/** 已解析目标位置的待审提议（propose 与 compact 共用）。 */
interface PreparedProposal {
  item: NormalizedMemoryItem;
  baseDir: string;
  targetPath?: string;
  targetId?: string;
}

function resolveExistingTopic(
  layer: MemoryLayer,
  identifier: string,
  index: number,
  mode: 'update' | 'delete',
): ParsedFile {
  const lower = identifier.toLowerCase();
  const files = readParsedFiles(layer, 'topic');
  const byStem = files.find((file) => file.stem.toLowerCase() === lower);
  if (byStem) return byStem;
  const byId = files.find((file) => (file.meta.id ?? '').toLowerCase() === lower);
  if (byId) return byId;
  const stems = files.map((file) => file.stem).slice(0, 10).join('、');
  throw new MemoryError(
    `条目[${index}] 的 ${mode} 目标不存在：topic=${identifier}（scope=${layer.scope}${stems ? `；可用主题：${stems}` : ''}）`,
    'not_found',
  );
}

function prepareProposal(
  ctx: ToolCtx,
  raw: unknown,
  index: number,
  layers: MemoryLayers,
  projectAvailable: boolean,
): PreparedProposal {
  if (!isRecord(raw)) throw new MemoryError(`条目[${index}] 必须是对象`);
  const mode = normalizeModeArg(raw.mode, index);

  if (mode === 'delete') {
    const scope = normalizeScope(raw.scope ?? raw.layer, projectAvailable, index);
    const layer = scope === 'global' ? layers.global : (layers.project as MemoryLayer);
    const identifier = targetIdentifierOf(raw, index);
    const target = resolveExistingTopic(layer, identifier, index, 'delete');
    const item: NormalizedDeleteMemoryItem = {
      mode: 'delete',
      scope,
      requestedTopic: target.stem,
      title: target.title,
    };
    return {
      item,
      baseDir: layer.base,
      targetPath: target.path,
      targetId: target.meta.id,
    };
  }

  const item = normalizeMemoryItem(ctx, raw, index, mode, projectAvailable);
  const layer = item.scope === 'global' ? layers.global : (layers.project as MemoryLayer);
  if (mode === 'update') {
    const identifier = targetIdentifierOf(raw, index);
    const target = resolveExistingTopic(layer, identifier, index, 'update');
    item.requestedTopic = target.stem;
    return {
      item,
      baseDir: layer.base,
      targetPath: target.path,
      targetId: target.meta.id,
    };
  }
  return { item, baseDir: layer.base };
}

function createPendingBatch(
  ctx: ToolCtx,
  prepared: PreparedProposal[],
  options: { notePrefix?: string } = {},
): Record<string, unknown> {
  const nowMs = Date.now();
  const ttlMs = resolveProposalTtlMs(ctx);
  loadPendingFromDisk(ctx);
  cleanupExpiredPendingFiles(ctx, nowMs);
  prunePendingStore(nowMs);

  const approvalId = newId('apr', (id) => pendingBatches.has(id) || existsSync(pendingFilePathOf(ctx, id)));
  const batch: PendingMemoryBatch = {
    approvalId,
    itemIds: [],
    createdAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
    status: 'pending',
  };

  const items: Array<Record<string, unknown>> = [];
  for (const proposal of prepared) {
    const item = proposal.item;
    const id = newId(
      'mem',
      (candidate) => pendingEntries.has(candidate) || existsSync(pendingFilePathOf(ctx, candidate)),
    );
    const record: PendingMemoryEntry = {
      id,
      approvalId,
      item,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
      status: 'pending',
      baseDir: proposal.baseDir,
    };
    if (proposal.targetPath) record.targetPath = proposal.targetPath;
    if (proposal.targetId) record.targetId = proposal.targetId;
    pendingEntries.set(id, record);
    batch.itemIds.push(id);
    let view: Record<string, unknown>;
    if (item.mode === 'delete') {
      view = {
        id,
        approvalId,
        mode: 'delete',
        title: item.title,
        scope: item.scope,
        topic: item.requestedTopic,
      };
    } else {
      view = {
        id,
        approvalId,
        mode: item.mode,
        title: item.title,
        content: item.content,
        type: item.type,
        source: item.source,
        updated_at: item.updatedAt,
        expires_at: item.expiresAt,
        scope: item.scope,
      };
      if (item.sourcePath) view.source_path = item.sourcePath;
      if (item.requestedTopic) view.topic = item.requestedTopic;
    }
    items.push(view);
  }
  pendingBatches.set(approvalId, batch);
  try {
    writePendingBatchFile(ctx, approvalId, batch);
  } catch (err) {
    pendingBatches.delete(approvalId);
    for (const itemId of batch.itemIds) pendingEntries.delete(itemId);
    const message = ctx.guard.redact(err instanceof Error ? err.message : String(err));
    throw new MemoryError(`待审条目保存到本地磁盘失败：${message}`, 'write_failed');
  }

  const ttlHours = formatTtlHours(ttlMs);
  const defaultNote =
    `待审条目保存在本地磁盘，重启后仍可提交，有效期 ${ttlHours} 小时（文件：${pendingFilePathOf(ctx, approvalId)}）。` +
    '请先将清单交人工确认；确认后调用 memory_commit(id) 落盘（可按单条 id 或 approvalId 整批提交）。';
  return {
    status: 'pending',
    approvalId,
    count: items.length,
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(batch.expiresAtMs).toISOString(),
    expiresInMinutes: Math.round(ttlMs / 60000),
    expiresInHours: Number(ttlHours),
    items,
    note: options.notePrefix ? `${options.notePrefix} ${defaultNote}` : defaultNote,
  };
}

export function proposeMemory(ctx: ToolCtx, args: ProposeInput): Record<string, unknown> {
  let rawItems = args.items;
  if (typeof rawItems === 'string') {
    try {
      rawItems = JSON.parse(rawItems);
    } catch {
      throw new MemoryError('items 不是合法 JSON 数组');
    }
  }
  if (isRecord(rawItems)) rawItems = [rawItems];
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new MemoryError('items 必须是非空数组，每个条目含 content / type / source / updated_at / expires_at');
  }
  if (rawItems.length > MEMORY_PROPOSE_MAX_ITEMS) {
    throw new MemoryError(`单次 memory_propose 最多 ${MEMORY_PROPOSE_MAX_ITEMS} 条，当前 ${rawItems.length} 条`);
  }

  const layers = resolveMemoryLayers(ctx, args.project);
  const projectAvailable = layers.project !== null;
  const prepared = rawItems.map((raw, index) =>
    prepareProposal(ctx, raw, index, layers, projectAvailable),
  );
  return createPendingBatch(ctx, prepared);
}

// ---------------------------------------------------------------------------
// memory_compact：生成压缩方案（只写待审文件，不改记忆）
// ---------------------------------------------------------------------------

const DUPLICATE_STEM_RE = /^(.+)-[0-9a-fA-F]{6}(?:-\d+)?$/;

function metaEntryType(raw: string | undefined): MemoryEntryType {
  return (MEMORY_ENTRY_TYPES as readonly string[]).includes(raw ?? '')
    ? (raw as MemoryEntryType)
    : '偏好';
}

function metaSourceType(raw: string | undefined): MemorySourceType {
  return (MEMORY_SOURCE_TYPES as readonly string[]).includes(raw ?? '')
    ? (raw as MemorySourceType)
    : '人工';
}

function fileTimestampMs(file: ParsedFile): number {
  const updated = file.meta.updated_at;
  if (updated && isValidIsoDate(updated)) {
    const ms = Date.parse(updated.replace(' ', 'T'));
    if (Number.isFinite(ms)) return ms;
  }
  try {
    return statSync(file.path).mtimeMs;
  } catch {
    return 0;
  }
}

export function compactMemory(
  ctx: ToolCtx,
  rawScope?: unknown,
  rawProject?: unknown,
): Record<string, unknown> {
  const scope = parseScopeArg(rawScope);
  const layers = resolveMemoryLayers(ctx, rawProject);
  const available = scopedLayers(layers, scope);
  const now = new Date();
  const prepared: PreparedProposal[] = [];
  const scheduledDeletes = new Set<string>();

  for (const layer of available) {
    const files = readParsedFiles(layer, 'topic');
    const byStem = new Map<string, ParsedFile>();
    for (const file of files) byStem.set(file.stem, file);

    // (1) 已过有效期的条目 → 删除提议。
    for (const file of files) {
      const expires = file.meta.expires_at;
      if (!expires || isExpiresAtNever(expires) || !isEntryExpired(expires, now)) continue;
      scheduledDeletes.add(resolve(file.path));
      const item: NormalizedDeleteMemoryItem = {
        mode: 'delete',
        scope: layer.scope,
        requestedTopic: file.stem,
        title: file.title,
      };
      prepared.push({
        item,
        baseDir: layer.base,
        targetPath: file.path,
        targetId: file.meta.id,
      });
    }

    // (2) 旧逻辑遗留的重复条目（<base>-<6位hex>.md 且存在 <base>.md）。
    const groups = new Map<string, ParsedFile[]>();
    for (const file of files) {
      const match = DUPLICATE_STEM_RE.exec(file.stem);
      if (!match) continue;
      const base = match[1] as string;
      const baseFile = byStem.get(base);
      if (!baseFile) continue;
      const list = groups.get(base) ?? [];
      list.push(file);
      groups.set(base, list);
    }
    for (const [base, duplicates] of groups) {
      const baseFile = byStem.get(base) as ParsedFile;
      if (
        scheduledDeletes.has(resolve(baseFile.path)) ||
        duplicates.some((file) => scheduledDeletes.has(resolve(file.path)))
      ) {
        continue;
      }
      let latest = duplicates[0] as ParsedFile;
      let latestMs = fileTimestampMs(latest);
      for (const candidate of duplicates.slice(1)) {
        const ms = fileTimestampMs(candidate);
        if (ms > latestMs || (ms === latestMs && candidate.stem > latest.stem)) {
          latest = candidate;
          latestMs = ms;
        }
      }
      const content = contentFromTopicBody(latest.body);
      if (content === '') continue;

      const updatedRaw = latest.meta.updated_at;
      const expiresRaw = latest.meta.expires_at;
      const updateItem: NormalizedAddMemoryItem = {
        mode: 'update',
        title: latest.title,
        content,
        type: metaEntryType(latest.meta.type),
        source: metaSourceType(latest.meta.source),
        updatedAt:
          updatedRaw && isValidIsoDate(updatedRaw) ? updatedRaw : todayIsoDate(Date.now()),
        expiresAt:
          expiresRaw && (isExpiresAtNever(expiresRaw) || isValidIsoDate(expiresRaw))
            ? expiresRaw
            : 'never',
        scope: layer.scope,
        requestedTopic: baseFile.stem,
      };
      if (latest.meta.source_path) updateItem.sourcePath = latest.meta.source_path;
      prepared.push({
        item: updateItem,
        baseDir: layer.base,
        targetPath: baseFile.path,
        targetId: baseFile.meta.id,
      });

      // 最新重复条目的内容已并入正式条目，其余重复文件（含最新那个）一并删除。
      for (const duplicate of duplicates) {
        const deleteItem: NormalizedDeleteMemoryItem = {
          mode: 'delete',
          scope: layer.scope,
          requestedTopic: duplicate.stem,
          title: duplicate.title,
        };
        prepared.push({
          item: deleteItem,
          baseDir: layer.base,
          targetPath: duplicate.path,
          targetId: duplicate.meta.id,
        });
      }
    }
  }

  const scannedScopes = available.map((layer) => layer.scope);
  if (prepared.length === 0) {
    return {
      status: 'nothing_to_compact',
      approvalId: null,
      count: 0,
      totalPlanned: 0,
      truncated: false,
      scannedScopes,
      project: layers.projectName,
      items: [],
      note: '没有需要压缩的条目（未发现过期条目或旧逻辑重复条目），无需提交。',
    };
  }

  const totalPlanned = prepared.length;
  const selected = prepared.slice(0, MEMORY_PROPOSE_MAX_ITEMS);
  const truncated = totalPlanned > selected.length;
  const result = createPendingBatch(ctx, selected, {
    notePrefix:
      '这是压缩方案（只生成待审条目，未改动任何记忆文件），确认后调用 memory_commit(id) 执行。',
  });
  return {
    ...result,
    totalPlanned,
    truncated,
    remaining: totalPlanned - selected.length,
    scannedScopes,
    project: layers.projectName,
  };
}

// ---------------------------------------------------------------------------
// memory_commit
// ---------------------------------------------------------------------------

function typeSlug(type: MemoryEntryType): string {
  switch (type) {
    case '偏好':
      return 'preference';
    case '联系人':
      return 'contact';
    case '常用站点':
      return 'site';
    case '办事 SOP':
      return 'sop';
    case '索引指针':
      return 'pointer';
  }
}

function listMarkdownFiles(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function stemSet(layer: MemoryLayer): Set<string> {
  const set = new Set<string>();
  for (const file of listMarkdownFiles(layer.topicsDir)) set.add(file.replace(/\.md$/i, ''));
  for (const file of listMarkdownFiles(layer.sourcesDir)) set.add(file.replace(/\.md$/i, ''));
  return set;
}

function chooseTopicStem(base: string, entryId: string, reserved: Set<string>): string {
  const suffix = entryId.replace(/^mem_/, '').slice(0, 6);
  let candidate = base;
  if (!reserved.has(candidate)) {
    reserved.add(candidate);
    return candidate;
  }
  candidate = `${base}-${suffix}`;
  if (!reserved.has(candidate)) {
    reserved.add(candidate);
    return candidate;
  }
  let n = 2;
  while (reserved.has(`${base}-${suffix}-${n}`)) n += 1;
  candidate = `${base}-${suffix}-${n}`;
  reserved.add(candidate);
  return candidate;
}

function desiredTopicBase(item: NormalizedAddMemoryItem): string {
  const fallback = typeSlug(item.type);
  if (item.requestedTopic) return sanitizeTopicBase(item.requestedTopic, fallback);
  return sanitizeTopicBase(item.title, fallback);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesPointerLine(line: string, dir: 'topics' | 'sources', fileName: string): boolean {
  return new RegExp(`—\\s+${dir}/${escapeRegExp(fileName)}(?:\\s|$)`).test(line);
}

/** 把 INDEX.md 里指向指定主题文件的行原位替换（找不到才追加）；多余重复行一并去掉。 */
function replaceIndexPointer(
  existing: string | null,
  scope: MemoryScope,
  dir: 'topics' | 'sources',
  fileName: string,
  newLine: string,
): string {
  if (existing === null || existing.trim() === '') {
    return appendIndexLine(existing, scope, newLine);
  }
  const lines = existing.replace(/\r\n/g, '\n').split('\n');
  let replaced = false;
  const out: string[] = [];
  for (const line of lines) {
    if (matchesPointerLine(line, dir, fileName)) {
      if (!replaced) {
        out.push(newLine);
        replaced = true;
      }
      continue;
    }
    out.push(line);
  }
  if (!replaced) return appendIndexLine(existing, scope, newLine);
  return out.join('\n');
}

/** 从 INDEX.md 移除指向指定文件（topics / sources）的所有行。 */
function removeIndexPointers(
  existing: string | null,
  targets: Array<{ dir: 'topics' | 'sources'; fileName: string }>,
): string | null {
  if (existing === null || existing === '') return existing;
  const lines = existing.replace(/\r\n/g, '\n').split('\n');
  const out = lines.filter(
    (line) => !targets.some((target) => matchesPointerLine(line, target.dir, target.fileName)),
  );
  return out.join('\n');
}

/** 从 topic 文件正文（`# 标题` + 空行 + 内容）取回提炼后的内容。 */
function contentFromTopicBody(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  let start = 0;
  while (start < lines.length && lines[start].trim() === '') start += 1;
  if (start < lines.length && /^#\s+/.test(lines[start])) start += 1;
  return lines.slice(start).join('\n').trim();
}

function todayIsoDate(nowMs: number): string {
  const date = new Date(nowMs);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

interface PlannedAddOp {
  kind: 'add';
  entry: PendingMemoryEntry;
  item: NormalizedAddMemoryItem;
  topicStem: string;
  topicFileName: string;
  topicPath: string;
  sourcePointerPath?: string;
  indexLine: string;
}

interface PlannedUpdateOp {
  kind: 'update';
  entry: PendingMemoryEntry;
  item: NormalizedAddMemoryItem;
  topicStem: string;
  topicFileName: string;
  topicPath: string;
  preservedId: string;
  sourcePointerPath: string;
  indexLine: string;
}

interface PlannedDeleteOp {
  kind: 'delete';
  entry: PendingMemoryEntry;
  item: NormalizedDeleteMemoryItem;
  topicStem: string;
  topicPath: string;
  sourcePointerPath: string;
}

type PlannedOp = PlannedAddOp | PlannedUpdateOp | PlannedDeleteOp;

interface LayerPlan {
  layer: MemoryLayer;
  ops: PlannedOp[];
  indexContent: string;
}

function formatLimitMessage(label: string, metrics: MemoryIndexMetrics): string {
  return (
    `记忆常驻索引超过上限（${label}：行 ${metrics.lines}/${metrics.limits.lines}，` +
    `字节 ${metrics.bytes}/${metrics.limits.bytes}，条目 ${metrics.entries}/${metrics.limits.entries}），` +
    '已暂停写入；请人工整理压缩后再提交（可先用 memory_compact 生成压缩方案），不会静默丢弃任何条目。'
  );
}

function isBatchOrEntryExpired(record: { expiresAtMs: number; status: string }, nowMs: number): boolean {
  return record.status === 'expired' || nowMs >= record.expiresAtMs;
}

export function commitMemory(ctx: ToolCtx, rawId: unknown): Record<string, unknown> {
  // 红线：无人值守本地拒绝（并写审计），必须发生在任何落盘之前。
  ctx.guard.denyIfUnattended('memory_commit');

  if (typeof rawId !== 'string' || rawId.trim() === '') {
    throw new MemoryError('memory_commit 需要 id 参数（memory_propose 返回的待审条目 id 或 approvalId）');
  }
  const id = rawId.trim();
  const nowMs = Date.now();
  // 先扫描磁盘上的待审文件补进缓存，再清理超过有效期 + 宽限的文件；
  // 缓存保留已加载的过期记录，使过期 id 仍能给出“已过期”而不是“未知 id”。
  loadPendingFromDisk(ctx);
  cleanupExpiredPendingFiles(ctx, nowMs);

  const entriesToCommit: PendingMemoryEntry[] = [];
  let batchRecord: PendingMemoryBatch | undefined;

  const single = pendingEntries.get(id);
  if (single) {
    if (single.status === 'committed') {
      safeAudit(ctx, {
        action: 'memory_commit',
        target: id,
        result: 'rejected',
        detail: '重复提交：该待审条目已落盘',
      });
      throw new MemoryError(`待审条目 ${id} 已提交，不能重复提交`);
    }
    if (isBatchOrEntryExpired(single, nowMs)) {
      single.status = 'expired';
      safeAudit(ctx, {
        action: 'memory_commit',
        target: id,
        result: 'rejected',
        detail: '待审条目已过期',
      });
      throw new MemoryError(`待审条目 ${id} 已过期，请重新调用 memory_propose`);
    }
    entriesToCommit.push(single);
  } else {
    const batch = pendingBatches.get(id);
    if (!batch) {
      safeAudit(ctx, {
        action: 'memory_commit',
        target: id,
        result: 'rejected',
        detail: '未知待审 id（未经 memory_propose 生成）',
      });
      throw new MemoryError(
        `未知的待审 id：${id}；只能提交 memory_propose 生成并保存到本地 pending 的待审条目（不存在绕过 propose 的写入路径）`,
      );
    }
    if (batch.status === 'committed') {
      safeAudit(ctx, {
        action: 'memory_commit',
        target: id,
        result: 'rejected',
        detail: '重复提交：该审批批次已落盘',
      });
      throw new MemoryError(`审批号 ${id} 已提交，不能重复提交`);
    }
    if (isBatchOrEntryExpired(batch, nowMs)) {
      batch.status = 'expired';
      safeAudit(ctx, {
        action: 'memory_commit',
        target: id,
        result: 'rejected',
        detail: '待审批次已过期',
      });
      throw new MemoryError(`审批号 ${id} 已过期，请重新调用 memory_propose`);
    }
    batchRecord = batch;
    for (const itemId of batch.itemIds) {
      const entry = pendingEntries.get(itemId);
      if (!entry) continue;
      if (entry.status === 'committed') continue;
      if (isBatchOrEntryExpired(entry, nowMs)) {
        entry.status = 'expired';
        safeAudit(ctx, {
          action: 'memory_commit',
          target: id,
          result: 'rejected',
          detail: `待审条目 ${itemId} 已过期`,
        });
        throw new MemoryError(`待审条目 ${itemId} 已过期，请重新调用 memory_propose`);
      }
      entriesToCommit.push(entry);
    }
    if (entriesToCommit.length === 0) {
      const allCommitted =
        batch.itemIds.length > 0 &&
        batch.itemIds.every((itemId) => pendingEntries.get(itemId)?.status === 'committed');
      if (allCommitted) {
        batch.status = 'committed';
        safeAudit(ctx, {
          action: 'memory_commit',
          target: id,
          result: 'rejected',
          detail: '重复提交：该审批批次已落盘',
        });
        throw new MemoryError(`审批号 ${id} 已提交，不能重复提交`);
      }
      safeAudit(ctx, {
        action: 'memory_commit',
        target: id,
        result: 'rejected',
        detail: '审批号下没有可提交的待审条目',
      });
      throw new MemoryError(`审批号 ${id} 下没有可提交的待审条目`);
    }
  }

  const layers = resolveMemoryLayers(ctx);
  const limits = resolveMemoryLimits(ctx.config.memory);

  // 预检：先计算落盘后的 INDEX 内容并检查硬上限；任何超限都在写盘前整体拒绝（不静默丢弃、不写半截）。
  interface LayerBucket {
    layer: MemoryLayer;
    entries: PendingMemoryEntry[];
  }
  const buckets = new Map<string, LayerBucket>();
  for (const entry of entriesToCommit) {
    let layer: MemoryLayer | null = null;
    if (entry.baseDir) {
      layer = layerFromBase(entry.item.scope, entry.baseDir);
    } else {
      layer = entry.item.scope === 'global' ? layers.global : layers.project;
    }
    if (!layer) {
      safeAudit(ctx, {
        action: 'memory_commit',
        target: id,
        result: 'rejected',
        detail: '项目记忆层不可用（未配置 inboxProjectRoot / memoryProjectRoot）',
      });
      throw new MemoryError('项目记忆层不可用（未配置 inboxProjectRoot / memoryProjectRoot）');
    }
    const key = `${entry.item.scope}|${resolve(layer.base)}`;
    const bucket = buckets.get(key) ?? { layer, entries: [] };
    bucket.entries.push(entry);
    buckets.set(key, bucket);
  }

  const plans: LayerPlan[] = [];
  for (const bucket of buckets.values()) {
    const layer = bucket.layer;
    const scope = layer.scope;
    const existing = existsSync(layer.indexPath) ? readFileSync(layer.indexPath, 'utf8') : null;
    const reserved = stemSet(layer);
    let prospective: string | null = existing;
    const ops: PlannedOp[] = [];
    for (const entry of bucket.entries) {
      const item = entry.item;
      if (item.mode === 'delete') {
        const topicPath = entry.targetPath ?? join(layer.topicsDir, `${item.requestedTopic}.md`);
        const topicFileName = basename(topicPath);
        const topicStem = topicFileName.replace(/\.md$/i, '');
        const sourcePointerPath = join(layer.sourcesDir, `${topicStem}.md`);
        prospective = removeIndexPointers(prospective, [
          { dir: 'topics', fileName: topicFileName },
          { dir: 'sources', fileName: `${topicStem}.md` },
        ]);
        ops.push({ kind: 'delete', entry, item, topicStem, topicPath, sourcePointerPath });
        continue;
      }
      if (item.mode === 'update') {
        if (!entry.targetPath) {
          throw new MemoryError(`待审条目 ${entry.id} 缺少更新目标路径，请重新调用 memory_propose`);
        }
        const topicPath = entry.targetPath;
        const topicFileName = basename(topicPath);
        const topicStem = topicFileName.replace(/\.md$/i, '');
        const preservedId = entry.targetId ?? entry.id;
        const indexLine = formatIndexLine(item.type, item.title, topicFileName);
        prospective = replaceIndexPointer(prospective, scope, 'topics', topicFileName, indexLine);
        ops.push({
          kind: 'update',
          entry,
          item,
          topicStem,
          topicFileName,
          topicPath,
          preservedId,
          sourcePointerPath: join(layer.sourcesDir, `${topicStem}.md`),
          indexLine,
        });
        continue;
      }
      const base = desiredTopicBase(item);
      const topicStem = chooseTopicStem(base, entry.id, reserved);
      const topicFileName = `${topicStem}.md`;
      const indexLine = formatIndexLine(item.type, item.title, topicFileName);
      prospective = appendIndexLine(prospective, scope, indexLine);
      const op: PlannedAddOp = {
        kind: 'add',
        entry,
        item,
        topicStem,
        topicFileName,
        topicPath: join(layer.topicsDir, topicFileName),
        indexLine,
      };
      if (item.sourcePath) {
        op.sourcePointerPath = join(layer.sourcesDir, `${topicStem}.md`);
      }
      ops.push(op);
    }
    plans.push({ layer, ops, indexContent: prospective ?? '' });
  }

  // 与 getMemoryIndex 共用同一口径：按层与合计一起判断，避免提交前后结论不一致。
  const overrides: Partial<Record<MemoryScope, { exists: boolean; content: string }>> = {};
  for (const plan of plans) {
    overrides[plan.layer.scope] = { exists: true, content: plan.indexContent };
  }
  const evaluation = evaluateMemoryLimits(layers, limits, overrides);
  let limitBreach: { label: string; metrics: MemoryIndexMetrics } | null = null;
  if (!evaluation.global.withinLimits) {
    limitBreach = { label: '全局', metrics: evaluation.global };
  } else if (evaluation.project && !evaluation.project.withinLimits) {
    limitBreach = { label: '项目', metrics: evaluation.project };
  } else if (!evaluation.combined.withinLimits) {
    limitBreach = { label: '全局与项目合计', metrics: evaluation.combined };
  }
  if (limitBreach) {
    const { label, metrics } = limitBreach;
    safeAudit(ctx, {
      action: 'memory_commit',
      target: id,
      result: 'limit_exceeded',
      detail: `scope=${label}; lines=${metrics.lines}/${metrics.limits.lines}; bytes=${metrics.bytes}/${metrics.limits.bytes}; entries=${metrics.entries}/${metrics.limits.entries}`,
    });
    throw new MemoryError(formatLimitMessage(label, metrics), 'limit_exceeded');
  }

  // 写盘：topics 详情层 → sources 指针层 → INDEX.md 常驻索引层。
  const refreshedUpdatedAt = todayIsoDate(nowMs);
  const writtenEntries: Array<Record<string, unknown>> = [];
  let updatedCount = 0;
  let deletedCount = 0;
  try {
    for (const plan of plans) {
      mkdirSync(plan.layer.topicsDir, { recursive: true });
      mkdirSync(plan.layer.sourcesDir, { recursive: true });
      for (const op of plan.ops) {
        if (op.kind === 'add') {
          const item = op.item;
          writeFileSync(
            op.topicPath,
            buildTopicFile({
              id: op.entry.id,
              title: item.title,
              content: item.content,
              type: item.type,
              source: item.source,
              sourcePath: item.sourcePath,
              updatedAt: item.updatedAt,
              expiresAt: item.expiresAt,
            }),
            'utf8',
          );
          if (op.sourcePointerPath && item.sourcePath) {
            writeFileSync(
              op.sourcePointerPath,
              buildSourcePointerFile({
                entryId: op.entry.id,
                topicFileName: op.topicFileName,
                type: item.type,
                source: item.source,
                sourcePath: item.sourcePath,
                updatedAt: item.updatedAt,
                expiresAt: item.expiresAt,
                createdAt: new Date(nowMs).toISOString(),
              }),
              'utf8',
            );
          }
        } else if (op.kind === 'update') {
          const item = op.item;
          writeFileSync(
            op.topicPath,
            buildTopicFile({
              id: op.preservedId,
              title: item.title,
              content: item.content,
              type: item.type,
              source: item.source,
              sourcePath: item.sourcePath,
              updatedAt: refreshedUpdatedAt,
              expiresAt: item.expiresAt,
            }),
            'utf8',
          );
          if (item.sourcePath) {
            writeFileSync(
              op.sourcePointerPath,
              buildSourcePointerFile({
                entryId: op.preservedId,
                topicFileName: op.topicFileName,
                type: item.type,
                source: item.source,
                sourcePath: item.sourcePath,
                updatedAt: refreshedUpdatedAt,
                expiresAt: item.expiresAt,
                createdAt: new Date(nowMs).toISOString(),
              }),
              'utf8',
            );
          } else if (existsSync(op.sourcePointerPath)) {
            unlinkSync(op.sourcePointerPath);
          }
        } else {
          if (existsSync(op.topicPath)) unlinkSync(op.topicPath);
          if (existsSync(op.sourcePointerPath)) unlinkSync(op.sourcePointerPath);
        }
      }
      writeFileSync(plan.layer.indexPath, plan.indexContent, 'utf8');
    }
  } catch (err) {
    const message = ctx.guard.redact(err instanceof Error ? err.message : String(err));
    safeAudit(ctx, {
      action: 'memory_commit',
      target: id,
      result: 'error',
      detail: `落盘失败：${message}`,
    });
    throw new MemoryError(`写入记忆失败：${message}`, 'write_failed');
  }

  for (const plan of plans) {
    for (const op of plan.ops) {
      const entry = op.entry;
      entry.status = 'committed';
      entry.topic = op.topicStem;
      if (op.kind === 'delete') {
        deletedCount += 1;
        const view: Record<string, unknown> = {
          id: entry.targetId ?? entry.id,
          mode: 'delete',
          title: op.item.title,
          scope: op.item.scope,
          topic: op.topicStem,
          topicPath: op.topicPath,
          indexPath: plan.layer.indexPath,
          deleted: true,
        };
        writtenEntries.push(view);
        safeAudit(ctx, {
          action: 'memory_commit',
          target: op.topicPath,
          result: 'ok',
          detail: `mode=delete; id=${entry.targetId ?? entry.id}; scope=${op.item.scope}`,
        });
      } else if (op.kind === 'update') {
        updatedCount += 1;
        const item = op.item;
        const view: Record<string, unknown> = {
          id: op.preservedId,
          mode: 'update',
          title: item.title,
          type: item.type,
          source: item.source,
          updated_at: refreshedUpdatedAt,
          expires_at: item.expiresAt,
          scope: item.scope,
          topic: op.topicStem,
          topicPath: op.topicPath,
          indexPath: plan.layer.indexPath,
        };
        if (item.sourcePath) {
          view.source_path = item.sourcePath;
          view.sourcePointerPath = op.sourcePointerPath;
        }
        writtenEntries.push(view);
        safeAudit(ctx, {
          action: 'memory_commit',
          target: op.topicPath,
          result: 'ok',
          detail: `mode=update; id=${op.preservedId}; scope=${item.scope}; type=${item.type}; expires_at=${item.expiresAt}`,
        });
      } else {
        const item = op.item;
        const view: Record<string, unknown> = {
          id: entry.id,
          mode: 'add',
          title: item.title,
          type: item.type,
          source: item.source,
          updated_at: item.updatedAt,
          expires_at: item.expiresAt,
          scope: item.scope,
          topic: op.topicStem,
          topicPath: op.topicPath,
          indexPath: plan.layer.indexPath,
        };
        if (item.sourcePath) {
          view.source_path = item.sourcePath;
          view.sourcePointerPath = op.sourcePointerPath;
        }
        writtenEntries.push(view);
        safeAudit(ctx, {
          action: 'memory_commit',
          target: op.topicPath,
          result: 'ok',
          detail: `mode=add; id=${entry.id}; scope=${item.scope}; type=${item.type}; expires_at=${item.expiresAt}`,
        });
      }
    }
  }
  if (batchRecord) batchRecord.status = 'committed';
  for (const entry of entriesToCommit) {
    const batch = pendingBatches.get(entry.approvalId);
    if (!batch) continue;
    const allCommitted = batch.itemIds.every(
      (itemId) => pendingEntries.get(itemId)?.status === 'committed',
    );
    if (allCommitted) batch.status = 'committed';
  }

  const warnings: string[] = [];
  // 同步更新磁盘上的待审批次文件，使重启后仍能识别“已提交”而不是回到待审状态。
  const affectedApprovals = new Set<string>();
  if (batchRecord) affectedApprovals.add(batchRecord.approvalId);
  for (const entry of entriesToCommit) affectedApprovals.add(entry.approvalId);
  for (const approvalId of affectedApprovals) {
    const batch = pendingBatches.get(approvalId);
    if (!batch) continue;
    try {
      writePendingBatchFile(ctx, approvalId, batch);
    } catch (err) {
      const message = ctx.guard.redact(err instanceof Error ? err.message : String(err));
      warnings.push(`待审文件状态更新失败（不影响已落盘记忆）：${message}`);
    }
  }
  cleanupExpiredPendingFiles(ctx, nowMs);

  // 本次提交实际写入的项目层（可能来自 project 命名空间）用于过期检查与返回计量。
  const writtenProjectLayer = plans.find((plan) => plan.layer.scope === 'project')?.layer;
  const effectiveLayers = {
    global: layers.global,
    project: writtenProjectLayer ?? layers.project,
  };
  const expired = collectExpiredEntries(effectiveLayers, new Date(nowMs));
  if (expired.length > 0) {
    warnings.push(`检测到 ${expired.length} 条已过期条目，建议整理（压缩合并 / 清理请人工处理）`);
  }
  const lastPlan = plans[plans.length - 1];
  const firstOp = plans[0]?.ops[0];
  const payload: Record<string, unknown> = {
    status: 'committed',
    id,
    committedCount: writtenEntries.length,
    updatedCount,
    deletedCount,
    entries: writtenEntries,
    metrics: {
      global: readIndexMetrics(effectiveLayers.global.indexPath, limits),
      project: effectiveLayers.project
        ? readIndexMetrics(effectiveLayers.project.indexPath, limits)
        : null,
    },
    warnings,
    needsCompaction: warnings.length > 0,
    needs_compaction: warnings.length > 0,
    message: warnings.length > 0 ? `已落盘 ${writtenEntries.length} 条，但有警告需关注。` : `已落盘 ${writtenEntries.length} 条记忆。`,
  };
  if (writtenEntries.length === 1 && firstOp && lastPlan) {
    const only = writtenEntries[0];
    payload.topic = only.topic;
    payload.topicPath = only.topicPath;
    payload.indexPath = only.indexPath;
    if (only.sourcePointerPath) payload.sourcePointerPath = only.sourcePointerPath;
    payload.entry = only;
  }
  return payload;
}

// ---------------------------------------------------------------------------
// 读取、检索、索引
// ---------------------------------------------------------------------------

interface ParsedFile {
  scope: MemoryScope;
  layer: MemoryLayer;
  kind: 'topic' | 'source';
  fileName: string;
  stem: string;
  path: string;
  meta: MemoryTopicMeta;
  title: string;
  body: string;
}

function readParsedFiles(layer: MemoryLayer, kind: 'topic' | 'source'): ParsedFile[] {
  const dir = kind === 'topic' ? layer.topicsDir : layer.sourcesDir;
  const files: ParsedFile[] = [];
  for (const fileName of listMarkdownFiles(dir)) {
    const filePath = join(dir, fileName);
    let text: string;
    try {
      text = readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    const { meta, body } = parseFrontmatter(text);
    const stem = fileName.replace(/\.md$/i, '');
    let title = titleFromBody(body, meta.title ?? stem);
    if (kind === 'source') title = `原文指针：${meta.source_path ?? stem}`;
    files.push({ scope: layer.scope, layer, kind, fileName, stem, path: filePath, meta, title, body });
  }
  return files;
}

function collectExpiredEntries(
  layers: { global: MemoryLayer; project: MemoryLayer | null },
  now: Date,
): Array<{ scope: MemoryScope; topic: string; path: string; expires_at: string }> {
  const expired: Array<{ scope: MemoryScope; topic: string; path: string; expires_at: string }> = [];
  const available = layers.project ? [layers.global, layers.project] : [layers.global];
  for (const layer of available) {
    for (const file of readParsedFiles(layer, 'topic')) {
      const expires = file.meta.expires_at;
      if (!expires || isExpiresAtNever(expires)) continue;
      if (isEntryExpired(expires, now)) {
        expired.push({ scope: layer.scope, topic: file.stem, path: file.path, expires_at: expires });
      }
    }
  }
  return expired;
}

interface MemoryLimitEvaluation {
  global: MemoryIndexMetrics;
  project: MemoryIndexMetrics | null;
  combined: MemoryIndexMetrics;
}

/**
 * 记忆常驻索引上限的统一计算：memory_index 与 memory_commit 预检共用同一函数，
 * 保证按层（全局 / 项目）与合计两种口径的结论一致。
 */
function evaluateMemoryLimits(
  layers: { global: MemoryLayer; project: MemoryLayer | null },
  limits: MemoryLimits,
  overrides: Partial<Record<MemoryScope, { exists: boolean; content: string }>> = {},
): MemoryLimitEvaluation {
  interface Snapshot {
    scope: MemoryScope;
    layer: MemoryLayer;
    exists: boolean;
    content: string;
    bytes: number;
  }
  const snapshot = (scope: MemoryScope, layer: MemoryLayer): Snapshot => {
    const override = overrides[scope];
    if (override) {
      return {
        scope,
        layer,
        exists: override.exists,
        content: override.content,
        bytes: countIndexBytes(override.content),
      };
    }
    const read = readIndexContent(layer.indexPath);
    return { scope, layer, exists: read.exists, content: read.content, bytes: read.bytes };
  };
  const toMetrics = (snap: Snapshot): MemoryIndexMetrics => {
    const lines = countIndexLines(snap.content);
    const entries = countIndexEntries(snap.content);
    const over: MemoryIndexOver = {
      lines: lines > limits.lines,
      bytes: snap.bytes > limits.bytes,
      entries: entries > limits.entries,
    };
    return {
      indexPath: snap.layer.indexPath,
      exists: snap.exists,
      lines,
      bytes: snap.bytes,
      entries,
      limits,
      withinLimits: !over.lines && !over.bytes && !over.entries,
      over,
    };
  };

  const globalSnap = snapshot('global', layers.global);
  const projectSnap = layers.project ? snapshot('project', layers.project) : null;
  const globalMetrics = toMetrics(globalSnap);
  const projectMetrics = projectSnap ? toMetrics(projectSnap) : null;

  const totalLines = globalMetrics.lines + (projectMetrics?.lines ?? 0);
  const totalBytes = globalMetrics.bytes + (projectMetrics?.bytes ?? 0);
  const totalEntries = globalMetrics.entries + (projectMetrics?.entries ?? 0);
  const over: MemoryIndexOver = {
    lines: totalLines > limits.lines,
    bytes: totalBytes > limits.bytes,
    entries: totalEntries > limits.entries,
  };
  const combined: MemoryIndexMetrics = {
    indexPath: null,
    exists: globalMetrics.exists || Boolean(projectMetrics?.exists),
    lines: totalLines,
    bytes: totalBytes,
    entries: totalEntries,
    limits,
    withinLimits: !over.lines && !over.bytes && !over.entries,
    over,
  };
  return { global: globalMetrics, project: projectMetrics, combined };
}

function combinedLimitReason(metrics: MemoryIndexMetrics): string {
  return `全局与项目常驻索引合计超过上限（行 ${metrics.lines}/${metrics.limits.lines}，字节 ${metrics.bytes}/${metrics.limits.bytes}，条目 ${metrics.entries}/${metrics.limits.entries}）`;
}

export function getMemoryIndex(ctx: ToolCtx, rawProject?: unknown): Record<string, unknown> {
  const layers = resolveMemoryLayers(ctx, rawProject);
  const limits = resolveMemoryLimits(ctx.config.memory);
  const now = new Date();
  // 只读扫描磁盘上的待审文件，使重启 / 换进程后 memory_index 也能列出待审条目。
  loadPendingFromDisk(ctx);
  const evaluation = evaluateMemoryLimits(layers, limits);
  const globalContent = readIndexContent(layers.global.indexPath);
  const projectContent = layers.project ? readIndexContent(layers.project.indexPath) : null;

  const globalView = {
    scope: 'global' as const,
    base: layers.global.base,
    available: true,
    content: globalContent.content,
    ...evaluation.global,
  };
  const projectView = layers.project
    ? {
        scope: 'project' as const,
        project: layers.projectName,
        base: layers.project.base,
        available: true,
        content: projectContent?.content ?? '',
        ...(evaluation.project as MemoryIndexMetrics),
      }
    : {
        scope: 'project' as const,
        project: layers.projectName,
        base: null,
        available: false,
        content: '',
        ...emptyIndexMetrics(null, limits),
      };
  const expired = collectExpiredEntries(layers, now);
  const pendingRecords = [...pendingEntries.values()]
    .filter((entry) => entry.status === 'pending' && now.getTime() < entry.expiresAtMs)
    .sort((a, b) => b.createdAtMs - a.createdAtMs || a.id.localeCompare(b.id));
  const pending = {
    count: pendingRecords.length,
    truncated: pendingRecords.length > PENDING_SUMMARY_LIMIT,
    items: pendingRecords.slice(0, PENDING_SUMMARY_LIMIT).map((entry) => ({
      id: entry.id,
      approvalId: entry.approvalId,
      mode: entry.item.mode ?? 'add',
      scope: entry.item.scope,
      topic: entry.item.requestedTopic ?? entry.topic ?? null,
      title: entry.item.title,
      expiresAt: new Date(entry.expiresAtMs).toISOString(),
    })),
  };

  const reasons: string[] = [];
  if (!evaluation.global.withinLimits) reasons.push('全局记忆常驻索引超过硬上限（行 / 字节 / 条目）');
  if (evaluation.project && !evaluation.project.withinLimits) {
    reasons.push('项目记忆常驻索引超过硬上限（行 / 字节 / 条目）');
  }
  if (!evaluation.combined.withinLimits) reasons.push(combinedLimitReason(evaluation.combined));
  if (expired.length > 0) reasons.push(`存在 ${expired.length} 条已过期条目，建议整理`);
  const warnings: string[] = [];
  if (!layers.project) warnings.push('未配置 inboxProjectRoot，项目记忆层不可用（仅返回全局记忆）');
  if (!globalView.exists) warnings.push('全局 INDEX.md 尚不存在（尚无落盘记忆）');
  if (layers.project && !projectView.exists) warnings.push('项目 INDEX.md 尚不存在（尚无项目补充记忆）');

  return {
    projectName: layers.projectName,
    global: globalView,
    project: projectView,
    combined: evaluation.combined,
    limits,
    needsCompaction: reasons.length > 0,
    needs_compaction: reasons.length > 0,
    compactionReasons: reasons,
    expiredCount: expired.length,
    expired: expired.slice(0, 20),
    pending,
    warnings,
    note: '常驻索引层只含索引与指针；详情请用 memory_read(topic)，检索请用 memory_search(query)。',
  };
}

function parseScopeArg(raw: unknown): MemoryScope | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') throw new MemoryError('scope 必须是 global 或 project');
  const key = raw.trim().toLowerCase();
  if (key === 'global' || key === '全局') return 'global';
  if (key === 'project' || key === '项目') return 'project';
  throw new MemoryError(`scope 非法："${collapseSingleLine(raw, 20)}"；只允许 global 或 project`);
}

function scopedLayers(
  layers: { global: MemoryLayer; project: MemoryLayer | null },
  scope: MemoryScope | undefined,
): MemoryLayer[] {
  if (scope === 'global') return [layers.global];
  if (scope === 'project') {
    if (!layers.project) throw new MemoryError('项目记忆层不可用（未配置 inboxProjectRoot）');
    return [layers.project];
  }
  return layers.project ? [layers.global, layers.project] : [layers.global];
}

function isFileExpired(file: ParsedFile, now: Date): boolean {
  const expires = file.meta.expires_at;
  return Boolean(expires && isEntryExpired(expires, now));
}

function matchParsedFile(files: ParsedFile[], lower: string): { file: ParsedFile; matchedBy: string } | undefined {
  const byStem = files
    .filter((file) => file.stem.toLowerCase() === lower)
    .map((file) => ({ file, matchedBy: 'stem' }))[0];
  if (byStem) return byStem;
  const byId = files
    .filter((file) => (file.meta.id ?? file.meta.entry_id ?? '').toLowerCase() === lower)
    .map((file) => ({ file, matchedBy: 'id' }))[0];
  if (byId) return byId;
  const byTitle = files
    .filter((file) => file.title.toLowerCase() === lower)
    .map((file) => ({ file, matchedBy: 'title' }))[0];
  if (byTitle) return byTitle;
  return files
    .filter((file) => file.stem.toLowerCase().startsWith(`${lower}-`))
    .map((file) => ({ file, matchedBy: 'prefix' }))[0];
}

function metadataView(meta: MemoryTopicMeta, kind: 'topic' | 'source', title: string): Record<string, unknown> {
  const out: Record<string, unknown> = { title };
  if (kind === 'topic') {
    if (meta.id) out.id = meta.id;
  } else if (meta.entry_id) {
    out.id = meta.entry_id;
  }
  if (meta.type) out.type = meta.type;
  if (meta.source) out.source = meta.source;
  if (meta.source_path) out.source_path = meta.source_path;
  if (meta.updated_at) out.updated_at = meta.updated_at;
  if (meta.expires_at) out.expires_at = meta.expires_at;
  return out;
}

function isInsideDir(target: string, dir: string): boolean {
  const resolvedTarget = resolve(target);
  const resolvedDir = resolve(dir);
  return resolvedTarget === resolvedDir || resolvedTarget.startsWith(`${resolvedDir}${sep}`);
}

export function readMemory(
  ctx: ToolCtx,
  rawTopic: unknown,
  rawScope?: unknown,
  rawIncludeExpired?: unknown,
  rawProject?: unknown,
): Record<string, unknown> {
  if (typeof rawTopic !== 'string' || rawTopic.trim() === '') {
    throw new MemoryError('memory_read 需要 topic 参数（主题名、主题 id 或 topics/ 下的文件名）');
  }
  const raw = rawTopic.trim();
  const scope = parseScopeArg(rawScope);
  const includeExpired = rawIncludeExpired === true;
  const now = new Date();
  const layers = resolveMemoryLayers(ctx, rawProject);
  const available = scopedLayers(layers, scope);

  // 允许直接传入记忆目录内的绝对路径（例如 commit 返回的 topicPath）。
  if (isAbsolute(raw)) {
    const resolved = resolve(raw);
    for (const layer of available) {
      for (const kind of ['topic', 'source'] as const) {
        const dir = kind === 'topic' ? layer.topicsDir : layer.sourcesDir;
        if (!isInsideDir(resolved, dir)) continue;
        if (!existsSync(resolved)) continue;
        const text = readFileSync(resolved, 'utf8');
        const { meta, body } = parseFrontmatter(text);
        if (!includeExpired && meta.expires_at && isEntryExpired(meta.expires_at, now)) {
          throw new MemoryError(
            `记忆条目已过期（expires_at: ${meta.expires_at}），默认不返回；如需查看请传 includeExpired: true`,
            'expired',
          );
        }
        const stem = resolved.replace(/\\/g, '/').split('/').pop()?.replace(/\.md$/i, '') ?? '';
        const title = kind === 'topic' ? titleFromBody(body, meta.title ?? stem) : `原文指针：${meta.source_path ?? stem}`;
        return {
          scope: layer.scope,
          kind,
          topic: stem,
          path: resolved,
          content: text,
          metadata: metadataView(meta, kind, title),
          matchedBy: 'path',
        };
      }
    }
    // 绝对路径不在记忆目录内时按非法参数处理，防止越界读取。
    throw new MemoryError('topic 路径不在记忆目录范围内，已拒绝');
  }

  let normalized = raw.replace(/\\/g, '/');
  let kindHint: 'topic' | 'source' | undefined;
  if (normalized.startsWith('topics/')) {
    kindHint = 'topic';
    normalized = normalized.slice('topics/'.length);
  } else if (normalized.startsWith('sources/')) {
    kindHint = 'source';
    normalized = normalized.slice('sources/'.length);
  }
  if (normalized.includes('/') || normalized.includes('..') || normalized.includes('\u0000')) {
    throw new MemoryError('topic 参数非法（只能是主题名、主题 id 或 topics/ 下的文件名）');
  }
  const needle = normalized.replace(/\.md$/i, '').trim();
  if (needle === '') throw new MemoryError('topic 参数不能为空');
  const lower = needle.toLowerCase();

  let expiredMatchFound = false;
  for (const layer of available) {
    const kinds: Array<'topic' | 'source'> = kindHint ? [kindHint] : ['topic', 'source'];
    for (const kind of kinds) {
      const files = readParsedFiles(layer, kind);
      const visible = includeExpired ? files : files.filter((file) => !isFileExpired(file, now));
      const match = matchParsedFile(visible, lower);
      if (match) {
        const { file } = match;
        const text = readFileSync(file.path, 'utf8');
        return {
          scope: layer.scope,
          kind,
          topic: file.stem,
          path: file.path,
          content: text,
          metadata: metadataView(file.meta, kind, file.title),
          matchedBy: match.matchedBy,
        };
      }
      if (!includeExpired) {
        const hidden = files.filter((file) => isFileExpired(file, now));
        if (matchParsedFile(hidden, lower)) expiredMatchFound = true;
      }
    }
  }

  const stems = available.flatMap((layer) =>
    readParsedFiles(layer, 'topic')
      .filter((file) => includeExpired || !isFileExpired(file, now))
      .map((file) => file.stem),
  );
  const hint = stems.length > 0 ? `；可用主题（最多 10 个）：${stems.slice(0, 10).join('、')}` : '';
  const expiredHint = expiredMatchFound
    ? '（匹配的条目已过期，默认不返回；如需查看请传 includeExpired: true）'
    : '';
  throw new MemoryError(`未找到记忆主题：${raw}${hint}${expiredHint}`, 'not_found');
}

function makeSnippet(text: string, terms: string[], maxChars = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat === '') return '';
  const lower = flat.toLowerCase();
  let pos = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0) {
      pos = idx;
      break;
    }
  }
  const chars = Array.from(flat);
  if (chars.length <= maxChars && pos < 0) return flat;
  const startChar = pos < 0 ? 0 : Math.max(0, Array.from(flat.slice(0, pos)).length - 30);
  const slice = chars.slice(startChar, startChar + maxChars).join('');
  const prefix = startChar > 0 ? '…' : '';
  const suffix = startChar + maxChars < chars.length ? '…' : '';
  return `${prefix}${slice}${suffix}`;
}

export function searchMemory(
  ctx: ToolCtx,
  rawQuery: unknown,
  rawScope?: unknown,
  rawLimit?: unknown,
  rawIncludeExpired?: unknown,
  rawProject?: unknown,
): Record<string, unknown> {
  if (typeof rawQuery !== 'string' || rawQuery.trim() === '') {
    throw new MemoryError('memory_search 需要非空 query 参数');
  }
  const query = rawQuery.trim();
  const scope = parseScopeArg(rawScope);
  const includeExpired = rawIncludeExpired === true;
  const now = new Date();
  let limit = 20;
  if (typeof rawLimit === 'number' && Number.isFinite(rawLimit)) {
    limit = Math.max(1, Math.min(50, Math.floor(rawLimit)));
  }
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (haystack: string): boolean => {
    const lower = haystack.toLowerCase();
    return terms.every((term) => lower.includes(term));
  };

  const layers = resolveMemoryLayers(ctx, rawProject);
  const available = scopedLayers(layers, scope);
  const hits: Array<Record<string, unknown>> = [];
  const seenTopicPaths = new Set<string>();

  for (const layer of available) {
    const expiredPaths = new Set<string>();
    const topicFiles = readParsedFiles(layer, 'topic');
    const sourceFiles = readParsedFiles(layer, 'source');
    if (!includeExpired) {
      for (const file of [...topicFiles, ...sourceFiles]) {
        if (isFileExpired(file, now)) expiredPaths.add(resolve(file.path));
      }
    }

    for (const file of topicFiles) {
      if (expiredPaths.has(resolve(file.path))) continue;
      const metaText = Object.values(file.meta).filter(Boolean).join(' ');
      const haystack = `${file.title}\n${metaText}\n${file.body}`;
      if (!matches(haystack)) continue;
      const hit: Record<string, unknown> = {
        scope: layer.scope,
        kind: 'topic',
        id: file.meta.id ?? file.stem,
        title: file.title,
        path: file.path,
        snippet: makeSnippet(file.body, terms),
      };
      if (file.meta.type) hit.type = file.meta.type;
      if (file.meta.source) hit.source = file.meta.source;
      if (file.meta.source_path) hit.source_path = file.meta.source_path;
      if (file.meta.updated_at) hit.updated_at = file.meta.updated_at;
      if (file.meta.expires_at) hit.expires_at = file.meta.expires_at;
      hits.push(hit);
      seenTopicPaths.add(resolve(file.path));
    }

    for (const file of sourceFiles) {
      if (expiredPaths.has(resolve(file.path))) continue;
      const metaText = Object.values(file.meta).filter(Boolean).join(' ');
      const haystack = `${file.title}\n${metaText}\n${file.body}`;
      if (!matches(haystack)) continue;
      const hit: Record<string, unknown> = {
        scope: layer.scope,
        kind: 'source',
        id: file.meta.entry_id ?? file.stem,
        title: file.title,
        path: file.path,
        snippet: makeSnippet(`${file.meta.source_path ?? ''} ${file.body}`, terms),
      };
      if (file.meta.type) hit.type = file.meta.type;
      if (file.meta.source) hit.source = file.meta.source;
      if (file.meta.source_path) hit.source_path = file.meta.source_path;
      if (file.meta.updated_at) hit.updated_at = file.meta.updated_at;
      if (file.meta.expires_at) hit.expires_at = file.meta.expires_at;
      hits.push(hit);
    }

    const { content } = readIndexContent(layer.indexPath);
    if (content !== '') {
      for (const line of content.split(/\r?\n/)) {
        if (!/^\s*(?:[-*+]|\d+[.)])\s+\S/.test(line)) continue;
        if (!matches(line)) continue;
        const pointer = /—\s+(topics|sources)\/([^\s)]+?\.md)/.exec(line);
        if (pointer) {
          const kind = pointer[1];
          const pointerPath = join(
            kind === 'topics' ? layer.topicsDir : layer.sourcesDir,
            pointer[2],
          );
          if (expiredPaths.has(resolve(pointerPath))) continue;
          if (kind === 'topics' && seenTopicPaths.has(resolve(pointerPath))) continue;
        }
        hits.push({
          scope: layer.scope,
          kind: 'index',
          title: line.trim().replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ''),
          path: layer.indexPath,
          snippet: makeSnippet(line, terms),
        });
      }
    }
  }

  const total = hits.length;
  const truncated = total > limit;
  return {
    query,
    searchedScopes: available.map((layer) => layer.scope),
    total,
    truncated,
    hits: hits.slice(0, limit),
  };
}
