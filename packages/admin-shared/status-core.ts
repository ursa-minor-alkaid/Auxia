import { existsSync, statfsSync } from 'node:fs';
import type { ConfigState } from './config-file.js';
import type { ArchiveDomain, ArchivePaths, MailRootSource, Paths } from './paths.js';

/** status 配置块：只报路径与加载状态，绝不回传配置取值。 */
export interface StatusConfigBlock {
  path: string;
  error?: string;
  /** 最近一次成功加载配置的时间（ISO 8601） */
  loaded_at: string;
  /** 配置文件的修改时间（ISO 8601；文件不存在时为 null） */
  mtime: string | null;
  /** 最近一次重载失败的原因（中文）；成功或未失败时为 null */
  reload_error: string | null;
}

export interface DiskStatus {
  path: string;
  freeBytes: number;
  totalBytes: number;
  freeGB: number;
  totalGB: number;
}

/** status 的共享基础块；各域段落（邮箱 / IM）在调用方追加。 */
export interface StatusCore {
  configured: boolean;
  config: StatusConfigBlock;
  archive: { root: string } | null;
  /** 邮箱域（domains 含 mail 且已配置时）：邮件根路径与来源（config = 全局 mailArchiveRoot / legacy = 旧项目内根） */
  mail: { root: string; source: MailRootSource } | null;
  createdDirs: string[];
  failedDirs: Array<{ path: string; error: string }>;
  disk: DiskStatus | null;
  /** 通用未决问题：未配置提示与不可用目录；域问题与重载错误由 aggregatePendingIssues 追加。 */
  coreIssues: string[];
}

export interface StatusConfigLike {
  configured: boolean;
  configPath: string;
  error?: string;
}

export interface StatusGuardLike {
  redact(input: unknown): string;
}

export interface StatusCoreContext {
  config: StatusConfigLike;
  paths: Paths;
  configState: ConfigState;
  guard: StatusGuardLike;
}

/** 归档目录存在性检查：按 key → path 列表返回同名布尔映射。 */
export function checkDirs(entries: ReadonlyArray<readonly [string, string]>): Record<string, boolean> {
  const dirs: Record<string, boolean> = {};
  for (const [key, target] of entries) dirs[key] = existsSync(target);
  return dirs;
}

/** 读取目标路径所在磁盘可用空间；失败返回 null。 */
export function diskStatus(target: string): DiskStatus | null {
  try {
    const stats = statfsSync(target);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);
    return {
      path: target,
      freeBytes,
      totalBytes,
      freeGB: Math.round((freeBytes / 1024 ** 3) * 100) / 100,
      totalGB: Math.round((totalBytes / 1024 ** 3) * 100) / 100,
    };
  } catch {
    return null;
  }
}

/** 构造 status 配置块（error / reload_error 统一脱敏）。 */
export function buildConfigStatusBlock(
  config: StatusConfigLike,
  configState: ConfigState,
  guard: StatusGuardLike,
): StatusConfigBlock {
  return {
    path: config.configPath,
    ...(config.error ? { error: guard.redact(config.error) } : {}),
    loaded_at: configState.loadedAt,
    mtime: configState.mtimeMs === null ? null : new Date(configState.mtimeMs).toISOString(),
    reload_error: configState.reloadError === null ? null : guard.redact(configState.reloadError),
  };
}

/** 聚合未决问题：通用问题 → 各域问题 → 配置重载失败（保持既有顺序）。 */
export function aggregatePendingIssues(input: {
  coreIssues: readonly string[];
  domainIssues?: readonly string[];
  reloadError: string | null;
  redact: (input: unknown) => string;
}): string[] {
  const issues: string[] = [...input.coreIssues, ...(input.domainIssues ?? [])];
  if (input.reloadError) {
    issues.push(`配置重载失败（沿用上次有效配置）：${input.redact(input.reloadError)}`);
  }
  return issues;
}

/**
 * 按域 ensure 并构造共享 status 基础块：
 * - 配置块、归档根、磁盘可用空间、按需创建目录结果；
 * - 通用未决问题（未配置提示 + 目录不可用）；
 * - 归档子目录存在性与各域指标由调用方追加。
 */
export async function buildStatusCore(
  ctx: StatusCoreContext,
  domains: readonly ArchiveDomain[] = ['mail', 'im'],
): Promise<StatusCore> {
  const ensured = await ctx.paths.ensure(domains);
  const archive: ArchivePaths | null = ctx.paths.archive;
  const wantsMail = domains.includes('mail');
  const wantsIm = domains.includes('im');
  const coreIssues: string[] = [];
  if (!ctx.config.configured) {
    coreIssues.push(ctx.config.error ?? '未配置（缺少 config.json）');
  }
  for (const failed of ensured.failed) {
    coreIssues.push(`目录不可用：${failed.path}（${failed.error}）`);
  }
  // 磁盘统计按邮件根（邮箱域）/ 共享归档根（IM 域）；目标目录尚未创建时退回到最近的已存在目录。
  const diskTarget = archive ? (wantsMail && !wantsIm ? archive.mail : archive.root) : ctx.paths.home.root;
  const disk = diskStatus(diskTarget) ?? diskStatus(archive ? archive.root : ctx.paths.home.root) ?? diskStatus(ctx.paths.home.root);
  return {
    configured: ctx.config.configured,
    config: buildConfigStatusBlock(ctx.config, ctx.configState, ctx.guard),
    archive: archive ? { root: archive.root } : null,
    mail: archive && wantsMail ? { root: archive.mail, source: archive.mailSource } : null,
    createdDirs: ensured.created,
    failedDirs: ensured.failed,
    disk,
    coreIssues,
  };
}
