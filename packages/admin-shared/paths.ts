import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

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

/** 邮件归档根来源：config = 全局配置的 mailArchiveRoot；legacy = 旧的项目内 resources/文档汇总/mail（只读回退）。 */
export type MailRootSource = 'config' | 'legacy';

export interface ArchivePaths {
  root: string;
  mail: string;
  mailIndexDb: string;
  /** 邮件根本身的来源：配置了 mailArchiveRoot 为 config，否则回退旧项目内目录为 legacy */
  mailSource: MailRootSource;
  wechat: string;
  wechatRaw: string;
  wechatDerived: string;
  wechatDerivedNotes: string;
  qq: string;
  qqRaw: string;
  qqDerived: string;
  qqDerivedNotes: string;
}

/** 归档目录域：ensure() 按域只创建该域目录，避免邮箱域触碰微信 / QQ 目录，反之亦然。 */
export type ArchiveDomain = 'mail' | 'im';

const ALL_ARCHIVE_DOMAINS: readonly ArchiveDomain[] = ['mail', 'im'];

export interface EnsureDirsResult {
  created: string[];
  existing: string[];
  failed: Array<{ path: string; error: string }>;
}

/** createPaths 所需的最小配置形状（AppConfig 与各域配置均结构兼容）。 */
export interface PathsConfigLike {
  configured: boolean;
  configPath: string;
  inboxProjectRoot: string;
  /** 邮件全局归档根（绝对路径，可选）：配置后邮件归档写到 <mailArchiveRoot>/mail。 */
  mailArchiveRoot?: string;
}

export interface Paths {
  home: HomePaths;
  /** 未配置（缺少 inboxProjectRoot）时为 null */
  archive: ArchivePaths | null;
  /** 按域创建目录；只创建目录，不创建 config.json / audit.log 文件内容。缺省创建全部域的目录。 */
  ensure(domains?: readonly ArchiveDomain[]): Promise<EnsureDirsResult>;
}

export function createPaths(config: PathsConfigLike, env: NodeJS.ProcessEnv = process.env): Paths {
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
    const configuredMailRoot =
      typeof config.mailArchiveRoot === 'string' && config.mailArchiveRoot.trim() !== ''
        ? expandHome(config.mailArchiveRoot.trim())
        : null;
    const mail = configuredMailRoot !== null ? join(configuredMailRoot, 'mail') : join(root, 'mail');
    const mailSource: MailRootSource = configuredMailRoot !== null ? 'config' : 'legacy';
    const wechat = join(root, 'wechat');
    const qq = join(root, 'qq');
    archive = {
      root,
      mail,
      mailIndexDb: join(mail, 'index.db'),
      mailSource,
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

  async function ensure(domains: readonly ArchiveDomain[] = ALL_ARCHIVE_DOMAINS): Promise<EnsureDirsResult> {
    const targets: string[] = [home.tokens];
    if (archive) {
      const wantsMail = domains.includes('mail');
      const wantsIm = domains.includes('im');
      // 共享 archive.root 只属于 IM 域；邮箱域不再顺带创建它，也不在未配置全局邮件根时创建项目内邮件目录。
      if (wantsIm) targets.push(archive.root);
      if (wantsMail && archive.mailSource === 'config') targets.push(archive.mail);
      if (wantsIm) {
        targets.push(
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
