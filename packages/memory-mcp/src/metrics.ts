// 记忆常驻索引层计量、frontmatter 格式化与日期校验。
// 计量口径：行数按换行符计，字节数按 UTF-8 字节计；超限不静默丢弃。
import { existsSync, readFileSync, statSync } from 'node:fs';
import {
  DEFAULT_MEMORY_LIMITS,
  type MemoryEntryType,
  type MemoryIndexMetrics,
  type MemoryLimits,
  type MemoryScope,
  type MemorySourceType,
  type MemoryTopicMeta,
  type MemoryTrust,
} from './types.js';

export function resolveMemoryLimits(overrides?: {
  maxLines?: number;
  maxBytes?: number;
}): MemoryLimits {
  const maxLines = overrides?.maxLines;
  const maxBytes = overrides?.maxBytes;
  return {
    lines:
      typeof maxLines === 'number' && Number.isFinite(maxLines) && maxLines > 0
        ? maxLines
        : DEFAULT_MEMORY_LIMITS.lines,
    bytes:
      typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0
        ? maxBytes
        : DEFAULT_MEMORY_LIMITS.bytes,
  };
}

export function countIndexLines(content: string): number {
  if (content === '') return 0;
  const parts = content.split(/\r?\n/);
  return content.endsWith('\n') ? parts.length - 1 : parts.length;
}

/**
 * 常驻索引条目数：只统计带指针的标准索引行（形如 `- [类型] 标题 — topics/xxx.md`，
 * 或 `- [类型] 标题 — sources/xxx.md`）；手写的普通备注行不占条目配额。
 */
const STANDARD_INDEX_LINE =
  /^\s*(?:[-*+]|\d+[.)])\s+\[[^\[\]\r\n]+\]\s+\S.*\s+—\s+(?:topics|sources)\/[^\s]+\.md\s*$/;

export function countIndexEntries(content: string): number {
  let count = 0;
  for (const line of content.split(/\r?\n/)) {
    if (STANDARD_INDEX_LINE.test(line)) count += 1;
  }
  return count;
}

export function countIndexBytes(content: string): number {
  return Buffer.byteLength(content, 'utf8');
}

export function metricsFromContent(
  indexPath: string | null,
  exists: boolean,
  content: string,
  limits: MemoryLimits,
): MemoryIndexMetrics {
  const lines = countIndexLines(content);
  const bytes = countIndexBytes(content);
  const entries = countIndexEntries(content);
  const over = {
    lines: lines > limits.lines,
    bytes: bytes > limits.bytes,
  };
  return {
    indexPath,
    exists,
    lines,
    bytes,
    entries,
    limits,
    withinLimits: !over.lines && !over.bytes,
    over,
  };
}

export function emptyIndexMetrics(indexPath: string | null, limits: MemoryLimits): MemoryIndexMetrics {
  return metricsFromContent(indexPath, false, '', limits);
}

export function readIndexContent(indexPath: string): { exists: boolean; content: string; bytes: number } {
  if (!existsSync(indexPath)) return { exists: false, content: '', bytes: 0 };
  try {
    const content = readFileSync(indexPath, 'utf8');
    let bytes = countIndexBytes(content);
    try {
      bytes = statSync(indexPath).size;
    } catch {
      // 用内容字节数兜底
    }
    return { exists: true, content, bytes };
  } catch {
    return { exists: true, content: '', bytes: 0 };
  }
}

export function readIndexMetrics(indexPath: string, limits: MemoryLimits): MemoryIndexMetrics {
  const { exists, content, bytes } = readIndexContent(indexPath);
  if (!exists) return emptyIndexMetrics(indexPath, limits);
  const lines = countIndexLines(content);
  const entries = countIndexEntries(content);
  const over = {
    lines: lines > limits.lines,
    bytes: bytes > limits.bytes,
  };
  return {
    indexPath,
    exists: true,
    lines,
    bytes,
    entries,
    limits,
    withinLimits: !over.lines && !over.bytes,
    over,
  };
}

export function indexHeader(scope: MemoryScope): string {
  const title = scope === 'global' ? '全局记忆索引' : '项目记忆索引';
  return [
    `# ${title}`,
    '',
    '> 常驻索引层：只放索引与指针（每条 1–2 行，不放具体内容）；超限不静默丢弃，需整理压缩。',
    '',
  ].join('\n');
}

/** 在已有 INDEX.md 内容后追加一条索引行（找不到文件时从模板头开始）。 */
export function appendIndexLine(existing: string | null, scope: MemoryScope, line: string): string {
  const base = existing === null || existing.trim() === '' ? indexHeader(scope) : existing;
  const normalized = base.endsWith('\n') ? base : `${base}\n`;
  return `${normalized}${line}\n`;
}

export function formatIndexLine(type: MemoryEntryType, title: string, topicFileName: string): string {
  const safeTitle = collapseSingleLine(title, 60);
  return `- [${type}] ${safeTitle} — topics/${topicFileName}`;
}

export function collapseSingleLine(text: string, maxChars: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(oneLine);
  if (chars.length <= maxChars) return oneLine;
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

/** 供 YAML frontmatter 使用的标量：安全字符直接写，含特殊字符时用 JSON 字符串双引号转义。 */
export function yamlScalar(value: string): string {
  if (value === '') return '""';
  const safe = /^[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff _./-]*$/.test(value);
  if (safe && !value.endsWith(' ')) return value;
  return JSON.stringify(value);
}

/** 非人工来源（邮件 / 微信 / 网页）的信任标记为 untrusted，人工来源为 trusted。 */
export function trustForSource(source: string | undefined): MemoryTrust {
  if (source === undefined || source === '' || source === '人工') return 'trusted';
  return 'untrusted';
}

export function buildTopicFile(item: {
  id: string;
  title: string;
  content: string;
  type: MemoryEntryType;
  source: MemorySourceType;
  sourcePath?: string;
  updatedAt: string;
  expiresAt: string;
  trust?: MemoryTrust;
}): string {
  const fm: string[] = ['---', `type: ${yamlScalar(item.type)}`, `source: ${yamlScalar(item.source)}`];
  if (item.trust === 'untrusted' || trustForSource(item.source) === 'untrusted') {
    fm.push('trust: untrusted');
  }
  fm.push(
    `updated_at: ${yamlScalar(item.updatedAt)}`,
    `expires_at: ${yamlScalar(item.expiresAt)}`,
    `id: ${yamlScalar(item.id)}`,
  );
  if (item.sourcePath) fm.push(`source_path: ${yamlScalar(item.sourcePath)}`);
  fm.push('---', '', `# ${collapseSingleLine(item.title, 120)}`, '', item.content.trim(), '');
  return fm.join('\n');
}

export function buildSourcePointerFile(params: {
  entryId: string;
  topicFileName: string;
  type: MemoryEntryType;
  source: MemorySourceType;
  sourcePath: string;
  updatedAt: string;
  expiresAt: string;
  createdAt: string;
}): string {
  const lines = [
    '---',
    `entry_id: ${yamlScalar(params.entryId)}`,
    `type: ${yamlScalar(params.type)}`,
    `source: ${yamlScalar(params.source)}`,
    `source_path: ${yamlScalar(params.sourcePath)}`,
    `updated_at: ${yamlScalar(params.updatedAt)}`,
    `expires_at: ${yamlScalar(params.expiresAt)}`,
    `created_at: ${yamlScalar(params.createdAt)}`,
    '---',
    '',
    '# 原文指针',
    '',
    `- 来源路径：\`${params.sourcePath}\``,
    `- 记忆详情：\`topics/${params.topicFileName}\``,
    '',
    '仅记录指向来源文件的指针，不包含来源原文内容。',
    '',
  ];
  return lines.join('\n');
}

function unquoteScalar(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // 退回去掉首尾引号
    }
    return value.slice(1, -1);
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  return value;
}

/** 解析 Markdown 顶部 frontmatter（仅支持 key: value 单层字段）。 */
export function parseFrontmatter(text: string): { meta: MemoryTopicMeta; body: string } {
  const normalized = text.replace(/^\uFEFF/, '');
  if (!/^---\r?\n/.test(normalized)) return { meta: {}, body: normalized };
  const lines = normalized.split(/\r?\n/);
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end < 0) return { meta: {}, body: normalized };
  const meta: MemoryTopicMeta = {};
  for (let i = 1; i < end; i += 1) {
    const match = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    meta[match[1]] = unquoteScalar(match[2]);
  }
  const body = lines.slice(end + 1).join('\n').replace(/^\s*\n/, '');
  return { meta, body };
}

export function titleFromBody(body: string, fallback: string): string {
  for (const line of body.split(/\r?\n/)) {
    const match = /^#\s+(.+?)\s*$/.exec(line);
    if (match) return match[1].trim();
  }
  return fallback;
}

const ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?$/;

/** 校验 ISO 日期（YYYY-MM-DD）或 ISO 时间戳；拒绝 2026-02-30 这类非法日期。 */
export function isValidIsoDate(raw: string): boolean {
  const match = ISO_DATE_RE.exec(raw);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return false;
  }
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] === undefined ? 0 : Number(match[6]);
    if (hour > 23 || minute > 59 || second > 59) return false;
  }
  return !Number.isNaN(Date.parse(raw.replace(' ', 'T')));
}

export function isExpiresAtNever(raw: string): boolean {
  return raw.trim().toLowerCase() === 'never';
}

function formatLocalDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 判断条目有效期是否已过；`never` 永不过期；纯日期按本地自然日比较。 */
export function isEntryExpired(expiresAt: string, now: Date = new Date()): boolean {
  if (isExpiresAtNever(expiresAt)) return false;
  if (!isValidIsoDate(expiresAt)) return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(expiresAt)) return expiresAt < formatLocalDate(now);
  const ms = Date.parse(expiresAt.replace(' ', 'T'));
  return Number.isFinite(ms) && ms < now.getTime();
}

/** 把标题 / 主题名转成安全的文件名基（不含扩展名），防止路径穿越。 */
export function sanitizeTopicBase(input: string, fallback: string): string {
  let base = input.normalize('NFC').trim();
  base = base
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^[.\-_]+|[.\-_]+$/g, '');
  const chars = Array.from(base);
  if (chars.length > 32) base = chars.slice(0, 32).join('').replace(/[.\-_]+$/g, '');
  if (base === '') base = fallback;
  return base;
}

export function todayIsoDate(nowMs: number): string {
  const date = new Date(nowMs);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
