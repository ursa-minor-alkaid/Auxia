import { existsSync } from 'node:fs';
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

/** 全局配置与记忆所在目录：默认 `~/.admin-assistant`，可用 AA_HOME 覆盖（主要供测试隔离）。 */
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
  memory: string;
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
  memory: string;
}

export interface EnsureDirsResult {
  created: string[];
  existing: string[];
  failed: Array<{ path: string; error: string }>;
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
    memory: join(homeRoot, 'memory'),
    tokens: join(homeRoot, 'tokens'),
  };

  let archive: ArchivePaths | null = null;
  if (config.configured && config.inboxProjectRoot.trim() !== '') {
    const root = join(expandHome(config.inboxProjectRoot), 'resources', '文档汇总');
    const wechat = join(root, 'wechat');
    archive = {
      root,
      mail: join(root, 'mail'),
      mailIndexDb: join(root, 'mail', 'index.db'),
      wechat,
      wechatRaw: join(wechat, 'raw'),
      wechatDerived: join(wechat, 'derived'),
      wechatDerivedNotes: join(wechat, 'derived', 'notes'),
      memory: join(root, 'memory'),
    };
  }

  async function ensure(): Promise<EnsureDirsResult> {
    const targets: string[] = [home.memory, home.tokens];
    if (archive) {
      targets.push(
        archive.root,
        archive.mail,
        archive.wechat,
        archive.wechatRaw,
        archive.wechatDerived,
        archive.wechatDerivedNotes,
        archive.memory,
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
