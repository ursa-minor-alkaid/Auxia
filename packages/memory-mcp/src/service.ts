// 记忆 MCP 核心逻辑：index / read / search / write / compact。
// - 写入：整批预检后落盘，超限整批拒绝且不静默丢弃；delete 与 compact 把被删文件移入 .trash。
// - 并发：写入与压缩期间以 <globalDir>/.lock 独占锁（wx 创建，约 2 秒重试，超时拒绝）。
// - 无人值守：delete 模式与 memory_compact 由 guard 本地拒绝（add / update 允许）。
// - 信任标记：source 非「人工」的条目写入 trust: untrusted；read / search 返回 trust 字段。
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { UnattendedDeniedError } from '../../shared/guard.js';
import { expandHome } from './config.js';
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
  todayIsoDate,
  trustForSource,
} from './metrics.js';
import {
  MEMORY_CONTENT_MAX_CHARS,
  MEMORY_ENTRY_MODES,
  MEMORY_ENTRY_TYPES,
  MEMORY_SOURCE_TYPES,
  MEMORY_TITLE_MAX_CHARS,
  MEMORY_WRITE_MAX_ITEMS,
  type MemoryEntryMode,
  type MemoryEntryType,
  type MemoryIndexMetrics,
  type MemoryIndexOver,
  type MemoryLimits,
  type MemoryScope,
  type MemorySourceType,
  type MemoryToolCtx,
  type MemoryTopicMeta,
  type MemoryTrust,
  type NormalizedAddMemoryItem,
  type NormalizedDeleteMemoryItem,
  type ProjectIdentity,
} from './types.js';
import {
  projectRootSlug,
  ProjectResolutionError,
  resolveProjectIdentity,
} from './project.js';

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
  currentProject: ProjectIdentity | null;
  projectReason: string | null;
}

function isInsideDir(target: string, dir: string): boolean {
  const resolvedTarget = resolve(target);
  const resolvedDir = resolve(dir);
  const prefix = resolvedDir.endsWith(sep) ? resolvedDir : `${resolvedDir}${sep}`;
  return resolvedTarget === resolvedDir || resolvedTarget.startsWith(prefix);
}

/** 项目记忆层不可用时的统一文案：说明如何提供当前项目。 */
export function projectUnavailableMessage(reason: string | null): string {
  const detail = reason ? `（${reason}）` : '';
  return `当前项目无法确定，项目记忆层不可用${detail}：请设置环境变量 MEMORY_PROJECT_ROOT、由宿主通过 MCP roots 提供项目根，或显式传入 project 参数（当前项目根路径）。`;
}

export async function resolveMemoryLayers(
  ctx: MemoryToolCtx,
  rawProject?: unknown,
): Promise<MemoryLayers> {
  const globalLayer = layerFromBase('global', ctx.config.globalDir);
  let project: ProjectIdentity | null = null;
  let projectReason: string | null = null;
  try {
    const resolution = await resolveProjectIdentity(ctx, rawProject);
    project = resolution.project;
    projectReason = resolution.reason;
  } catch (err) {
    if (err instanceof ProjectResolutionError) throw new MemoryError(err.message, err.code);
    throw err;
  }
  let projectLayer: MemoryLayer | null = null;
  if (project) {
    const base = join(project.root, ctx.config.projectSubdir);
    if (!isInsideDir(base, project.root)) {
      throw new MemoryError('项目记忆层路径越出当前项目根，已拒绝');
    }
    projectLayer = layerFromBase('project', base);
  }
  return { global: globalLayer, project: projectLayer, currentProject: project, projectReason };
}

/** 项目层首次写入时补 `.gitignore`（内容一行 `*`，仅当文件不存在时创建，不覆盖已有文件）。 */
function ensureProjectLayerInit(base: string): void {
  const gitignorePath = join(base, '.gitignore');
  if (existsSync(gitignorePath)) return;
  try {
    writeFileSync(gitignorePath, '*\n', { encoding: 'utf8', flag: 'wx' });
  } catch {
    // 并发创建或写入失败不阻断主流程
  }
}

// ---------------------------------------------------------------------------
// 审计、独占锁、回收站
// ---------------------------------------------------------------------------

function auditSafely(ctx: MemoryToolCtx, entry: Parameters<MemoryToolCtx['audit']['record']>[0]): void {
  try {
    ctx.audit.record(entry);
  } catch (err) {
    process.stderr.write(
      `[memory-mcp] 审计写入失败：${ctx.guard.redact(err instanceof Error ? err.message : err)}\n`,
    );
  }
}

function isUnattendedError(err: unknown): boolean {
  return (
    err instanceof UnattendedDeniedError ||
    (err instanceof Error && err.name === 'UnattendedDeniedError')
  );
}

/** 项目身份解析 / 校验失败：直接报错且不落任何文件（含审计），保持零落盘。 */
const ZERO_WRITE_ERROR_CODES = new Set(['project_unavailable', 'project_invalid', 'project_mismatch']);

function auditFailure(ctx: MemoryToolCtx, action: string, target: string, err: unknown): void {
  const message = ctx.guard.redact(err instanceof Error ? err.message : String(err));
  const code = err instanceof MemoryError ? err.code : '';
  if (ZERO_WRITE_ERROR_CODES.has(code)) return;
  const result =
    code === 'limit_exceeded'
      ? 'limit_exceeded'
      : code === '' || code === 'write_failed' || code === 'lock_error'
        ? 'error'
        : 'rejected';
  auditSafely(ctx, { action, target, result, detail: message });
}

export const MEMORY_LOCK_FILE = '.lock';
export const MEMORY_TRASH_DIR = '.trash';
const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 2000;
const STALE_LOCK_MS = 10 * 60 * 1000;

export function lockPathOf(globalDir: string): string {
  return join(globalDir, MEMORY_LOCK_FILE);
}

/** 清理超过 10 分钟的陈旧锁文件（启动时与获取锁前调用）。 */
export function cleanupStaleLock(globalDir: string, nowMs: number = Date.now()): boolean {
  const lockPath = lockPathOf(globalDir);
  try {
    const info = statSync(lockPath);
    if (nowMs - info.mtimeMs > STALE_LOCK_MS) {
      unlinkSync(lockPath);
      return true;
    }
  } catch {
    // 锁不存在或不可读
  }
  return false;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 以 `<globalDir>/.lock` 独占锁执行写入 / 压缩；获取超时抛 MemoryError（lock_timeout）。 */
export function withMemoryLock<T>(globalDir: string, fn: () => T): T {
  mkdirSync(globalDir, { recursive: true });
  cleanupStaleLock(globalDir);
  const lockPath = lockPathOf(globalDir);
  const startedAt = Date.now();
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw new MemoryError(`获取记忆锁失败：${code ?? '未知错误'}`, 'lock_error');
      }
      if (Date.now() - startedAt >= LOCK_TIMEOUT_MS) {
        throw new MemoryError('记忆库正被其他操作占用（.lock 获取超时），请稍后重试', 'lock_timeout');
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }
  if (fd === null) {
    throw new MemoryError('获取记忆锁失败', 'lock_error');
  }
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), 'utf8');
  } catch {
    // 锁文件内容非关键
  }
  try {
    return fn();
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

function formatTrashStamp(nowMs: number): string {
  const date = new Date(nowMs);
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-` +
    `${pad(date.getMilliseconds(), 3)}`
  );
}

/**
 * 把被删文件移到 `<globalDir>/.trash/<时间戳>-<项目根 slug>-<文件名>`；返回回收站路径（文件不存在时返回 null）。
 * 没有当前项目时不加项目根前缀。
 */
function moveToTrash(
  globalDir: string,
  filePath: string,
  nowMs: number,
  usedTargets: Set<string>,
  projectSlug?: string,
): string | null {
  if (!existsSync(filePath)) return null;
  const trashDir = join(globalDir, MEMORY_TRASH_DIR);
  mkdirSync(trashDir, { recursive: true });
  const fileName = basename(filePath);
  const stamp = formatTrashStamp(nowMs);
  const slugPart = projectSlug ? `${projectSlug}-` : '';
  let target = join(trashDir, `${stamp}-${slugPart}${fileName}`);
  let counter = 2;
  while (usedTargets.has(target) || existsSync(target)) {
    target = join(trashDir, `${stamp}-${counter}-${slugPart}${fileName}`);
    counter += 1;
  }
  usedTargets.add(target);
  try {
    renameSync(filePath, target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EXDEV') {
      copyFileSync(filePath, target);
      unlinkSync(filePath);
    } else {
      throw err;
    }
  }
  return target;
}

// ---------------------------------------------------------------------------
// 校验与归一化（四字段缺一拒绝）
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
    throw new MemoryError(`条目[${index}] 的 source_path 包含换行或控制字符，已拒绝`);
  }
  if (path.length > 500) {
    throw new MemoryError(`条目[${index}] 的 source_path 过长（超过 500 字符）`);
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
        `条目[${index}] 的 source 非法；只允许 ${MEMORY_SOURCE_TYPES.join(' / ')}（外部来源须附 source_path）`,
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
    embeddedPath =
      firstString(raw, ['path', 'file', 'source_path', 'sourcePath']) ?? '';
  } else {
    throw new MemoryError(`条目[${index}] 的 source 必须是字符串或对象`);
  }

  const sourcePath = validateSourcePath(explicitPath ?? embeddedPath, index);

  if (source !== '人工' && !sourcePath) {
    throw new MemoryError(
      `条目[${index}] 的 source 为外部来源（${source}）时必须给出 source_path（来源文件路径）`,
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
    throw new MemoryError(
      `条目[${index}] 缺少必填字段 ${field}（ISO 日期${field === 'expires_at' ? '或 never' : ''}）`,
    );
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
  projectReason: string | null,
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
      `条目[${index}] 指定了 project 作用域，但${projectUnavailableMessage(projectReason)}`,
      'project_unavailable',
    );
  }
  return scope;
}

function normalizeMemoryItem(
  ctx: MemoryToolCtx,
  raw: UnknownRecord,
  index: number,
  mode: 'add' | 'update',
  projectAvailable: boolean,
  projectReason: string | null,
): NormalizedAddMemoryItem {
  const contentRaw = firstString(raw, ['content', 'text', 'body', 'summary', 'value']);
  if (contentRaw === undefined || contentRaw.trim() === '') {
    throw new MemoryError(`条目[${index}] 缺少必填字段 content（提炼后的记忆内容，不能为空）`);
  }
  const content = contentRaw.trim();
  const contentChars = Array.from(content).length;
  if (contentChars > MEMORY_CONTENT_MAX_CHARS) {
    throw new MemoryError(
      `条目[${index}] 的 content 超过单条长度上限（${contentChars} > ${MEMORY_CONTENT_MAX_CHARS} 字符）；请只写提炼后的内容，不要整段粘贴原文`,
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
    firstString(raw, ['source_path', 'sourcePath']),
    index,
  );
  const { source, sourcePath } = parseSourceField(raw.source, explicitPath, index);

  const updatedAt = validateIsoField(raw.updated_at ?? raw.updatedAt, 'updated_at', index);
  const expiresAt = validateIsoField(raw.expires_at ?? raw.expiresAt, 'expires_at', index);

  const scope = normalizeScope(raw.scope ?? raw.layer, projectAvailable, projectReason, index);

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
      `条目[${index}] 需要 topic 或 id 指明目标主题（已有主题文件的 stem 或其元数据 id）`,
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

function parseWriteItems(rawItems: unknown): UnknownRecord[] {
  let items = rawItems;
  if (typeof items === 'string') {
    try {
      items = JSON.parse(items);
    } catch {
      throw new MemoryError('items 不是合法 JSON 数组');
    }
  }
  if (isRecord(items)) items = [items];
  if (!Array.isArray(items) || items.length === 0) {
    throw new MemoryError('items 必须是非空数组（1–20 条），每项含 mode / content / type / source / updated_at / expires_at');
  }
  if (items.length > MEMORY_WRITE_MAX_ITEMS) {
    throw new MemoryError(`单次 memory_write 最多 ${MEMORY_WRITE_MAX_ITEMS} 条，当前 ${items.length} 条`);
  }
  return items.map((item, index) => {
    if (!isRecord(item)) throw new MemoryError(`条目[${index}] 必须是对象`);
    return item;
  });
}

function newId(prefix: string, taken: (id: string) => boolean): string {
  for (let i = 0; i < 10; i += 1) {
    const id = `${prefix}_${randomBytes(6).toString('hex')}`;
    if (!taken(id)) return id;
  }
  return `${prefix}_${randomBytes(10).toString('hex')}`;
}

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

function desiredTopicBase(item: NormalizedAddMemoryItem): string {
  const fallback = typeSlug(item.type);
  if (item.requestedTopic) return sanitizeTopicBase(item.requestedTopic, fallback);
  return sanitizeTopicBase(item.title, fallback);
}

// ---------------------------------------------------------------------------
// 解析文件、索引行操作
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

function trustOfMeta(meta: MemoryTopicMeta): MemoryTrust {
  if (meta.trust === 'untrusted') return 'untrusted';
  if (meta.trust === 'trusted') return 'trusted';
  return trustForSource(meta.source);
}

function metadataView(meta: MemoryTopicMeta, kind: 'topic' | 'source', title: string): Record<string, unknown> {
  const out: Record<string, unknown> = { title, trust: trustOfMeta(meta) };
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

// ---------------------------------------------------------------------------
// 限额评估（按层与全局 + 项目合计同一口径）
// ---------------------------------------------------------------------------

interface MemoryLimitEvaluation {
  global: MemoryIndexMetrics;
  project: MemoryIndexMetrics | null;
  combined: MemoryIndexMetrics;
}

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
    };
    return {
      indexPath: snap.layer.indexPath,
      exists: snap.exists,
      lines,
      bytes: snap.bytes,
      entries,
      limits,
      withinLimits: !over.lines && !over.bytes,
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
  };
  const combined: MemoryIndexMetrics = {
    indexPath: null,
    exists: globalMetrics.exists || Boolean(projectMetrics?.exists),
    lines: totalLines,
    bytes: totalBytes,
    entries: totalEntries,
    limits,
    withinLimits: !over.lines && !over.bytes,
    over,
  };
  return { global: globalMetrics, project: projectMetrics, combined };
}

function formatLimitMessage(label: string, metrics: MemoryIndexMetrics): string {
  return (
    `记忆常驻索引超过上限（${label}：行 ${metrics.lines}/${metrics.limits.lines}，` +
    `字节 ${metrics.bytes}/${metrics.limits.bytes}），已拒绝本次写入；` +
    '请先用 memory_compact 整理后重试，不会静默丢弃任何条目。'
  );
}

function combinedLimitReason(metrics: MemoryIndexMetrics): string {
  return `全局与项目常驻索引合计超过上限（行 ${metrics.lines}/${metrics.limits.lines}，字节 ${metrics.bytes}/${metrics.limits.bytes}）`;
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

function parseScopeArg(raw: unknown): MemoryScope | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') throw new MemoryError('scope 必须是 global 或 project');
  const key = raw.trim().toLowerCase();
  if (key === 'global' || key === '全局') return 'global';
  if (key === 'project' || key === '项目') return 'project';
  throw new MemoryError(`scope 非法："${collapseSingleLine(raw, 20)}"；只允许 global 或 project`);
}

function scopedLayers(
  layers: { global: MemoryLayer; project: MemoryLayer | null; projectReason: string | null },
  scope: MemoryScope | undefined,
): MemoryLayer[] {
  if (scope === 'global') return [layers.global];
  if (scope === 'project') {
    if (!layers.project) {
      throw new MemoryError(projectUnavailableMessage(layers.projectReason), 'project_unavailable');
    }
    return [layers.project];
  }
  return layers.project ? [layers.global, layers.project] : [layers.global];
}

// ---------------------------------------------------------------------------
// memory_write
// ---------------------------------------------------------------------------

interface SimTopic {
  stem: string;
  fileName: string;
  path: string;
  id?: string;
  title: string;
}

interface LayerWork {
  layer: MemoryLayer;
  indexContent: string | null;
  topicsByStem: Map<string, SimTopic>;
  topicsById: Map<string, SimTopic>;
  sourceStems: Set<string>;
  usedIds: Set<string>;
}

function createLayerWork(layer: MemoryLayer): LayerWork {
  let indexContent: string | null = null;
  if (existsSync(layer.indexPath)) {
    try {
      indexContent = readFileSync(layer.indexPath, 'utf8');
    } catch {
      indexContent = '';
    }
  }
  const topicsByStem = new Map<string, SimTopic>();
  const topicsById = new Map<string, SimTopic>();
  const usedIds = new Set<string>();
  for (const file of readParsedFiles(layer, 'topic')) {
    const sim: SimTopic = {
      stem: file.stem,
      fileName: file.fileName,
      path: file.path,
      title: file.title,
      ...(file.meta.id ? { id: file.meta.id } : {}),
    };
    topicsByStem.set(file.stem.toLowerCase(), sim);
    if (file.meta.id) {
      topicsById.set(file.meta.id.toLowerCase(), sim);
      usedIds.add(file.meta.id);
    }
  }
  const sourceStems = new Set<string>();
  for (const name of listMarkdownFiles(layer.sourcesDir)) {
    sourceStems.add(name.replace(/\.md$/i, '').toLowerCase());
  }
  return { layer, indexContent, topicsByStem, topicsById, sourceStems, usedIds };
}

interface PreparedAddOp {
  kind: 'add';
  item: NormalizedAddMemoryItem;
  layer: MemoryLayer;
  id: string;
  topicStem: string;
  topicFileName: string;
  topicPath: string;
  indexLine: string;
  writeSourcePointer?: string;
}

interface PreparedUpdateOp {
  kind: 'update';
  item: NormalizedAddMemoryItem;
  layer: MemoryLayer;
  id: string;
  topicStem: string;
  topicFileName: string;
  topicPath: string;
  indexLine: string;
  writeSourcePointer?: string;
  trashSourcePointer?: string;
}

interface PreparedDeleteOp {
  kind: 'delete';
  item: NormalizedDeleteMemoryItem;
  layer: MemoryLayer;
  id: string;
  topicStem: string;
  topicFileName: string;
  topicPath: string;
  trashSourcePointer?: string;
}

type PreparedWriteOp = PreparedAddOp | PreparedUpdateOp | PreparedDeleteOp;

function resolveExistingTopic(
  work: LayerWork,
  identifier: string,
  index: number,
  mode: 'update' | 'delete',
): SimTopic {
  const lower = identifier.toLowerCase();
  const target = work.topicsByStem.get(lower) ?? work.topicsById.get(lower);
  if (target) return target;
  const stems = [...work.topicsByStem.values()]
    .map((topic) => topic.stem)
    .slice(0, 10)
    .join('、');
  throw new MemoryError(
    `条目[${index}] 的 ${mode} 目标不存在：topic=${identifier}（scope=${work.layer.scope}${stems ? `；可用主题：${stems}` : ''}）`,
    'not_found',
  );
}

function executeWrite(
  ctx: MemoryToolCtx,
  rawItems: UnknownRecord[],
  layers: MemoryLayers,
): Record<string, unknown> {
  const limits = resolveMemoryLimits(ctx.config.memory);
  const projectAvailable = layers.project !== null;
  const projectReason = layers.projectReason;
  const trashSlug = layers.currentProject ? projectRootSlug(layers.currentProject.root) : undefined;
  const works = new Map<string, LayerWork>();
  const getWork = (layer: MemoryLayer): LayerWork => {
    const key = resolve(layer.base);
    let work = works.get(key);
    if (!work) {
      work = createLayerWork(layer);
      works.set(key, work);
    }
    return work;
  };

  const ops: PreparedWriteOp[] = [];
  for (let index = 0; index < rawItems.length; index += 1) {
    const raw = rawItems[index] as UnknownRecord;
    const mode = normalizeModeArg(raw.mode, index);

    if (mode === 'delete') {
      const scope = normalizeScope(raw.scope ?? raw.layer, projectAvailable, projectReason, index);
      const layer = scope === 'global' ? layers.global : (layers.project as MemoryLayer);
      const work = getWork(layer);
      const identifier = targetIdentifierOf(raw, index);
      const target = resolveExistingTopic(work, identifier, index, 'delete');
      const stemLower = target.stem.toLowerCase();
      const sourcePointerPath = join(layer.sourcesDir, `${target.stem}.md`);
      const trashSourcePointer = work.sourceStems.has(stemLower) ? sourcePointerPath : undefined;
      work.topicsByStem.delete(stemLower);
      if (target.id) {
        work.topicsById.delete(target.id.toLowerCase());
        work.usedIds.delete(target.id);
      }
      work.sourceStems.delete(stemLower);
      work.indexContent = removeIndexPointers(work.indexContent, [
        { dir: 'topics', fileName: target.fileName },
        { dir: 'sources', fileName: target.fileName },
      ]);
      const item: NormalizedDeleteMemoryItem = {
        mode: 'delete',
        scope,
        requestedTopic: target.stem,
        title: target.title,
      };
      ops.push({
        kind: 'delete',
        item,
        layer,
        id: target.id ?? target.stem,
        topicStem: target.stem,
        topicFileName: target.fileName,
        topicPath: target.path,
        ...(trashSourcePointer ? { trashSourcePointer } : {}),
      });
      continue;
    }

    const item = normalizeMemoryItem(ctx, raw, index, mode, projectAvailable, projectReason);
    const layer = item.scope === 'global' ? layers.global : (layers.project as MemoryLayer);
    const work = getWork(layer);

    if (mode === 'update') {
      const identifier = targetIdentifierOf(raw, index);
      const target = resolveExistingTopic(work, identifier, index, 'update');
      const stemLower = target.stem.toLowerCase();
      const id = target.id ?? newId('mem', (candidate) => work.usedIds.has(candidate));
      if (!target.id) {
        target.id = id;
        work.usedIds.add(id);
        work.topicsById.set(id.toLowerCase(), target);
      }
      target.title = item.title;
      item.requestedTopic = target.stem;
      const indexLine = formatIndexLine(item.type, item.title, target.fileName);
      work.indexContent = replaceIndexPointer(
        work.indexContent,
        layer.scope,
        'topics',
        target.fileName,
        indexLine,
      );
      const writeSourcePointer = item.sourcePath
        ? join(layer.sourcesDir, `${target.stem}.md`)
        : undefined;
      let trashSourcePointer: string | undefined;
      if (item.sourcePath) {
        work.sourceStems.add(stemLower);
      } else if (work.sourceStems.has(stemLower)) {
        trashSourcePointer = join(layer.sourcesDir, `${target.stem}.md`);
        work.sourceStems.delete(stemLower);
      }
      ops.push({
        kind: 'update',
        item,
        layer,
        id,
        topicStem: target.stem,
        topicFileName: target.fileName,
        topicPath: target.path,
        indexLine,
        ...(writeSourcePointer ? { writeSourcePointer } : {}),
        ...(trashSourcePointer ? { trashSourcePointer } : {}),
      });
      continue;
    }

    // add：同名 topic 已存在时拒绝整批并提示改用 update（不自动覆盖、不自动加后缀）。
    const base = desiredTopicBase(item);
    const baseLower = base.toLowerCase();
    let conflictStem: string | undefined;
    const existingByStem = work.topicsByStem.get(baseLower);
    if (existingByStem) conflictStem = existingByStem.stem;
    if (!conflictStem && work.sourceStems.has(baseLower)) conflictStem = base;
    if (item.requestedTopic) {
      const byId = work.topicsById.get(item.requestedTopic.toLowerCase());
      if (byId) conflictStem = byId.stem;
    }
    if (conflictStem) {
      throw new MemoryError(
        `条目[${index}] 的目标主题已存在：${conflictStem}；add 不覆盖已有主题，请改用 mode=update 并传 topic=${conflictStem}`,
        'conflict',
      );
    }
    const id = newId('mem', (candidate) => work.usedIds.has(candidate));
    work.usedIds.add(id);
    const topicStem = base;
    const topicFileName = `${topicStem}.md`;
    const topicPath = join(layer.topicsDir, topicFileName);
    const indexLine = formatIndexLine(item.type, item.title, topicFileName);
    work.indexContent = appendIndexLine(work.indexContent, layer.scope, indexLine);
    const sim: SimTopic = { stem: topicStem, fileName: topicFileName, path: topicPath, id, title: item.title };
    work.topicsByStem.set(baseLower, sim);
    work.topicsById.set(id.toLowerCase(), sim);
    const writeSourcePointer = item.sourcePath
      ? join(layer.sourcesDir, `${topicStem}.md`)
      : undefined;
    if (item.sourcePath) work.sourceStems.add(baseLower);
    ops.push({
      kind: 'add',
      item,
      layer,
      id,
      topicStem,
      topicFileName,
      topicPath,
      indexLine,
      ...(writeSourcePointer ? { writeSourcePointer } : {}),
    });
  }

  // 整批预检：按层与全局 + 项目合计判断上限，任何超限都在写盘前整体拒绝。
  const overrides: Partial<Record<MemoryScope, { exists: boolean; content: string }>> = {};
  for (const work of works.values()) {
    overrides[work.layer.scope] = { exists: true, content: work.indexContent ?? '' };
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
    throw new MemoryError(formatLimitMessage(limitBreach.label, limitBreach.metrics), 'limit_exceeded');
  }

  // 写盘：topics 详情层 → sources 指针层 → INDEX.md 常驻索引层；delete 与移除的指针进入 .trash。
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const usedTrash = new Set<string>();
  const trashed: string[] = [];
  const entries: Array<Record<string, unknown>> = [];
  let addedCount = 0;
  let updatedCount = 0;
  let deletedCount = 0;

  for (const work of works.values()) {
    mkdirSync(work.layer.topicsDir, { recursive: true });
    mkdirSync(work.layer.sourcesDir, { recursive: true });
    if (work.layer.scope === 'project') ensureProjectLayerInit(work.layer.base);
  }

  for (const op of ops) {
    const scope = op.layer.scope;
    const indexPath = op.layer.indexPath;
    const opTrashSlug = scope === 'project' ? trashSlug : undefined;
    if (op.kind === 'add') {
      writeFileSync(
        op.topicPath,
        buildTopicFile({
          id: op.id,
          title: op.item.title,
          content: op.item.content,
          type: op.item.type,
          source: op.item.source,
          ...(op.item.sourcePath ? { sourcePath: op.item.sourcePath } : {}),
          updatedAt: op.item.updatedAt,
          expiresAt: op.item.expiresAt,
          trust: trustForSource(op.item.source),
        }),
        'utf8',
      );
      if (op.writeSourcePointer && op.item.sourcePath) {
        writeFileSync(
          op.writeSourcePointer,
          buildSourcePointerFile({
            entryId: op.id,
            topicFileName: op.topicFileName,
            type: op.item.type,
            source: op.item.source,
            sourcePath: op.item.sourcePath,
            updatedAt: op.item.updatedAt,
            expiresAt: op.item.expiresAt,
            createdAt: nowIso,
          }),
          'utf8',
        );
      }
      addedCount += 1;
      const trust = trustForSource(op.item.source);
      const view: Record<string, unknown> = {
        id: op.id,
        mode: 'add',
        title: op.item.title,
        type: op.item.type,
        source: op.item.source,
        trust,
        updated_at: op.item.updatedAt,
        expires_at: op.item.expiresAt,
        scope,
        topic: op.topicStem,
        topicPath: op.topicPath,
        indexPath,
      };
      if (op.item.sourcePath) {
        view.source_path = op.item.sourcePath;
        if (op.writeSourcePointer) view.sourcePointerPath = op.writeSourcePointer;
      }
      entries.push(view);
      auditSafely(ctx, {
        action: 'memory_write',
        target: op.topicPath,
        result: 'ok',
        detail: `mode=add; id=${op.id}; scope=${scope}; type=${op.item.type}; expires_at=${op.item.expiresAt}; trust=${trust}`,
      });
    } else if (op.kind === 'update') {
      writeFileSync(
        op.topicPath,
        buildTopicFile({
          id: op.id,
          title: op.item.title,
          content: op.item.content,
          type: op.item.type,
          source: op.item.source,
          ...(op.item.sourcePath ? { sourcePath: op.item.sourcePath } : {}),
          updatedAt: op.item.updatedAt,
          expiresAt: op.item.expiresAt,
          trust: trustForSource(op.item.source),
        }),
        'utf8',
      );
      if (op.writeSourcePointer && op.item.sourcePath) {
        writeFileSync(
          op.writeSourcePointer,
          buildSourcePointerFile({
            entryId: op.id,
            topicFileName: op.topicFileName,
            type: op.item.type,
            source: op.item.source,
            sourcePath: op.item.sourcePath,
            updatedAt: op.item.updatedAt,
            expiresAt: op.item.expiresAt,
            createdAt: nowIso,
          }),
          'utf8',
        );
      }
      let sourcePointerTrashPath: string | null = null;
      if (op.trashSourcePointer) {
        sourcePointerTrashPath = moveToTrash(
          ctx.config.globalDir,
          op.trashSourcePointer,
          nowMs,
          usedTrash,
          opTrashSlug,
        );
        if (sourcePointerTrashPath) trashed.push(sourcePointerTrashPath);
      }
      updatedCount += 1;
      const trust = trustForSource(op.item.source);
      const view: Record<string, unknown> = {
        id: op.id,
        mode: 'update',
        title: op.item.title,
        type: op.item.type,
        source: op.item.source,
        trust,
        updated_at: op.item.updatedAt,
        expires_at: op.item.expiresAt,
        scope,
        topic: op.topicStem,
        topicPath: op.topicPath,
        indexPath,
      };
      if (op.item.sourcePath) {
        view.source_path = op.item.sourcePath;
        if (op.writeSourcePointer) view.sourcePointerPath = op.writeSourcePointer;
      }
      if (sourcePointerTrashPath) view.sourcePointerTrashPath = sourcePointerTrashPath;
      entries.push(view);
      auditSafely(ctx, {
        action: 'memory_write',
        target: op.topicPath,
        result: 'ok',
        detail: `mode=update; id=${op.id}; scope=${scope}; type=${op.item.type}; expires_at=${op.item.expiresAt}; trust=${trust}`,
      });
    } else {
      const trashPath = moveToTrash(
        ctx.config.globalDir,
        op.topicPath,
        nowMs,
        usedTrash,
        opTrashSlug,
      );
      if (trashPath) trashed.push(trashPath);
      let sourcePointerTrashPath: string | null = null;
      if (op.trashSourcePointer) {
        sourcePointerTrashPath = moveToTrash(
          ctx.config.globalDir,
          op.trashSourcePointer,
          nowMs,
          usedTrash,
          opTrashSlug,
        );
        if (sourcePointerTrashPath) trashed.push(sourcePointerTrashPath);
      }
      deletedCount += 1;
      const view: Record<string, unknown> = {
        id: op.id,
        mode: 'delete',
        title: op.item.title,
        scope,
        topic: op.topicStem,
        topicPath: op.topicPath,
        indexPath,
        deleted: true,
      };
      if (trashPath) view.trashPath = trashPath;
      if (sourcePointerTrashPath) view.sourcePointerTrashPath = sourcePointerTrashPath;
      entries.push(view);
      auditSafely(ctx, {
        action: 'memory_write',
        target: op.topicPath,
        result: 'ok',
        detail: `mode=delete; id=${op.id}; scope=${scope}${trashPath ? `; trash=${trashPath}` : ''}`,
      });
    }
  }

  for (const work of works.values()) {
    if (work.indexContent !== null) {
      writeFileSync(work.layer.indexPath, work.indexContent, 'utf8');
    }
  }

  const expired = collectExpiredEntries(layers, new Date(nowMs));
  const warnings: string[] = [];
  if (expired.length > 0) {
    warnings.push(`检测到 ${expired.length} 条已过期条目，可用 memory_compact 清理`);
  }
  return {
    status: 'written',
    count: entries.length,
    addedCount,
    updatedCount,
    deletedCount,
    entries,
    trashed,
    metrics: {
      global: readIndexMetrics(layers.global.indexPath, limits),
      project: layers.project ? readIndexMetrics(layers.project.indexPath, limits) : null,
    },
    warnings,
    needsCompaction: warnings.length > 0,
    message: `已写入 ${entries.length} 条记忆（新增 ${addedCount} / 更新 ${updatedCount} / 删除 ${deletedCount}）。`,
  };
}

export interface WriteMemoryInput {
  items?: unknown;
  project?: unknown;
}

function isProjectScopeRequest(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const key = raw.trim().toLowerCase();
  return key === 'project' || key === '项目';
}

export async function writeMemory(
  ctx: MemoryToolCtx,
  args: WriteMemoryInput,
): Promise<Record<string, unknown>> {
  const target =
    typeof args.project === 'string' && args.project.trim() !== '' ? args.project.trim() : 'global';
  try {
    const rawItems = parseWriteItems(args.items);
    const wantsDelete = rawItems.some(
      (raw) => typeof raw.mode === 'string' && raw.mode.trim().toLowerCase() === 'delete',
    );
    if (wantsDelete) ctx.guard.denyIfUnattended('memory_write:delete');
    const layers = await resolveMemoryLayers(ctx, args.project);
    const needsProject = rawItems.some((raw) =>
      isProjectScopeRequest(raw.scope ?? raw.layer),
    );
    if (needsProject && !layers.project) {
      throw new MemoryError(
        projectUnavailableMessage(layers.projectReason),
        'project_unavailable',
      );
    }
    return withMemoryLock(ctx.config.globalDir, () => executeWrite(ctx, rawItems, layers));
  } catch (err) {
    if (isUnattendedError(err)) throw err;
    auditFailure(ctx, 'memory_write', target, err);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// memory_compact：直接清理过期条目与旧逻辑重复条目，被删文件移入 .trash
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

interface CompactOpUpdate {
  kind: 'update';
  layer: MemoryLayer;
  topicStem: string;
  topicFileName: string;
  topicPath: string;
  id: string;
  title: string;
  content: string;
  type: MemoryEntryType;
  source: MemorySourceType;
  sourcePath?: string;
  updatedAt: string;
  expiresAt: string;
  trashSourcePointer?: string;
}

interface CompactOpDelete {
  kind: 'delete';
  layer: MemoryLayer;
  topicStem: string;
  topicFileName: string;
  topicPath: string;
  title: string;
  reason: 'expired' | 'duplicate';
  trashSourcePointer?: string;
}

type CompactOp = CompactOpUpdate | CompactOpDelete;

interface CompactLayerPlan {
  layer: MemoryLayer;
  ops: CompactOp[];
  indexContent: string | null;
}

function planCompactLayer(layer: MemoryLayer, now: Date, nowMs: number): CompactLayerPlan {
  const files = readParsedFiles(layer, 'topic');
  const byStem = new Map<string, ParsedFile>();
  for (const file of files) byStem.set(file.stem, file);
  const sourceStems = new Set<string>();
  for (const name of listMarkdownFiles(layer.sourcesDir)) {
    sourceStems.add(name.replace(/\.md$/i, '').toLowerCase());
  }
  const usedIds = new Set<string>();
  for (const file of files) {
    if (file.meta.id) usedIds.add(file.meta.id);
  }
  let indexContent: string | null = null;
  if (existsSync(layer.indexPath)) {
    try {
      indexContent = readFileSync(layer.indexPath, 'utf8');
    } catch {
      indexContent = '';
    }
  }

  const ops: CompactOp[] = [];
  const scheduledDeletes = new Set<string>();

  // (1) 已过有效期的条目。
  for (const file of files) {
    const expires = file.meta.expires_at;
    if (!expires || isExpiresAtNever(expires) || !isEntryExpired(expires, now)) continue;
    scheduledDeletes.add(file.stem);
    const stemLower = file.stem.toLowerCase();
    const trashSourcePointer = sourceStems.has(stemLower)
      ? join(layer.sourcesDir, `${file.stem}.md`)
      : undefined;
    if (trashSourcePointer) sourceStems.delete(stemLower);
    indexContent = removeIndexPointers(indexContent, [
      { dir: 'topics', fileName: file.fileName },
      { dir: 'sources', fileName: file.fileName },
    ]);
    ops.push({
      kind: 'delete',
      layer,
      topicStem: file.stem,
      topicFileName: file.fileName,
      topicPath: file.path,
      title: file.title,
      reason: 'expired',
      ...(trashSourcePointer ? { trashSourcePointer } : {}),
    });
  }

  // (2) 旧逻辑遗留的重复条目（<base>-<6位hex>.md 且存在 <base>.md）。
  const groups = new Map<string, ParsedFile[]>();
  for (const file of files) {
    const match = DUPLICATE_STEM_RE.exec(file.stem);
    if (!match) continue;
    const base = match[1] as string;
    if (!byStem.has(base)) continue;
    const list = groups.get(base) ?? [];
    list.push(file);
    groups.set(base, list);
  }
  for (const [base, duplicates] of groups) {
    const baseFile = byStem.get(base) as ParsedFile;
    if (
      scheduledDeletes.has(base) ||
      duplicates.some((file) => scheduledDeletes.has(file.stem))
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
    const updatedAt =
      updatedRaw && isValidIsoDate(updatedRaw) ? updatedRaw : todayIsoDate(nowMs);
    const expiresAt =
      expiresRaw && (isExpiresAtNever(expiresRaw) || isValidIsoDate(expiresRaw))
        ? expiresRaw
        : 'never';
    const type = metaEntryType(latest.meta.type);
    const source = metaSourceType(latest.meta.source);
    const baseId =
      baseFile.meta.id ?? newId('mem', (candidate) => !usedIds.has(candidate));
    usedIds.add(baseId);
    const sourcePath = latest.meta.source_path;
    const baseStemLower = baseFile.stem.toLowerCase();
    let trashSourcePointer: string | undefined;
    if (sourcePath) {
      sourceStems.add(baseStemLower);
    } else if (sourceStems.has(baseStemLower)) {
      trashSourcePointer = join(layer.sourcesDir, `${baseFile.stem}.md`);
      sourceStems.delete(baseStemLower);
    }
    const indexLine = formatIndexLine(type, latest.title, baseFile.fileName);
    indexContent = replaceIndexPointer(indexContent, layer.scope, 'topics', baseFile.fileName, indexLine);
    ops.push({
      kind: 'update',
      layer,
      topicStem: baseFile.stem,
      topicFileName: baseFile.fileName,
      topicPath: baseFile.path,
      id: baseId,
      title: latest.title,
      content,
      type,
      source,
      ...(sourcePath ? { sourcePath } : {}),
      updatedAt,
      expiresAt,
      ...(trashSourcePointer ? { trashSourcePointer } : {}),
    });

    for (const duplicate of duplicates) {
      scheduledDeletes.add(duplicate.stem);
      const dupLower = duplicate.stem.toLowerCase();
      const dupTrashSource = sourceStems.has(dupLower)
        ? join(layer.sourcesDir, `${duplicate.stem}.md`)
        : undefined;
      if (dupTrashSource) sourceStems.delete(dupLower);
      indexContent = removeIndexPointers(indexContent, [
        { dir: 'topics', fileName: duplicate.fileName },
        { dir: 'sources', fileName: duplicate.fileName },
      ]);
      ops.push({
        kind: 'delete',
        layer,
        topicStem: duplicate.stem,
        topicFileName: duplicate.fileName,
        topicPath: duplicate.path,
        title: duplicate.title,
        reason: 'duplicate',
        ...(dupTrashSource ? { trashSourcePointer: dupTrashSource } : {}),
      });
    }
  }

  return { layer, ops, indexContent };
}

function executeCompact(
  ctx: MemoryToolCtx,
  layers: MemoryLayers,
  scope: MemoryScope | undefined,
): Record<string, unknown> {
  const available = scopedLayers(layers, scope);
  const now = new Date();
  const nowMs = now.getTime();
  const plans: CompactLayerPlan[] = [];
  for (const layer of available) {
    const plan = planCompactLayer(layer, now, nowMs);
    if (plan.ops.length > 0) plans.push(plan);
  }
  const scannedScopes = available.map((layer) => layer.scope);
  const limits = resolveMemoryLimits(ctx.config.memory);
  const currentProjectRoot = layers.currentProject?.root ?? null;
  const trashSlug = layers.currentProject ? projectRootSlug(layers.currentProject.root) : undefined;

  if (plans.length === 0) {
    auditSafely(ctx, {
      action: 'memory_compact',
      target: currentProjectRoot ?? 'global',
      result: 'ok',
      detail: 'nothing_to_compact',
    });
    return {
      status: 'nothing_to_compact',
      updatedCount: 0,
      deletedCount: 0,
      scannedScopes,
      project: currentProjectRoot,
      currentProject: layers.currentProject,
      trashed: [],
      entries: [],
      note: '没有需要压缩的条目（未发现过期条目或旧逻辑重复条目）。',
    };
  }

  const usedTrash = new Set<string>();
  const trashed: string[] = [];
  const entries: Array<Record<string, unknown>> = [];
  let updatedCount = 0;
  let deletedCount = 0;
  const nowIso = now.toISOString();

  for (const plan of plans) {
    const planTrashSlug = plan.layer.scope === 'project' ? trashSlug : undefined;
    if (plan.ops.some((op) => op.kind === 'update')) {
      mkdirSync(plan.layer.topicsDir, { recursive: true });
      mkdirSync(plan.layer.sourcesDir, { recursive: true });
    }
    if (plan.layer.scope === 'project' && plan.ops.length > 0) {
      ensureProjectLayerInit(plan.layer.base);
    }
    for (const op of plan.ops) {
      if (op.kind === 'update') {
        writeFileSync(
          op.topicPath,
          buildTopicFile({
            id: op.id,
            title: op.title,
            content: op.content,
            type: op.type,
            source: op.source,
            ...(op.sourcePath ? { sourcePath: op.sourcePath } : {}),
            updatedAt: op.updatedAt,
            expiresAt: op.expiresAt,
            trust: trustForSource(op.source),
          }),
          'utf8',
        );
        if (op.sourcePath) {
          writeFileSync(
            join(plan.layer.sourcesDir, `${op.topicStem}.md`),
            buildSourcePointerFile({
              entryId: op.id,
              topicFileName: op.topicFileName,
              type: op.type,
              source: op.source,
              sourcePath: op.sourcePath,
              updatedAt: op.updatedAt,
              expiresAt: op.expiresAt,
              createdAt: nowIso,
            }),
            'utf8',
          );
        }
        let sourcePointerTrashPath: string | null = null;
        if (op.trashSourcePointer) {
          sourcePointerTrashPath = moveToTrash(
            ctx.config.globalDir,
            op.trashSourcePointer,
            nowMs,
            usedTrash,
            planTrashSlug,
          );
          if (sourcePointerTrashPath) trashed.push(sourcePointerTrashPath);
        }
        updatedCount += 1;
        const trust = trustForSource(op.source);
        const view: Record<string, unknown> = {
          mode: 'update',
          id: op.id,
          title: op.title,
          type: op.type,
          source: op.source,
          trust,
          scope: plan.layer.scope,
          topic: op.topicStem,
          topicPath: op.topicPath,
          indexPath: plan.layer.indexPath,
        };
        if (op.sourcePath) view.source_path = op.sourcePath;
        if (sourcePointerTrashPath) view.sourcePointerTrashPath = sourcePointerTrashPath;
        entries.push(view);
        auditSafely(ctx, {
          action: 'memory_compact',
          target: op.topicPath,
          result: 'ok',
          detail: `compact=dedup-update; id=${op.id}; scope=${plan.layer.scope}`,
        });
      } else {
        const trashPath = moveToTrash(
          ctx.config.globalDir,
          op.topicPath,
          nowMs,
          usedTrash,
          planTrashSlug,
        );
        if (trashPath) trashed.push(trashPath);
        let sourcePointerTrashPath: string | null = null;
        if (op.trashSourcePointer) {
          sourcePointerTrashPath = moveToTrash(
            ctx.config.globalDir,
            op.trashSourcePointer,
            nowMs,
            usedTrash,
            planTrashSlug,
          );
          if (sourcePointerTrashPath) trashed.push(sourcePointerTrashPath);
        }
        deletedCount += 1;
        const view: Record<string, unknown> = {
          mode: 'delete',
          id: op.topicStem,
          title: op.title,
          scope: plan.layer.scope,
          topic: op.topicStem,
          topicPath: op.topicPath,
          indexPath: plan.layer.indexPath,
          deleted: true,
          reason: op.reason,
        };
        if (trashPath) view.trashPath = trashPath;
        if (sourcePointerTrashPath) view.sourcePointerTrashPath = sourcePointerTrashPath;
        entries.push(view);
        auditSafely(ctx, {
          action: 'memory_compact',
          target: op.topicPath,
          result: 'ok',
          detail: `compact=delete; reason=${op.reason}; scope=${plan.layer.scope}${trashPath ? `; trash=${trashPath}` : ''}`,
        });
      }
    }
    if (plan.indexContent !== null) {
      writeFileSync(plan.layer.indexPath, plan.indexContent, 'utf8');
    }
  }

  return {
    status: 'compacted',
    updatedCount,
    deletedCount,
    scannedScopes,
    project: currentProjectRoot,
    currentProject: layers.currentProject,
    trashed,
    entries,
    metrics: {
      global: readIndexMetrics(layers.global.indexPath, limits),
      project: layers.project ? readIndexMetrics(layers.project.indexPath, limits) : null,
    },
    note: '压缩完成；被删除的文件已移入 .trash，可按需恢复。',
  };
}

export async function compactMemory(
  ctx: MemoryToolCtx,
  rawScope?: unknown,
  rawProject?: unknown,
): Promise<Record<string, unknown>> {
  // 红线：无人值守本地拒绝（并写审计），必须发生在任何落盘之前。
  ctx.guard.denyIfUnattended('memory_compact');
  const target =
    typeof rawProject === 'string' && rawProject.trim() !== '' ? rawProject.trim() : 'global';
  try {
    const scope = parseScopeArg(rawScope);
    const layers = await resolveMemoryLayers(ctx, rawProject);
    // 在获取锁 / 创建任何目录前校验 scope=project 是否可用。
    scopedLayers(layers, scope);
    return withMemoryLock(ctx.config.globalDir, () => executeCompact(ctx, layers, scope));
  } catch (err) {
    if (isUnattendedError(err)) throw err;
    auditFailure(ctx, 'memory_compact', target, err);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// memory_index（忽略旧 pending/；一次性 legacy / pending 提示）
// ---------------------------------------------------------------------------

const NOTICE_STATE_FILE = '.notices.json';
const shownNoticeKeys = new Set<string>();

interface NoticeState {
  legacyHintShown?: boolean;
  pendingHintShown?: boolean;
  projectLayerHintShown?: boolean;
}

function noticeStatePath(ctx: MemoryToolCtx): string {
  return join(dirname(ctx.config.configPath), NOTICE_STATE_FILE);
}

function readNoticeState(ctx: MemoryToolCtx): NoticeState {
  try {
    const parsed: unknown = JSON.parse(readFileSync(noticeStatePath(ctx), 'utf8'));
    if (isRecord(parsed)) {
      return {
        legacyHintShown: parsed.legacyHintShown === true,
        pendingHintShown: parsed.pendingHintShown === true,
        projectLayerHintShown: parsed.projectLayerHintShown === true,
      };
    }
  } catch {
    // 状态文件不存在或损坏
  }
  return {};
}

function writeNoticeState(ctx: MemoryToolCtx, state: NoticeState): void {
  try {
    const statePath = noticeStatePath(ctx);
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    // 状态写入失败不影响读取
  }
}

function collectOneTimeNotices(ctx: MemoryToolCtx): string[] {
  const notices: string[] = [];
  const state = readNoticeState(ctx);
  let changed = false;

  const pendingDir = join(ctx.config.globalDir, 'pending');
  const pendingKey = `pending|${ctx.config.globalDir}`;
  if (!state.pendingHintShown && !shownNoticeKeys.has(pendingKey) && existsSync(pendingDir)) {
    try {
      if (statSync(pendingDir).isDirectory()) {
        notices.push(
          `检测到旧版 pending/ 目录（${pendingDir}）：本版本已移除待审机制，该目录会被忽略；请人工确认后自行清理。`,
        );
        state.pendingHintShown = true;
        shownNoticeKeys.add(pendingKey);
        changed = true;
      }
    } catch {
      // 忽略不可读目录
    }
  }

  const legacyDirs: string[] = [];
  if (!existsSync(ctx.config.globalDir)) {
    const legacyGlobal = join(homedir(), '.admin-assistant', 'memory');
    if (existsSync(legacyGlobal)) legacyDirs.push(legacyGlobal);
  }
  const projectRoot = ctx.config.projectRoot?.trim();
  if (projectRoot) {
    const root = expandHome(projectRoot);
    const legacyProject = join(root, 'resources', '文档汇总', 'memory');
    if (existsSync(legacyProject)) legacyDirs.push(legacyProject);
  }
  const legacyKey = `legacy|${ctx.config.globalDir}|${projectRoot ?? ''}`;
  if (!state.legacyHintShown && !shownNoticeKeys.has(legacyKey) && legacyDirs.length > 0) {
    notices.push(
      `检测到旧版记忆数据：${legacyDirs.join('、')}。本版本不会自动迁移，也不会自动修改配置；如需沿用请手工迁移或调整配置。`,
    );
    state.legacyHintShown = true;
    shownNoticeKeys.add(legacyKey);
    changed = true;
  }

  // 旧项目层目录（<projectRoot>/<projectSubdir> 或 <projectRoot>/*/<projectSubdir> 且含 INDEX.md，
  // 同时兼容旧默认目录名 memory）：只提示，不迁移/不删除/不修改。
  const oldProjectDirs: string[] = [];
  if (projectRoot) {
    const root = expandHome(projectRoot);
    const candidateSubdirs = Array.from(new Set([ctx.config.projectSubdir, 'memory']));
    for (const subdir of candidateSubdirs) {
      const direct = join(root, subdir);
      if (existsSync(join(direct, 'INDEX.md'))) oldProjectDirs.push(direct);
      try {
        const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const candidate = join(root, entry.name, subdir);
          if (existsSync(join(candidate, 'INDEX.md'))) oldProjectDirs.push(candidate);
        }
      } catch {
        // root 不存在或不可读
      }
    }
  }
  const projectLayerKey = `legacyProjectLayer|${projectRoot ?? ''}|${ctx.config.projectSubdir}`;
  if (
    !state.projectLayerHintShown &&
    !shownNoticeKeys.has(projectLayerKey) &&
    oldProjectDirs.length > 0
  ) {
    notices.push(
      `旧项目层记忆未自动迁移：检测到旧目录 ${oldProjectDirs.join('、')}；本版本不迁移、不删除、不修改，如需沿用请手工处理。`,
    );
    state.projectLayerHintShown = true;
    shownNoticeKeys.add(projectLayerKey);
    changed = true;
  }

  if (changed) writeNoticeState(ctx, state);
  return notices;
}

export async function getMemoryIndex(
  ctx: MemoryToolCtx,
  rawProject?: unknown,
): Promise<Record<string, unknown>> {
  const layers = await resolveMemoryLayers(ctx, rawProject);
  const limits = resolveMemoryLimits(ctx.config.memory);
  const now = new Date();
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
  const currentProjectRoot = layers.currentProject?.root ?? null;
  const projectView = layers.project
    ? {
        scope: 'project' as const,
        project: currentProjectRoot,
        base: layers.project.base,
        available: true,
        reason: null,
        content: projectContent?.content ?? '',
        ...(evaluation.project as MemoryIndexMetrics),
      }
    : {
        scope: 'project' as const,
        project: null,
        base: null,
        available: false,
        reason: layers.projectReason,
        content: '',
        ...emptyIndexMetrics(null, limits),
      };

  const expired = collectExpiredEntries(layers, now);
  const reasons: string[] = [];
  if (!evaluation.global.withinLimits) reasons.push('全局记忆常驻索引超过硬上限（行 / 字节）');
  if (evaluation.project && !evaluation.project.withinLimits) {
    reasons.push('项目记忆常驻索引超过硬上限（行 / 字节）');
  }
  if (!evaluation.combined.withinLimits) reasons.push(combinedLimitReason(evaluation.combined));
  if (expired.length > 0) reasons.push(`存在 ${expired.length} 条已过期条目，可用 memory_compact 清理`);

  const notices = collectOneTimeNotices(ctx);
  const warnings: string[] = [...notices];
  if (!layers.project) warnings.push(projectUnavailableMessage(layers.projectReason));
  if (!globalView.exists) warnings.push('全局 INDEX.md 尚不存在（尚无落盘记忆）');
  if (layers.project && !projectView.exists) warnings.push('项目 INDEX.md 尚不存在（尚无项目补充记忆）');
  if (ctx.configState.reloadError) warnings.push(`配置未生效：${ctx.configState.reloadError}`);

  return {
    currentProject: layers.currentProject,
    currentProjectReason: layers.projectReason,
    global: globalView,
    project: projectView,
    combined: evaluation.combined,
    limits,
    needsCompaction: reasons.length > 0,
    needs_compaction: reasons.length > 0,
    compactionReasons: reasons,
    expiredCount: expired.length,
    expired: expired.slice(0, 20),
    notices,
    warnings,
    note: '常驻索引层只含索引与指针；详情请用 memory_read(topic)，检索请用 memory_search(query)。',
  };
}

// ---------------------------------------------------------------------------
// memory_read
// ---------------------------------------------------------------------------

function isFileExpired(file: ParsedFile, now: Date): boolean {
  const expires = file.meta.expires_at;
  return Boolean(expires && isEntryExpired(expires, now));
}

function matchParsedFile(
  files: ParsedFile[],
  lower: string,
): { file: ParsedFile; matchedBy: string } | undefined {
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

export async function readMemory(
  ctx: MemoryToolCtx,
  rawTopic: unknown,
  rawScope?: unknown,
  rawIncludeExpired?: unknown,
  rawProject?: unknown,
): Promise<Record<string, unknown>> {
  if (typeof rawTopic !== 'string' || rawTopic.trim() === '') {
    throw new MemoryError('memory_read 需要 topic 参数（主题名、主题 id 或 topics/ 下的文件名）');
  }
  const raw = rawTopic.trim();
  const scope = parseScopeArg(rawScope);
  const includeExpired = rawIncludeExpired === true;
  const now = new Date();
  const layers = await resolveMemoryLayers(ctx, rawProject);
  const available = scopedLayers(layers, scope);

  // 允许直接传入记忆目录内的绝对路径。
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
        const title =
          kind === 'topic' ? titleFromBody(body, meta.title ?? stem) : `原文指针：${meta.source_path ?? stem}`;
        return {
          scope: layer.scope,
          kind,
          topic: stem,
          path: resolved,
          content: text,
          trust: trustOfMeta(meta),
          metadata: metadataView(meta, kind, title),
          matchedBy: 'path',
        };
      }
    }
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
          trust: trustOfMeta(file.meta),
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

// ---------------------------------------------------------------------------
// memory_search
// ---------------------------------------------------------------------------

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

export async function searchMemory(
  ctx: MemoryToolCtx,
  rawQuery: unknown,
  rawScope?: unknown,
  rawLimit?: unknown,
  rawIncludeExpired?: unknown,
  rawProject?: unknown,
): Promise<Record<string, unknown>> {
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

  const layers = await resolveMemoryLayers(ctx, rawProject);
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
        trust: trustOfMeta(file.meta),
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
        trust: trustOfMeta(file.meta),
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
