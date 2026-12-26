import { existsSync, readFileSync, statSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MailAccountConfig } from '../core/config.js';
import { expandHome } from '../core/paths.js';
import { readAuthCodeSafe } from '../mail/secret.js';
import type { ToolCtx, ToolDef, ToolResult } from './types.js';

/** 记忆常驻索引层硬上限（D10 / E2 / E8）：行数 / 字节数 / 条目数。 */
export const MEMORY_INDEX_LIMITS = { lines: 200, bytes: 25 * 1024, entries: 100 } as const;

/**
 * 生效限额：默认用硬上限，可被 `config.memory` 的 maxLines / maxBytes / maxEntries 覆盖。
 * 与记忆域（src/memory）保持同一口径，避免 status() 与 memory_* 报出互相矛盾的限额。
 */
export function resolveMemoryLimits(memory?: {
  maxLines?: number;
  maxBytes?: number;
  maxEntries?: number;
}): { lines: number; bytes: number; entries: number } {
  return {
    lines: memory?.maxLines ?? MEMORY_INDEX_LIMITS.lines,
    bytes: memory?.maxBytes ?? MEMORY_INDEX_LIMITS.bytes,
    entries: memory?.maxEntries ?? MEMORY_INDEX_LIMITS.entries,
  };
}

type TokenHealth = 'ok' | 'missing' | 'refresh_failed' | 'invalid';
type SyncState = '未同步' | '已同步' | '已建索引（未读取游标明细）';

interface AccountStatus {
  id: string;
  provider: string;
  credentialRef: 'file' | 'env' | 'none';
  tokenHealth: TokenHealth;
  syncState: SyncState;
  lastSyncAt: string | null;
  cursorPresent: boolean | null;
}

interface MemoryIndexMetrics {
  indexPath: string | null;
  exists: boolean;
  lines: number;
  bytes: number;
  entries: number;
  limits: { lines: number; bytes: number; entries: number };
  withinLimits: boolean;
  over: { lines: boolean; bytes: boolean; entries: boolean };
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
  config: { path: string; error?: string };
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

function safeStatSize(filePath: string): number {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

function countLines(content: string): number {
  if (content === '') return 0;
  const parts = content.split(/\r?\n/);
  return content.endsWith('\n') ? parts.length - 1 : parts.length;
}

/** 常驻索引条目数：统计 Markdown 列表项 / 编号项行（INDEX.md 的索引条目形态）。 */
function countEntries(content: string): number {
  let count = 0;
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*(?:[-*+]|\d+[.)])\s+\S/.test(line)) count += 1;
  }
  return count;
}

function readMemoryMetrics(
  indexPath: string | null,
  limits: { lines: number; bytes: number; entries: number },
): MemoryIndexMetrics {
  const empty: MemoryIndexMetrics = {
    indexPath,
    exists: false,
    lines: 0,
    bytes: 0,
    entries: 0,
    limits,
    withinLimits: true,
    over: { lines: false, bytes: false, entries: false },
  };
  if (!indexPath || !existsSync(indexPath)) return empty;

  try {
    const content = readFileSync(indexPath, 'utf8');
    const bytes = safeStatSize(indexPath);
    const lines = countLines(content);
    const entries = countEntries(content);
    const over = {
      lines: lines > limits.lines,
      bytes: bytes > limits.bytes,
      entries: entries > limits.entries,
    };
    return {
      indexPath,
      exists: true,
      lines,
      bytes,
      entries,
      limits,
      withinLimits: !over.lines && !over.bytes && !over.entries,
      over,
    };
  } catch {
    return { ...empty, exists: true };
  }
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

  const accounts: AccountStatus[] = config.configured
    ? config.accounts.map((account) => {
        const refType = account.secretRef ? account.secretRef.type : 'none';
        const row = syncStates?.get(account.id) ?? null;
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
        };
      })
    : [];

  const memoryLimits = resolveMemoryLimits(config.memory);
  const globalMemory = readMemoryMetrics(join(paths.home.memory, 'INDEX.md'), memoryLimits);
  const projectMemory = readMemoryMetrics(
    archive ? join(archive.memory, 'INDEX.md') : null,
    memoryLimits,
  );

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
  }
  if (globalMemory.exists && !globalMemory.withinLimits) {
    pendingIssues.push('全局记忆常驻索引超过上限（行 / 字节 / 条目），请整理压缩');
  }
  if (projectMemory.exists && !projectMemory.withinLimits) {
    pendingIssues.push('项目记忆常驻索引超过上限（行 / 字节 / 条目），请整理压缩');
  }

  const summary: StatusSummary = {
    configured: config.configured,
    config: config.error ? { path: config.configPath, error: guard.redact(config.error) } : { path: config.configPath },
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
  '返回行政助手当前状态短摘要：配置是否就绪（已配置 / 未配置）、归档根目录与各子目录是否存在、磁盘可用空间、各邮箱账号上次同步时间/游标是否存在、token 健康状态（ok / missing / refresh_failed 等状态字）、全局与项目记忆索引计量、未决问题列表。',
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
