import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expandHome, resolveAppHome } from './paths.js';

export { resolveAppHome };

/** 展开 AA_CONFIG 或 AA_HOME/config.json 得到配置文件路径；不校验文件是否存在。 */
export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.AA_CONFIG?.trim();
  if (raw) return expandHome(raw);
  return join(resolveAppHome(env), 'config.json');
}

/** 读取原始配置 JSON 的结果：失败时带中文原因（不含任何配置取值），永不抛出。 */
export type RawConfigReadResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * 读取并解析 config.json：文件缺失 / 不可读 / 非法 JSON 都返回中文提示，永不抛出。
 */
export function readConfigJsonFile(configPath: string): RawConfigReadResult {
  let text: string;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return {
        ok: false,
        error: `未配置：找不到配置文件 ${configPath}（请创建该文件，或通过 AA_CONFIG 指向配置文件）`,
      };
    }
    return { ok: false, error: `未配置：无法读取配置文件 ${configPath}（${code ?? '读取失败'}）` };
  }

  try {
    return { ok: true, value: JSON.parse(stripBom(text)) as unknown };
  } catch {
    return { ok: false, error: `配置文件不是合法 JSON：${configPath}` };
  }
}

export interface ConfigFileSignature {
  /** 配置文件修改时间（epoch 毫秒，取整到毫秒）；文件不存在或不可 stat 时为 null */
  mtimeMs: number | null;
  /** 配置文件字节数；文件不存在或不可 stat 时为 null */
  size: number | null;
}

/** 配置文件运行期状态：供每次工具调用前按修改时间与大小判断是否重载。 */
export interface ConfigState extends ConfigFileSignature {
  /** 最近一次成功加载并采纳配置的时间（ISO 8601） */
  loadedAt: string;
  /** 最近一次重载失败的原因（中文，不含任何配置取值）；重载成功后为 null */
  reloadError: string | null;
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
