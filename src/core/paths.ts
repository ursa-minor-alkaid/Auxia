import { existsSync, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { AppConfig } from './config.js';

/** 展开路径开头的 `~`；相对路径按当前工作目录解析。 */
export function expandHome(input: string, homeDir: string = homedir()): string {
  const p = input.trim();
  if (p === '~') return homeDir;
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homeDir, p.slice(2));
  return isAbsolute(p) ? p : resolve(p);
}

/** 全局配置与凭据引用所在目录：默认 `~/.admin-assistant`，可用 AA_HOME 覆盖（主要供测试隔离）。 */
export function resolveAppHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AA_HOME?.trim();
  if (override) return expandHome(override);
  return join(homedir(), '.admin-assistant');
}

export interface HomePaths {
  /** `~/.admin-assistant`（或其 AA_HOME 覆盖值） */
  root: string;
  configFile: string;
  auditLog: string;
  tokens: string;
}

export interface ArchivePaths {
  root: string;
  mail: string;
  mailIndexDb: string;
  wechat: string;
  wechatRaw: string;
  wechatDerived: string;
  wechatDerivedNotes: string;
  qq: string;
  qqRaw: string;
  qqDerived: string;
  qqDerivedNotes: string;
}

export interface EnsureDirsResult {
  created: string[];
  existing: string[];
  failed: Array<{ path: string; error: string }>;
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

export interface Paths {
  home: HomePaths;
  /** 未配置（缺少 inboxProjectRoot）时为 null */
  archive: ArchivePaths | null;
  /** 按需创建目录；只创建目录，不创建 config.json / audit.log 文件内容。 */
  ensure(): Promise<EnsureDirsResult>;
}

export function createPaths(config: AppConfig, env: NodeJS.ProcessEnv = process.env): Paths {
  const homeRoot = resolveAppHome(env);
  const home: HomePaths = {
    root: homeRoot,
    configFile: config.configPath,
    auditLog: join(homeRoot, 'audit.log'),
    tokens: join(homeRoot, 'tokens'),
  };

  let archive: ArchivePaths | null = null;
  if (config.configured && config.inboxProjectRoot.trim() !== '') {
    const root = join(expandHome(config.inboxProjectRoot), 'resources', '文档汇总');
    const wechat = join(root, 'wechat');
    const qq = join(root, 'qq');
    archive = {
      root,
      mail: join(root, 'mail'),
      mailIndexDb: join(root, 'mail', 'index.db'),
      wechat,
      wechatRaw: join(wechat, 'raw'),
      wechatDerived: join(wechat, 'derived'),
      wechatDerivedNotes: join(wechat, 'derived', 'notes'),
      qq,
      qqRaw: join(qq, 'raw'),
      qqDerived: join(qq, 'derived'),
      qqDerivedNotes: join(qq, 'derived', 'notes'),
    };
  }

  async function ensure(): Promise<EnsureDirsResult> {
    const targets: string[] = [home.tokens];
    if (archive) {
      targets.push(
        archive.root,
        archive.mail,
        archive.wechat,
        archive.wechatRaw,
        archive.wechatDerived,
        archive.wechatDerivedNotes,
        archive.qq,
        archive.qqRaw,
        archive.qqDerived,
        archive.qqDerivedNotes,
      );
    }
    const created: string[] = [];
    const existing: string[] = [];
    const failed: Array<{ path: string; error: string }> = [];
    for (const dir of targets) {
      const had = existsSync(dir);
      try {
        await mkdir(dir, { recursive: true });
        (had ? existing : created).push(dir);
      } catch (err) {
        failed.push({ path: dir, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { created, existing, failed };
  }

  return { home, archive, ensure };
}
