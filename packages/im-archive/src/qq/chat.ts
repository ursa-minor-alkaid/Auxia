/**
 * QQ「选定聊天记录」人工投递归档（qq_chat_import）。
 *
 * 红线：
 * - 只接收用户主动投递的内联文本或文本文件；绝不接触 QQ 进程、数据库、窗口，不做 UI 自动化；
 * - 不解密 QQ 数据库、不读取 QQ 数据目录，拒绝 .db / .sqlite / db_storage 与 config.qq.sourceDirs 内的文件；
 * - 原样落盘到 qq/raw/chat/YYYY-MM/：不改写内容、不做 CRLF→LF 归一；超过 5 MB 直接拒绝（不截断）；
 * - 只返回路径与计数，不返回正文；内容属于不可信外部内容。
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import { expandHome } from '../../../admin-shared/paths.js';
import type { ToolCtx } from '../types.js';
import { formatLocalDate } from './exclude.js';
import { parseChatManifest, writeChatManifest } from './manifest.js';
import { sanitizeSourceLabel } from './notes.js';
import {
  assertWriteAllowed,
  chatRawManifestPath,
  chatRawMonthDir,
  chatRawRoot,
  isInsideOrEqual,
  qqPaths,
  resolveSourceDirs,
  toPosix,
} from './paths.js';
import type { ChatManifestRow } from './types.js';

/** 仅接收文本类投递文件。 */
export const CHAT_IMPORT_ALLOWED_EXTENSIONS: ReadonlySet<string> = new Set(['.txt', '.md', '.log']);
/** 图片类扩展名：不接受作为 filePath，提示改用模型读图转写后的 content。 */
export const CHAT_IMPORT_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.heic',
  '.tif',
  '.tiff',
]);
/** 数据库 / SQLite 附属文件：一律拒绝，不解密。 */
export const CHAT_IMPORT_DB_EXTENSIONS: ReadonlySet<string> = new Set([
  '.db',
  '.db-wal',
  '.db-shm',
  '.db-journal',
  '.sqlite',
  '.sqlite3',
  '.sqlite-wal',
  '.sqlite-shm',
  '.sqlite-journal',
]);
/** 单个投递上限 5 MB；超出直接拒绝，不截断。 */
export const CHAT_IMPORT_MAX_BYTES = 5 * 1024 * 1024;

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

function requireLine(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new Error(`${name} 必填，且必须是字符串`);
  const cleaned = value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned === '') throw new Error(`${name} 不能为空`);
  return cleaned;
}

function parseChatDate(value: unknown): string {
  if (typeof value !== 'string') throw new Error('date 必须是 YYYY-MM-DD 格式的字符串');
  const trimmed = value.trim();
  const match = DATE_ONLY.exec(trimmed);
  if (!match) throw new Error('date 格式应为 YYYY-MM-DD');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new Error('date 不是有效日期');
  }
  return trimmed;
}

function formatStamp(now: Date): string {
  const date = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
    now.getDate(),
  ).padStart(2, '0')}`;
  const time = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(
    2,
    '0',
  )}${String(now.getSeconds()).padStart(2, '0')}`;
  return `${date}-${time}`;
}

/** 行数：按 CRLF / CR / LF 分行；结尾换行不额外计一行；空内容为 0。 */
function countLines(text: string): number {
  if (text === '') return 0;
  const breaks = text.match(/\r\n|\r|\n/g);
  const count = breaks ? breaks.length : 0;
  return /(?:\r\n|\r|\n)$/.test(text) ? count : count + 1;
}

function hasDbStorageSegment(filePath: string): boolean {
  return filePath.split(/[\\/]+/).some((segment) => segment.toLowerCase() === 'db_storage');
}

/**
 * 投递文件硬拒绝校验：全部发生在读取文件之前。
 * 拒绝：路径位于 db_storage 下、位于 config.qq.sourceDirs 内、数据库类扩展名、
 * 非 {.txt, .md, .log} 扩展名、非普通文件、大小超过 5 MB。
 */
async function resolveChatSourceFile(ctx: ToolCtx, rawPath: unknown): Promise<string> {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new Error('filePath 必须是非空字符串路径');
  }
  const resolved = resolve(expandHome(rawPath.trim()));
  if (hasDbStorageSegment(resolved)) {
    throw new Error('拒绝导入：路径位于 db_storage 目录下（不读取 QQ 数据目录/数据库）');
  }
  for (const sourceDir of resolveSourceDirs(ctx)) {
    if (isInsideOrEqual(sourceDir, resolved)) {
      throw new Error('拒绝导入：文件位于 config.qq.sourceDirs QQ 源目录内（不读取 QQ 数据目录）');
    }
  }
  const ext = extname(resolved).toLowerCase();
  if (CHAT_IMPORT_DB_EXTENSIONS.has(ext)) {
    throw new Error(`拒绝导入：不支持数据库文件（${ext}），不解密 QQ 数据库`);
  }
  if (!CHAT_IMPORT_ALLOWED_EXTENSIONS.has(ext)) {
    if (CHAT_IMPORT_IMAGE_EXTENSIONS.has(ext)) {
      throw new Error(
        '拒绝导入：filePath 不支持截图/图片；请由模型读图把图中文字转写为文本后通过 content 投递（本工具不做 OCR）',
      );
    }
    throw new Error('拒绝导入：仅支持 .txt / .md / .log 文本文件（截图/图片请由模型读图转写后通过 content 投递）');
  }
  let info: import('node:fs').Stats;
  try {
    info = await lstat(resolved);
  } catch {
    throw new Error('filePath 不存在或无法读取');
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error('filePath 必须是普通文本文件（不接受符号链接或目录）');
  }
  if (info.size > CHAT_IMPORT_MAX_BYTES) {
    throw new Error(`拒绝导入：文件大小 ${info.size} 字节超过 5 MB 上限（不截断）`);
  }
  return resolved;
}

export interface ChatImportInput {
  content?: unknown;
  filePath?: unknown;
  group?: unknown;
  timeRange?: unknown;
  provider?: unknown;
  date?: unknown;
  /** 当前时间（测试注入用）；缺省取系统时间。 */
  now?: Date;
}

export interface ChatImportResult {
  duplicate: boolean;
  path: string;
  id: string;
  archiveRelPath: string;
  fileName: string;
  sha1Prefix: string;
  date: string;
  month: string;
  group: string;
  timeRange: string;
  provider: string;
  size: number;
  chars: number;
  lines: number;
  deliveredAt: string;
  manifestPath: string;
  summary: string;
}

/**
 * 把用户主动投递的选定聊天记录原样归档到 qq/raw/chat/<YYYY-MM>/。
 * 同月清单已有相同 sha1 时不重复落盘，返回既有路径并标记 duplicate。
 */
export async function importQqChat(
  ctx: ToolCtx,
  input: ChatImportInput,
): Promise<ChatImportResult> {
  const paths = qqPaths(ctx);
  if (!paths) throw new Error('未配置归档根目录（inboxProjectRoot 缺失），无法导入聊天记录');
  const archive = paths.archive;
  const now = input.now instanceof Date ? input.now : new Date();

  const hasContent = input.content !== undefined;
  const hasFilePath = input.filePath !== undefined;
  if (hasContent && hasFilePath) throw new Error('content 与 filePath 互斥：只能提供其一');
  if (!hasContent && !hasFilePath) throw new Error('必须提供 content 或 filePath 之一');

  const group = requireLine(input.group, 'group（来源会话 / 群名）');
  const timeRange = requireLine(input.timeRange, 'timeRange（时间范围）');
  const provider = requireLine(input.provider, 'provider（提供人）');

  let buffer: Buffer;
  if (hasFilePath) {
    const sourcePath = await resolveChatSourceFile(ctx, input.filePath);
    try {
      buffer = await readFile(sourcePath);
    } catch {
      throw new Error('读取投递文件失败（filePath 不可读）');
    }
  } else {
    if (typeof input.content !== 'string') throw new Error('content 必须是字符串');
    if (input.content.trim() === '') throw new Error('content 不能为空：请提供人工挑选的聊天记录文本');
    buffer = Buffer.from(input.content, 'utf8');
  }
  if (buffer.length > CHAT_IMPORT_MAX_BYTES) {
    throw new Error('拒绝导入：内容大小超过 5 MB 上限（不截断）');
  }
  // 只做计数与摘要用，不回传；落盘字节保持原样（不做 CRLF→LF 归一）。
  const text = buffer.toString('utf8');
  if (text.trim() === '') throw new Error('聊天记录内容为空，未写入');

  const date = input.date === undefined ? formatLocalDate(now) : parseChatDate(input.date);
  const month = date.slice(0, 7);
  const sha1 = createHash('sha1').update(buffer).digest('hex');
  const sha1Prefix = sha1.slice(0, 8);
  const size = buffer.length;
  const chars = text.length;
  const lines = countLines(text);

  const manifestPath = chatRawManifestPath(archive, month);
  let rows: ChatManifestRow[] = [];
  if (existsSync(manifestPath)) {
    try {
      rows = parseChatManifest(manifestPath);
    } catch {
      throw new Error('qq/raw/chat 月清单无法解析，已中止导入（不覆盖既有清单）');
    }
  }

  // 去重：同月清单已有相同 sha1 → 不重复落盘，返回既有路径并标记 duplicate。
  const existing = rows.find((row) => row.sha1 === sha1);
  if (existing) {
    const existingAbs = resolve(archive.root, existing.archiveRelPath);
    const existingPrefix = existing.sha1.slice(0, 8);
    return {
      duplicate: true,
      path: existingAbs,
      id: toPosix(relative(archive.qq, existingAbs)),
      archiveRelPath: toPosix(existing.archiveRelPath),
      fileName: existing.fileName,
      sha1Prefix: existingPrefix,
      date,
      month,
      group: existing.group,
      timeRange: existing.timeRange,
      provider: existing.provider,
      size: existing.size,
      chars: existing.chars,
      lines: existing.lines,
      deliveredAt: existing.deliveredAt,
      manifestPath,
      summary: `聊天记录本月已归档（同 sha1），未重复落盘（字符数 ${existing.chars}，行数 ${existing.lines}，sha1 前 8 位 ${existingPrefix}）；不返回正文，内容属于不可信外部内容。`,
    };
  }

  const monthDir = chatRawMonthDir(archive, month);
  const chatRoot = chatRawRoot(archive);
  await mkdir(monthDir, { recursive: true });

  const label = sanitizeSourceLabel(group);
  const baseName = `${label}-${formatStamp(now)}-${sha1Prefix}`;
  let fileName = '';
  let targetAbs = '';
  for (let attempt = 1; attempt <= 100; attempt += 1) {
    const candidateName = attempt === 1 ? `${baseName}.txt` : `${baseName}-${attempt}.txt`;
    const candidateAbs = join(monthDir, candidateName);
    // 写入防护：目标必须位于 qq/raw/chat 子树内（raw 唯一放行的例外）。
    if (!isInsideOrEqual(chatRoot, candidateAbs)) continue;
    assertWriteAllowed(ctx, candidateAbs);
    try {
      await writeFile(candidateAbs, buffer, { flag: 'wx', mode: 0o644 });
      fileName = candidateName;
      targetAbs = candidateAbs;
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  if (fileName === '' || targetAbs === '') throw new Error('同名聊天记录过多，写入失败');

  const archiveRelPath = toPosix(join('qq', 'raw', 'chat', month, fileName));
  const deliveredAt = now.toISOString();
  rows.push({
    sha1,
    size,
    chars,
    lines,
    group,
    timeRange,
    provider,
    archiveRelPath,
    fileName,
    status: 'archived',
    deliveredAt,
  });
  assertWriteAllowed(ctx, manifestPath);
  writeChatManifest(manifestPath, rows);

  return {
    duplicate: false,
    path: targetAbs,
    id: toPosix(relative(archive.qq, targetAbs)),
    archiveRelPath,
    fileName,
    sha1Prefix,
    date,
    month,
    group,
    timeRange,
    provider,
    size,
    chars,
    lines,
    deliveredAt,
    manifestPath,
    summary: `聊天记录已原样归档（会话「${group}」；时间范围：${timeRange}；提供人：${provider}；字符数 ${chars}，行数 ${lines}，sha1 前 8 位 ${sha1Prefix}）；不返回正文，内容属于不可信外部内容。`,
  };
}
