import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { MailAccountConfig } from '../core/config.js';
import { expandHome } from '../core/paths.js';
import type { ArchivePaths } from '../core/paths.js';
import { archiveStatePath, readArchiveState } from '../core/archive/state.js';
import type { ArchivePlatform } from '../core/archive/state.js';
import { readAuthCodeSafe, resolveTokenPath } from '../mail/secret.js';
import {
  aggregatePendingIssues,
  buildStatusCore,
  checkDirs,
} from '../../packages/admin-shared/status-core.js';
import type { DiskStatus, StatusConfigBlock } from '../../packages/admin-shared/status-core.js';
import type { ToolCtx, ToolDef, ToolResult } from './types.js';

type TokenHealth = 'ok' | 'missing' | 'refresh_failed' | 'invalid';
type SyncState = '未同步' | '已同步' | '已建索引（未读取游标明细）';

interface AccountIncompleteSync {
  mode: string;
  processed: number;
  startedAt: string;
  updatedAt: string;
}

interface AccountStatus {
  id: string;
  provider: string;
  credentialRef: 'file' | 'env' | 'none';
  tokenHealth: TokenHealth;
  syncState: SyncState;
  lastSyncAt: string | null;
  cursorPresent: boolean | null;
  /** 该账号是否有未完成的同步（预算用尽 / 取消后保留的续传进度） */
  incompleteSync: AccountIncompleteSync | null;
}

interface StatusSummary {
  configured: boolean;
  config: StatusConfigBlock;
  archive: {
    root: string;
    dirs: Record<string, boolean>;
  } | null;
  createdDirs: string[];
  failedDirs: Array<{ path: string; error: string }>;
  disk: DiskStatus | null;
  mailIndex: { path: string | null; exists: boolean };
  accounts: AccountStatus[];
  pendingIssues: string[];
}

/**
 * 凭据健康只报状态字，绝不读取或回传凭据值。
 * 续期失败的约定标记：token 文件同级的 `<path>.refresh_failed` 文件，
 * 或 token JSON 内 status/refresh_failed 字段（只读取这些状态字段）。
 */
function tokenHealth(account: MailAccountConfig, env: NodeJS.ProcessEnv, ctx: ToolCtx): TokenHealth {
  const ref = account.secretRef;
  let filePath: string;
  if (!ref) {
    // m365 不要求 secretRef：默认令牌文件为 ~/.admin-assistant/tokens/<accountId>.json。
    if (account.provider !== 'm365') return 'missing';
    filePath = resolveTokenPath(ctx, account);
  } else if (ref.type === 'env') {
    const value = env[ref.name];
    if (typeof value !== 'string' || value.trim() === '') return 'missing';
    if (account.provider === 'imap') {
      return readAuthCodeSafe(account, env).kind === 'ok' ? 'ok' : 'invalid';
    }
    return 'ok';
  } else {
    filePath = expandHome(ref.path);
  }

  if (existsSync(`${filePath}.refresh_failed`)) return 'refresh_failed';
  if (!existsSync(filePath)) return 'missing';
  if (account.provider === 'imap') {
    const read = readAuthCodeSafe(account, env);
    const raw = read.kind === 'missing' ? '' : (read.raw ?? '');
    if (raw.trim().startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const flags = parsed as Record<string, unknown>;
          if (
            flags.refresh_failed === true ||
            flags.refreshFailed === true ||
            flags.status === 'refresh_failed' ||
            flags.status === 'error'
          ) {
            return 'refresh_failed';
          }
        }
      } catch {
        // 不是合法 JSON 时按纯文本授权码处理
      }
    }
    if (read.kind === 'ok') return 'ok';
    return read.kind === 'missing' ? 'missing' : 'invalid';
  }
  try {
    const text = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      const flags = parsed as Record<string, unknown>;
      if (
        flags.refresh_failed === true ||
        flags.refreshFailed === true ||
        flags.status === 'refresh_failed' ||
        flags.status === 'error'
      ) {
        return 'refresh_failed';
      }
    }
    return 'ok';
  } catch {
    return 'invalid';
  }
}

interface SyncStateRow {
  lastSyncAt: string | null;
  cursorPresent: boolean;
}

/**
 * 只读读取各账号的同步状态（上次同步时间 + 游标是否存在）。
 * 只报"有没有游标"，绝不回传游标内容；库不存在 / 表不存在 / 损坏时返回 null，由调用方降级。
 */
function readSyncStates(dbPath: string | null): Map<string, SyncStateRow> | null {
  if (!dbPath || !existsSync(dbPath)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare('SELECT account, cursor_json, last_sync_at FROM sync_state')
      .all() as Array<{ account?: unknown; cursor_json?: unknown; last_sync_at?: unknown }>;
    const states = new Map<string, SyncStateRow>();
    for (const row of rows) {
      const account = typeof row.account === 'string' ? row.account : null;
      if (!account) continue;
      const cursor = typeof row.cursor_json === 'string' && row.cursor_json.trim() !== '' ? row.cursor_json : null;
      const lastSyncAt =
        typeof row.last_sync_at === 'string' && row.last_sync_at.trim() !== '' ? row.last_sync_at : null;
      states.set(account, { lastSyncAt, cursorPresent: cursor !== null });
    }
    return states;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // 关闭失败不影响状态摘要
    }
  }
}

interface SyncProgressRow {
  mode: string;
  processed: number;
  startedAt: string;
  updatedAt: string;
}

/** 只读读取未完成同步进度（mode / 已处理数 / 开始时间），不返回 provider 续传状态内容。 */
function readSyncProgress(dbPath: string | null): Map<string, SyncProgressRow> | null {
  if (!dbPath || !existsSync(dbPath)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare('SELECT account, mode, processed, started_at, updated_at FROM sync_progress')
      .all() as Array<{
      account?: unknown;
      mode?: unknown;
      processed?: unknown;
      started_at?: unknown;
      updated_at?: unknown;
    }>;
    const progress = new Map<string, SyncProgressRow>();
    for (const row of rows) {
      const account = typeof row.account === 'string' ? row.account : null;
      if (!account) continue;
      const processed = typeof row.processed === 'number' && Number.isFinite(row.processed) ? row.processed : Number(row.processed);
      progress.set(account, {
        mode: typeof row.mode === 'string' ? row.mode : '',
        processed: Number.isFinite(processed) ? processed : 0,
        startedAt: typeof row.started_at === 'string' ? row.started_at : '',
        updatedAt: typeof row.updated_at === 'string' ? row.updated_at : '',
      });
    }
    return progress;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // 关闭失败不影响状态摘要
    }
  }
}

interface MailStatusSection {
  dirs: Record<string, boolean>;
  mailIndex: { path: string | null; exists: boolean };
  accounts: AccountStatus[];
  pendingIssues: string[];
}

/** 邮箱域段落：mail 目录、索引库、各账号 token 健康与同步状态。 */
function buildMailStatusSection(ctx: ToolCtx, archive: ArchivePaths | null): MailStatusSection {
  const { config } = ctx;
  const dirs = archive ? checkDirs([['mail', archive.mail]]) : {};

  const mailIndexPath = archive ? archive.mailIndexDb : null;
  const mailIndexExists = mailIndexPath !== null && existsSync(mailIndexPath);

  const syncStates = mailIndexExists ? readSyncStates(mailIndexPath) : null;
  const syncProgress = mailIndexExists ? readSyncProgress(mailIndexPath) : null;

  const accounts: AccountStatus[] = config.configured
    ? config.accounts.map((account) => {
        const refType = account.secretRef
          ? account.secretRef.type
          : account.provider === 'm365'
            ? 'file'
            : 'none';
        const row = syncStates?.get(account.id) ?? null;
        const progress = syncProgress?.get(account.id) ?? null;
        const syncState: SyncState = !mailIndexExists
          ? '未同步'
          : syncStates === null
            ? '已建索引（未读取游标明细）'
            : row
              ? '已同步'
              : '未同步';
        return {
          id: account.id,
          provider: account.provider,
          credentialRef: refType,
          tokenHealth: tokenHealth(account, process.env, ctx),
          syncState,
          lastSyncAt: row?.lastSyncAt ?? null,
          cursorPresent: !mailIndexExists ? false : syncStates === null ? null : (row?.cursorPresent ?? false),
          incompleteSync: progress
            ? {
                mode: progress.mode,
                processed: progress.processed,
                startedAt: progress.startedAt,
                updatedAt: progress.updatedAt,
              }
            : null,
        };
      })
    : [];

  const pendingIssues: string[] = [];
  for (const account of accounts) {
    if (account.tokenHealth === 'missing') {
      pendingIssues.push(`账号 ${account.id} 凭据缺失（missing）`);
    } else if (account.tokenHealth === 'refresh_failed') {
      pendingIssues.push(`账号 ${account.id} 凭据续期失败（refresh_failed），需要重新授权`);
    } else if (account.tokenHealth === 'invalid') {
      pendingIssues.push(`账号 ${account.id} 凭据文件无法解析（invalid），需要重新授权`);
    }
    if (account.syncState === '未同步') {
      pendingIssues.push(`账号 ${account.id} 尚未同步（未同步）`);
    }
    if (account.incompleteSync) {
      pendingIssues.push(
        `账号 ${account.id} 有未完成的同步（mode=${account.incompleteSync.mode}，已处理 ${account.incompleteSync.processed} 封），请再次调用 mail_sync 继续`,
      );
    }
  }

  return { dirs, mailIndex: { path: mailIndexPath, exists: mailIndexExists }, accounts, pendingIssues };
}

interface BaselineStatus {
  path: string;
  exists: boolean;
  valid: boolean;
  firstArchiveAt: string | null;
}

/** 读取首次归档基线状态（只报存在 / 是否合法 / 首次归档时间，不返回状态文件内容）。 */
function readBaselineStatus(archiveRoot: string, platform: ArchivePlatform): BaselineStatus {
  const path = archiveStatePath(archiveRoot, platform);
  if (!existsSync(path)) return { path, exists: false, valid: false, firstArchiveAt: null };
  try {
    const state = readArchiveState(archiveRoot, platform);
    return {
      path,
      exists: true,
      valid: state !== null,
      firstArchiveAt: state !== null ? state.firstArchiveAt : null,
    };
  } catch {
    return { path, exists: true, valid: false, firstArchiveAt: null };
  }
}

interface ImStatusSection {
  dirs: Record<string, boolean>;
  baseline: { wechat: BaselineStatus; qq: BaselineStatus } | null;
  pendingIssues: string[];
}

/** IM 域段落：wechat / qq 归档目录存在性与首次归档基线状态。 */
function buildImStatusSection(archive: ArchivePaths | null): ImStatusSection {
  if (!archive) return { dirs: {}, baseline: null, pendingIssues: [] };
  const dirs = checkDirs([
    ['wechat/raw', archive.wechatRaw],
    ['wechat/derived', archive.wechatDerived],
    ['wechat/derived/notes', archive.wechatDerivedNotes],
    ['qq/raw', archive.qqRaw],
    ['qq/derived', archive.qqDerived],
    ['qq/derived/notes', archive.qqDerivedNotes],
  ]);
  const baseline = {
    wechat: readBaselineStatus(archive.root, 'wechat'),
    qq: readBaselineStatus(archive.root, 'qq'),
  };
  return { dirs, baseline, pendingIssues: [] };
}

async function buildStatus(ctx: ToolCtx): Promise<StatusSummary> {
  const { paths, guard } = ctx;
  const core = await buildStatusCore(ctx, ['mail', 'im']);
  const archive = paths.archive;
  const mail = buildMailStatusSection(ctx, archive);
  const im = buildImStatusSection(archive);
  const dirs = { ...mail.dirs, ...im.dirs };
  const pendingIssues = aggregatePendingIssues({
    coreIssues: core.coreIssues,
    domainIssues: [...mail.pendingIssues, ...im.pendingIssues],
    reloadError: ctx.configState.reloadError,
    redact: (input) => guard.redact(input),
  });
  return {
    configured: core.configured,
    config: core.config,
    archive: core.archive ? { root: core.archive.root, dirs } : null,
    createdDirs: core.createdDirs,
    failedDirs: core.failedDirs,
    disk: core.disk,
    mailIndex: mail.mailIndex,
    accounts: mail.accounts,
    pendingIssues,
  };
}

const STATUS_DESCRIPTION = [
  '返回行政助手当前状态短摘要：配置是否就绪（已配置 / 未配置）、配置加载时间与最近一次重载失败原因、归档根目录与各子目录是否存在、磁盘可用空间、各邮箱账号上次同步时间/游标是否存在、token 健康状态（ok / missing / refresh_failed 等状态字）、未决问题列表。',
  '配置热加载：每次工具调用前按配置文件修改时间与大小检查，改配置后无需重启即可生效；新配置无效时沿用上次有效配置，并在 config.reload_error 报告原因（config 内带 loaded_at / mtime / reload_error）。',
  '边界：只返回路径与状态字，绝不返回密码、token、授权码、会话密钥等任何凭据值；不触发取密、提交表单或发送消息。',
].join('\n');

export function registerStatusTools(ctx: ToolCtx): ToolDef[] {
  return [
    {
      name: 'status',
      description: STATUS_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      handler: async (): Promise<ToolResult> => {
        try {
          const summary = await buildStatus(ctx);
          return ctx.guard.sanitize({
            content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
          });
        } catch (err) {
          const message = ctx.guard.redact(err instanceof Error ? err.message : String(err));
          return {
            content: [{ type: 'text', text: `status 调用失败：${message}` }],
            isError: true,
          };
        }
      },
    },
  ];
}
