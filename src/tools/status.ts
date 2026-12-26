import { existsSync, readFileSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MailAccountConfig } from '../core/config.js';
import { expandHome } from '../core/paths.js';
import { readAuthCodeSafe } from '../mail/secret.js';
import { emptyIndexMetrics, readIndexMetrics, resolveMemoryLimits } from '../memory/metrics.js';
import type { MemoryIndexMetrics } from '../memory/types.js';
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

interface DiskStatus {
  path: string;
  freeBytes: number;
  totalBytes: number;
  freeGB: number;
  totalGB: number;
}

interface StatusSummary {
  configured: boolean;
  config: {
    path: string;
    error?: string;
    /** 最近一次成功加载配置的时间（ISO 8601） */
    loaded_at: string;
    /** 配置文件的修改时间（ISO 8601；文件不存在时为 null） */
    mtime: string | null;
    /** 最近一次重载失败的原因（中文）；成功或未失败时为 null */
    reload_error: string | null;
  };
  archive: {
    root: string;
    dirs: Record<string, boolean>;
  } | null;
  createdDirs: string[];
  failedDirs: Array<{ path: string; error: string }>;
  disk: DiskStatus | null;
  mailIndex: { path: string | null; exists: boolean };
  accounts: AccountStatus[];
  memory: { global: MemoryIndexMetrics; project: MemoryIndexMetrics };
  pendingIssues: string[];
}

/**
 * 凭据健康只报状态字，绝不读取或回传凭据值。
 * 续期失败的约定标记：token 文件同级的 `<path>.refresh_failed` 文件，
 * 或 token JSON 内 status/refresh_failed 字段（只读取这些状态字段）。
 */
function tokenHealth(account: MailAccountConfig, env: NodeJS.ProcessEnv): TokenHealth {
  const ref = account.secretRef;
  if (!ref) return 'missing';
  if (ref.type === 'env') {
    const value = env[ref.name];
    if (typeof value !== 'string' || value.trim() === '') return 'missing';
    if (account.provider === 'imap') {
      return readAuthCodeSafe(account, env).kind === 'ok' ? 'ok' : 'invalid';
    }
    return 'ok';
  }

  const filePath = expandHome(ref.path);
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

function diskStatus(target: string): DiskStatus | null {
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

async function buildStatus(ctx: ToolCtx): Promise<StatusSummary> {
  const { config, paths, guard } = ctx;
  const ensured = await paths.ensure();
  const archive = paths.archive;

  const dirs: Record<string, boolean> = {};
  if (archive) {
    dirs.mail = existsSync(archive.mail);
    dirs['wechat/raw'] = existsSync(archive.wechatRaw);
    dirs['wechat/derived'] = existsSync(archive.wechatDerived);
    dirs['wechat/derived/notes'] = existsSync(archive.wechatDerivedNotes);
    dirs.memory = existsSync(archive.memory);
  }

  const mailIndexPath = archive ? archive.mailIndexDb : null;
  const mailIndexExists = mailIndexPath !== null && existsSync(mailIndexPath);

  const syncStates = mailIndexExists ? readSyncStates(mailIndexPath) : null;
  const syncProgress = mailIndexExists ? readSyncProgress(mailIndexPath) : null;

  const accounts: AccountStatus[] = config.configured
    ? config.accounts.map((account) => {
        const refType = account.secretRef ? account.secretRef.type : 'none';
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
          tokenHealth: tokenHealth(account, process.env),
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

  const memoryLimits = resolveMemoryLimits(config.memory);
  const globalMemory = readIndexMetrics(join(paths.home.memory, 'INDEX.md'), memoryLimits);
  const projectMemory = archive
    ? readIndexMetrics(join(archive.memory, 'INDEX.md'), memoryLimits)
    : emptyIndexMetrics(null, memoryLimits);

  const pendingIssues: string[] = [];
  if (!config.configured) {
    pendingIssues.push(config.error ?? '未配置（缺少 config.json）');
  }
  for (const failed of ensured.failed) {
    pendingIssues.push(`目录不可用：${failed.path}（${failed.error}）`);
  }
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
  if (globalMemory.exists && !globalMemory.withinLimits) {
    pendingIssues.push('全局记忆常驻索引超过上限（行 / 字节 / 条目），请整理压缩');
  }
  if (projectMemory.exists && !projectMemory.withinLimits) {
    pendingIssues.push('项目记忆常驻索引超过上限（行 / 字节 / 条目），请整理压缩');
  }
  if (ctx.configState.reloadError) {
    pendingIssues.push(`配置重载失败（沿用上次有效配置）：${guard.redact(ctx.configState.reloadError)}`);
  }

  const summary: StatusSummary = {
    configured: config.configured,
    config: {
      path: config.configPath,
      ...(config.error ? { error: guard.redact(config.error) } : {}),
      loaded_at: ctx.configState.loadedAt,
      mtime: ctx.configState.mtimeMs === null ? null : new Date(ctx.configState.mtimeMs).toISOString(),
      reload_error: ctx.configState.reloadError === null ? null : guard.redact(ctx.configState.reloadError),
    },
    archive: archive
      ? {
          root: archive.root,
          dirs,
        }
      : null,
    createdDirs: ensured.created,
    failedDirs: ensured.failed,
    disk: diskStatus(archive ? archive.root : paths.home.root),
    mailIndex: { path: mailIndexPath, exists: mailIndexExists },
    accounts,
    memory: { global: globalMemory, project: projectMemory },
    pendingIssues,
  };
  return summary;
}

const STATUS_DESCRIPTION = [
  '返回行政助手当前状态短摘要：配置是否就绪（已配置 / 未配置）、配置加载时间与最近一次重载失败原因、归档根目录与各子目录是否存在、磁盘可用空间、各邮箱账号上次同步时间/游标是否存在、token 健康状态（ok / missing / refresh_failed 等状态字）、全局与项目记忆索引计量、未决问题列表。',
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
