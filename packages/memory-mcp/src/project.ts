// 当前项目身份解析：每次工具调用重新解析（stdio server 长驻，宿主可能切换项目），不缓存。
// 优先级：MEMORY_PROJECT_ROOT（env，非空）→ MCP roots/list 的第一个 root → process.cwd()。
// 判不出当前项目时返回 project=null + 原因，绝不回落到任何共用目录；
// 显式 project 参数只接受路径，且必须等于自动判定的当前项目根（自动判定失败时才作为兜底来源）。
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandHome } from './config.js';
import type { MemoryMcpConfig } from './config.js';
import type { MemoryToolCtx, ProjectIdentity } from './types.js';

export const PROJECT_ROOT_ENV = 'MEMORY_PROJECT_ROOT';
export const ROOTS_TIMEOUT_MS = 2000;
/** 本版本创建的项目层标记文件：用于把「新版本自己写的项目层」与「旧版本遗留的项目层」区分开。 */
export const PROJECT_LAYER_MARKER = '.memory-mcp-layer.json';
export const PROJECT_LAYER_MARKER_CONTENT = '{"kind":"project-layer","schema":1}\n';

/** 目录是否由本版本创建（存在标记文件）。旧版本遗留目录没有该标记。 */
export function isNewProjectLayerDir(dir: string): boolean {
  try {
    return existsSync(join(dir, PROJECT_LAYER_MARKER));
  } catch {
    return false;
  }
}

/**
 * 旧版本遗留的项目层记忆目录：`<旧 projectRoot>/<sub>` 与 `<旧 projectRoot>/<子目录>/<sub>`，
 * 其中 sub 取当前 `projectSubdir` 与旧默认 `memory`；必须含 `INDEX.md` 且**没有**本版本标记。
 */
export function collectLegacyProjectDirs(oldRoot: string, projectSubdir: string): string[] {
  const subdirs = Array.from(new Set([projectSubdir, 'memory']));
  const isLegacy = (dir: string): boolean => {
    try {
      return existsSync(join(dir, 'INDEX.md')) && !isNewProjectLayerDir(dir);
    } catch {
      return false;
    }
  };
  const dirs: string[] = [];
  for (const sub of subdirs) {
    const direct = join(oldRoot, sub);
    if (isLegacy(direct)) dirs.push(direct);
  }
  let entries: string[] = [];
  try {
    entries = readdirSync(oldRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    entries = [];
  }
  for (const name of entries) {
    for (const sub of subdirs) {
      const nested = join(oldRoot, name, sub);
      if (isLegacy(nested)) dirs.push(nested);
    }
  }
  return dirs;
}

export class ProjectResolutionError extends Error {
  readonly code: string;
  constructor(message: string, code = 'project_invalid') {
    super(message);
    this.name = 'ProjectResolutionError';
    this.code = code;
  }
}

export interface ProjectRootValidation {
  ok: boolean;
  root?: string;
  reason?: string;
}

export interface ProjectResolutionOutcome {
  project: ProjectIdentity | null;
  reason: string | null;
}

type ProjectConfig = Pick<MemoryMcpConfig, 'globalDir' | 'projectRoot' | 'projectSubdir'>;

function isInsideDir(target: string, dir: string): boolean {
  const resolvedTarget = resolve(target);
  const resolvedDir = resolve(dir);
  const prefix = resolvedDir.endsWith(sep) ? resolvedDir : `${resolvedDir}${sep}`;
  return resolvedTarget === resolvedDir || resolvedTarget.startsWith(prefix);
}

function samePath(a: string, b: string): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  if (ra === rb) return true;
  return process.platform === 'win32' && ra.toLowerCase() === rb.toLowerCase();
}

/**
 * 校验候选项目根：必须存在的目录，且不能是文件系统根目录、记忆 server 自身安装目录、
 * globalDir 及其父子目录；已废弃的 projectRoot 本身不再被无条件拒绝——只有当新项目层目录
 * 会与旧版本遗留的项目层记忆目录重合（含 INDEX.md 且无本版本标记）时才拒绝。
 */
export function validateProjectRoot(
  candidate: string,
  config: ProjectConfig,
  options: { execPath?: string } = {},
): ProjectRootValidation {
  let root: string;
  try {
    root = resolve(expandHome(candidate));
  } catch {
    return { ok: false, reason: '路径非法' };
  }
  if (root === parse(root).root) {
    return { ok: false, reason: '不能是文件系统根目录' };
  }
  try {
    if (!statSync(root).isDirectory()) return { ok: false, reason: '不是目录' };
  } catch {
    return { ok: false, reason: '目录不存在' };
  }
  const installDirs: string[] = [dirname(resolve(options.execPath ?? process.execPath))];
  const entryScript = process.argv[1];
  if (typeof entryScript === 'string' && /\.[cm]?[jt]s$/i.test(entryScript)) {
    installDirs.push(dirname(resolve(entryScript)));
  }
  if (installDirs.some((dir) => isInsideDir(root, dir))) {
    return { ok: false, reason: '不能是记忆 server 自身安装目录（含打包产物目录）' };
  }
  const globalDir = resolve(expandHome(config.globalDir));
  if (isInsideDir(root, globalDir) || isInsideDir(globalDir, root)) {
    return { ok: false, reason: '不能与全局记忆目录重叠（globalDir 及其父子目录）' };
  }
  const deprecatedRoot = config.projectRoot?.trim();
  if (deprecatedRoot) {
    const oldRoot = resolve(expandHome(deprecatedRoot));
    const newBase = join(root, config.projectSubdir);
    for (const legacyDir of collectLegacyProjectDirs(oldRoot, config.projectSubdir)) {
      if (isInsideDir(newBase, legacyDir) || isInsideDir(legacyDir, newBase)) {
        return {
          ok: false,
          reason: `项目记忆目录会与旧项目层记忆目录重合（${legacyDir}）；若该目录其实是本版本创建的项目层，请移除配置中已废弃的 projectRoot；否则请改用其他 projectSubdir`,
        };
      }
    }
  }
  return { ok: true, root };
}

/** 显式 project 参数只接受路径（绝对路径或 ~ 开头），不接受项目名。 */
export function parseProjectArgument(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new ProjectResolutionError('project 必须是当前项目根路径（绝对路径或以 ~ 开头）');
  }
  const value = raw.trim();
  if (value === '') {
    throw new ProjectResolutionError('project 必须是非空的当前项目根路径');
  }
  if (/[\r\n\u0000]/.test(value)) {
    throw new ProjectResolutionError('project 路径不能包含换行或控制字符');
  }
  const isTilde = value === '~' || value.startsWith('~/') || value.startsWith('~\\');
  if (!isTilde && !isAbsolute(value)) {
    throw new ProjectResolutionError('project 只接受当前项目根路径（绝对路径或以 ~ 开头），不接受项目名');
  }
  return resolve(expandHome(value));
}

function rootUriToPath(uri: unknown): string | null {
  if (typeof uri !== 'string') return null;
  const trimmed = uri.trim();
  if (!/^file:/i.test(trimmed)) return null;
  try {
    return fileURLToPath(trimmed);
  } catch {
    return null;
  }
}

async function listRootsWithTimeout(
  ctx: MemoryToolCtx,
  timeoutMs: number,
): Promise<Array<{ uri?: unknown }> | null> {
  const provider = ctx.listRoots;
  if (!provider) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('roots/list 超时')), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
    const result = await Promise.race([Promise.resolve().then(() => provider()), timeout]);
    return Array.isArray(result) ? (result as Array<{ uri?: unknown }>) : [];
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

type AutoResolution =
  | { ok: true; identity: ProjectIdentity }
  | { ok: false; reason: string };

async function resolveAutoProject(ctx: MemoryToolCtx): Promise<AutoResolution> {
  const envRaw = ctx.env[PROJECT_ROOT_ENV];
  if (typeof envRaw === 'string' && envRaw.trim() !== '') {
    const checked = validateProjectRoot(envRaw, ctx.config);
    if (checked.ok && checked.root) {
      return { ok: true, identity: { root: checked.root, source: 'env' } };
    }
    return {
      ok: false,
      reason: `环境变量 ${PROJECT_ROOT_ENV} 不可用（${checked.reason ?? '校验失败'}）`,
    };
  }

  let rootsNote = '';
  if (ctx.listRoots) {
    const roots = await listRootsWithTimeout(ctx, ROOTS_TIMEOUT_MS);
    if (roots === null) {
      rootsNote = 'MCP roots/list 请求失败或超时';
    } else if (roots.length === 0) {
      rootsNote = 'MCP roots/list 未返回任何根路径';
    } else {
      let lastReason = '';
      for (const entry of roots) {
        const converted = rootUriToPath(entry?.uri);
        if (converted === null) {
          if (lastReason === '') lastReason = '未提供 file:// 根路径';
          continue;
        }
        const checked = validateProjectRoot(converted, ctx.config);
        if (checked.ok && checked.root) {
          return { ok: true, identity: { root: checked.root, source: 'roots' } };
        }
        lastReason = checked.reason ?? '校验失败';
      }
      rootsNote = `MCP roots/list 提供的根路径不可用（${lastReason || '校验失败'}）`;
    }
  }

  let cwd = '';
  try {
    cwd = ctx.getCwd ? ctx.getCwd() : process.cwd();
  } catch {
    cwd = '';
  }
  if (cwd.trim() !== '') {
    const checked = validateProjectRoot(cwd, ctx.config);
    if (checked.ok && checked.root) {
      return { ok: true, identity: { root: checked.root, source: 'cwd' } };
    }
    return {
      ok: false,
      reason: `${rootsNote ? `${rootsNote}；` : ''}当前工作目录不能作为项目根（${checked.reason ?? '校验失败'}）`,
    };
  }
  return { ok: false, reason: `${rootsNote ? `${rootsNote}；` : ''}无法获取当前工作目录` };
}

export async function resolveProjectIdentity(
  ctx: MemoryToolCtx,
  rawProject?: unknown,
): Promise<ProjectResolutionOutcome> {
  const explicitRoot = parseProjectArgument(rawProject);
  const auto = await resolveAutoProject(ctx);

  if (explicitRoot !== undefined) {
    if (!auto.ok) {
      const checked = validateProjectRoot(explicitRoot, ctx.config);
      if (!checked.ok || !checked.root) {
        throw new ProjectResolutionError(`project 不是可用的项目根：${checked.reason ?? '校验失败'}`);
      }
      return { project: { root: checked.root, source: 'argument' }, reason: null };
    }
    if (!samePath(explicitRoot, auto.identity.root)) {
      throw new ProjectResolutionError(
        `项目记忆只属于当前项目：project=${explicitRoot} 与当前项目根 ${auto.identity.root} 不一致`,
        'project_mismatch',
      );
    }
    return { project: auto.identity, reason: null };
  }

  if (auto.ok) return { project: auto.identity, reason: null };
  return { project: null, reason: auto.reason };
}

/** 项目根 slug（用于 .trash 文件名前缀）：可读目录名 + 路径哈希，避免同名项目冲突。 */
export function projectRootSlug(root: string): string {
  const normalized = resolve(root).replace(/\\/g, '/').replace(/\/+$/, '');
  const base = normalized.split('/').pop() ?? '';
  const safe = base.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '');
  const digest = createHash('sha256').update(normalized.toLowerCase()).digest('hex').slice(0, 8);
  return `${safe === '' ? 'project' : safe.slice(0, 16)}-${digest}`;
}
