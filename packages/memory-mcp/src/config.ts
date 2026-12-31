// 记忆 MCP 配置：默认 ~/.memory-mcp/config.json，可用环境变量 MEMORY_MCP_CONFIG 覆盖。
// 零配置可用：配置文件缺失时使用默认值；文件存在但校验失败时返回错误信息与默认值，
// 运行期热加载失败则沿用上次有效配置（按 mtime / size 判定变化）。
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export const MEMORY_CONFIG_DIR = '.memory-mcp';
export const MEMORY_CONFIG_FILE = 'config.json';
export const DEFAULT_PROJECT_SUBDIR = '.memory';
export const DEFAULT_MAX_LINES = 300;
export const DEFAULT_MAX_BYTES = 25600;

export interface MemoryMcpConfig {
  /** 配置文件缺失或校验通过时为 true；文件存在但校验失败时为 false（仍使用默认值）。 */
  configured: boolean;
  configPath: string;
  error?: string;
  /** 全局记忆层根目录（INDEX.md / topics/ / sources/ / .trash/ / .lock / pending/）。 */
  globalDir: string;
  /** 已废弃：旧版项目记忆根目录（仅用于旧目录一次性提示与安全检查，不再决定项目层位置）。 */
  projectRoot?: string;
  /** 项目记忆子目录（默认 .memory），项目层为 <当前项目根>/<projectSubdir>。 */
  projectSubdir: string;
  auditFile: string;
  memory: {
    maxLines: number;
    maxBytes: number;
  };
}

export interface ConfigFileSignature {
  mtimeMs: number | null;
  size: number | null;
}

export interface ConfigState extends ConfigFileSignature {
  loadedAt: string;
  reloadError: string | null;
}

export class MemoryConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryConfigError';
  }
}

/** 展开路径开头的 `~`；相对路径按当前工作目录解析。 */
export function expandHome(input: string, homeDir: string = homedir()): string {
  const p = input.trim();
  if (p === '~') return homeDir;
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homeDir, p.slice(2));
  return isAbsolute(p) ? p : resolve(p);
}

export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.MEMORY_MCP_CONFIG?.trim();
  if (raw) return expandHome(raw);
  return join(homedir(), MEMORY_CONFIG_DIR, MEMORY_CONFIG_FILE);
}

export function readConfigFileSignature(configPath: string): ConfigFileSignature {
  try {
    const info = statSync(configPath);
    if (!info.isFile()) return { mtimeMs: null, size: null };
    return { mtimeMs: Math.trunc(info.mtimeMs), size: info.size };
  } catch {
    return { mtimeMs: null, size: null };
  }
}

export function createConfigState(configPath: string): ConfigState {
  return {
    loadedAt: new Date().toISOString(),
    ...readConfigFileSignature(configPath),
    reloadError: null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new MemoryConfigError(message);
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function defaultSettings(): Omit<MemoryMcpConfig, 'configured' | 'configPath'> {
  const base = join(homedir(), MEMORY_CONFIG_DIR);
  return {
    globalDir: join(base, 'memory'),
    projectSubdir: DEFAULT_PROJECT_SUBDIR,
    auditFile: join(base, 'audit.log'),
    memory: { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES },
  };
}

function validateProjectSubdir(raw: unknown): string {
  if (typeof raw !== 'string') fail('字段 "projectSubdir" 必须是非空字符串');
  const value = raw.trim();
  if (value === '') fail('字段 "projectSubdir" 必须是非空字符串');
  if (isAbsolute(value) || /^[\\/]/.test(value)) fail('字段 "projectSubdir" 必须是相对路径');
  if (value.includes('..') || /[\r\n\u0000]/.test(value)) {
    fail('字段 "projectSubdir" 不能包含 .. 或控制字符');
  }
  const parts = value.split(/[\\/]+/);
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    fail('字段 "projectSubdir" 路径片段非法');
  }
  return join(...parts);
}

type ValidatedSettings = Omit<MemoryMcpConfig, 'configured' | 'configPath'>;

function validateSettings(raw: unknown): ValidatedSettings {
  if (!isRecord(raw)) fail('配置文件根节点必须是 JSON 对象');
  const defaults = defaultSettings();

  let globalDir = defaults.globalDir;
  if (raw.globalDir !== undefined) {
    if (typeof raw.globalDir !== 'string' || raw.globalDir.trim() === '') {
      fail('字段 "globalDir" 必须是非空字符串');
    }
    globalDir = expandHome(raw.globalDir.trim());
  }

  let projectRoot: string | undefined;
  if (raw.projectRoot !== undefined) {
    if (typeof raw.projectRoot !== 'string' || raw.projectRoot.trim() === '') {
      fail('字段 "projectRoot" 必须是非空字符串');
    }
    projectRoot = expandHome(raw.projectRoot.trim());
  }

  const projectSubdir =
    raw.projectSubdir === undefined ? defaults.projectSubdir : validateProjectSubdir(raw.projectSubdir);

  let auditFile = defaults.auditFile;
  if (raw.auditFile !== undefined) {
    if (typeof raw.auditFile !== 'string' || raw.auditFile.trim() === '') {
      fail('字段 "auditFile" 必须是非空字符串');
    }
    auditFile = expandHome(raw.auditFile.trim());
  }

  let maxLines = defaults.memory.maxLines;
  let maxBytes = defaults.memory.maxBytes;
  if (raw.memory !== undefined) {
    const memoryRaw = raw.memory;
    if (!isRecord(memoryRaw)) fail('字段 "memory" 必须是对象');
    if (memoryRaw.maxLines !== undefined) {
      if (
        typeof memoryRaw.maxLines !== 'number' ||
        !Number.isFinite(memoryRaw.maxLines) ||
        memoryRaw.maxLines <= 0
      ) {
        fail('memory.maxLines 必须是正数');
      }
      maxLines = memoryRaw.maxLines;
    }
    if (memoryRaw.maxBytes !== undefined) {
      if (
        typeof memoryRaw.maxBytes !== 'number' ||
        !Number.isFinite(memoryRaw.maxBytes) ||
        memoryRaw.maxBytes <= 0
      ) {
        fail('memory.maxBytes 必须是正数');
      }
      maxBytes = memoryRaw.maxBytes;
    }
  }

  return {
    globalDir,
    ...(projectRoot !== undefined ? { projectRoot } : {}),
    projectSubdir,
    auditFile,
    memory: { maxLines, maxBytes },
  };
}

/**
 * 读取配置：永不抛出。文件缺失视为零配置（使用默认值）；
 * 非法 JSON 或校验失败返回 configured=false 与中文原因（不含任何取值）。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): MemoryMcpConfig {
  const configPath = resolveConfigPath(env);
  const fallback: MemoryMcpConfig = { configured: true, configPath, ...defaultSettings() };
  if (!existsSync(configPath)) return fallback;

  let text: string;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return {
      ...fallback,
      configured: false,
      error: `无法读取配置文件 ${configPath}（${code ?? '读取失败'}）`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(text));
  } catch {
    return { ...fallback, configured: false, error: `配置文件不是合法 JSON：${configPath}` };
  }

  try {
    const validated = validateSettings(parsed);
    return { configured: true, configPath, ...validated };
  } catch (err) {
    return {
      ...fallback,
      configured: false,
      error: err instanceof Error ? err.message : '配置校验失败',
    };
  }
}
