// mail_sync 编排：
// - search 模式（mail_sync 默认）：只向邮箱查元数据（不下载正文 / 附件、不建目录、不写库、不动游标），
//   返回元数据摘要与 archived 标记；仅写审计日志。
// - archive 模式：逐账号创建 provider、注入归档器、持久化游标、写审计、显式报告失败。
//   首次归档要先有全局归档目录（mailArchiveRoot 或 archiveDir 入参写入配置），否则返回 need_archive_dir 零副作用。
//   分批续传：每账号每次调用最多处理 maxMessages 封、整次调用不超过 SYNC_TIME_BUDGET_MS；
//   预算用尽或被取消时不写正式游标（last_result='partial'），保留 sync_progress 供用户明确要求后继续。
// 约定：游标只在该账号本轮无失败且跑完时推进；token 续期失败写 refresh_failed 标记并在结果中显式报错。
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readConfigJsonFile } from '../../packages/admin-shared/config-file.js';
import { validateMailArchiveRoot, type MailAccountConfig } from '../core/config.js';
import { writeMailArchiveRoot } from '../core/config-write.js';
import { refreshConfigIfChanged } from '../server.js';
import type { ToolCtx, ToolReq } from '../tools/types.js';
import { archiveRawMessage, UNTRUSTED_NOTICE } from './archive.js';
import { FilterError, MailToolError, ProviderHttpError, RefreshFailedError } from './errors.js';
import { MailIndex, readArchivedFlags } from './index-db.js';
import { safeFileStem } from './mime.js';
import { createProvider } from './providers/index.js';
import type { MetadataEntry, SyncBudget, SyncCheckpoint } from './providers/types.js';
import { isLegacyFullMailboxDeltaLink } from './providers/outlook.js';
import { clearRefreshFailed, markRefreshFailed, resolveTokenPath } from './secret.js';
import type {
  AccountSyncSummary,
  EffectiveSyncWindow,
  IngestResult,
  RawMailRef,
  SyncRunSummary,
  SyncWindow,
} from './types.js';
import { parseSyncWindowInput, resolveSyncWindow, type SyncMailWindowInput } from './window.js';

export const DEFAULT_SYNC_MAX_MESSAGES = 200;
export const SYNC_MAX_MESSAGES_LIMIT = 5000;
/** 整次 mail_sync 调用总时长上限（毫秒）。 */
export const SYNC_TIME_BUDGET_MS = 20_000;
export const PARTIAL_SYNC_HINT = '还有未完成的同步（存在未完成的归档），需用户明确要求后才可继续';
export const SEARCH_DEFAULT_LIMIT = 50;
export const SEARCH_MAX_LIMIT = 200;
export const ARCHIVE_IDS_MAX = 50;

function sanitizeAccountId(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, 100) : '';
}

/** 兼容旧调用 syncMail(ctx, accountId) 与新调用 syncMail(ctx, { account?, since?, lookbackDays?, until?, maxMessages?, restart? })。 */
function normalizeSyncInput(arg: unknown): { accountRaw: unknown; raw: Record<string, unknown> } {
  if (arg === undefined || arg === null) return { accountRaw: undefined, raw: {} };
  if (typeof arg === 'object' && !Array.isArray(arg)) {
    const record = arg as Record<string, unknown>;
    return { accountRaw: record.account, raw: record };
  }
  return { accountRaw: arg, raw: {} };
}

function parseMaxMessages(raw: Record<string, unknown>): number {
  const value = raw.maxMessages;
  if (value === undefined || value === null) return DEFAULT_SYNC_MAX_MESSAGES;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > SYNC_MAX_MESSAGES_LIMIT
  ) {
    throw new MailToolError(`maxMessages 必须是 1–${SYNC_MAX_MESSAGES_LIMIT} 的整数`);
  }
  return value;
}

function parseRestart(raw: Record<string, unknown>): boolean {
  const value = raw.restart;
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') throw new MailToolError('restart 必须是布尔值');
  return value;
}

/** archive 模式可选 ids：远端 ID 数组，去重，最多 ARCHIVE_IDS_MAX 个。 */
function parseRemoteIds(raw: Record<string, unknown>): string[] {
  const value = raw.ids;
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new MailToolError('ids 必须是字符串数组');
  if (value.length === 0) throw new MailToolError('ids 不能为空数组');
  if (value.length > ARCHIVE_IDS_MAX) throw new MailToolError(`ids 一次最多 ${ARCHIVE_IDS_MAX} 个`);
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new MailToolError('ids 的每一项必须是非空字符串');
    }
    const id = item.trim().slice(0, 300);
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function readOptionalSearchText(raw: Record<string, unknown>, key: 'from' | 'subject' | 'keyword'): string | undefined {
  const value = raw[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new FilterError(`${key} 必须是字符串`);
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed.slice(0, 200);
}

function parseSearchLimit(raw: Record<string, unknown>): number {
  const value = raw.limit;
  if (value === undefined || value === null) return SEARCH_DEFAULT_LIMIT;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > SEARCH_MAX_LIMIT) {
    throw new MailToolError(`limit 必须是 1–${SEARCH_MAX_LIMIT} 的整数`);
  }
  return value;
}

/**
 * 目标归档目录的增量基线（archive 模式）：
 * - index.db 存在且该账号有记录：取 messages 表该账号 MAX(date) 的日期（YYYY-MM-DD，含当日）；
 * - index.db 缺失（或该账号无记录）但存在 <account>/<YYYY-MM>/ 目录：取最大月份的 1 日；
 * - 都没有：返回 null（视为首次归档，走原有窗口规则）。
 */
export function computeArchiveBaseline(mailRoot: string, dbPath: string, accountId: string): string | null {
  if (existsSync(dbPath)) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db.prepare('SELECT MAX(date) AS max_date FROM messages WHERE account = ?').get(accountId) as
        | { max_date?: unknown }
        | undefined;
      const maxDate = row && typeof row.max_date === 'string' ? row.max_date.trim() : '';
      const dateOnly = maxDate.slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) return dateOnly;
    } catch {
      // 表缺失 / 库损坏：退回目录扫描
    } finally {
      try {
        db?.close();
      } catch {
        // 关闭失败不影响基线推算
      }
    }
  }
  try {
    const accountDir = join(mailRoot, safeFileStem(accountId));
    if (!existsSync(accountDir)) return null;
    const months = readdirSync(accountDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}$/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    const maxMonth = months[months.length - 1];
    if (maxMonth === undefined) return null;
    return `${maxMonth}-01`;
  } catch {
    return null;
  }
}

export interface NeedArchiveDirResult {
  status: 'need_archive_dir';
  message: string;
  next_step: string;
}

export type ArchiveSyncPrepare = { ok: true } | { ok: false; result: NeedArchiveDirResult };

/**
 * archive 模式的前置闸门（不联网、不写归档文件）：
 * - 带 archiveDir：校验绝对路径与危险目录 → 原子写回 config.json 的 mailArchiveRoot → 热加载生效；
 * - 未配置邮件根且未带 archiveDir：返回 need_archive_dir 结构化结果（零副作用）。
 */
export async function prepareArchiveSync(ctx: ToolCtx, arg?: unknown): Promise<ArchiveSyncPrepare> {
  if (!ctx.config.configured) {
    throw new MailToolError(`未配置：${ctx.config.error ?? '缺少 config.json'}`);
  }
  const { raw: rawInput } = normalizeSyncInput(arg);
  const archiveDirRaw = rawInput.archiveDir;
  let requestedDir: string | null = null;
  if (archiveDirRaw !== undefined && archiveDirRaw !== null) {
    const rawConfig = readConfigJsonFile(ctx.config.configPath);
    const configRoot =
      rawConfig.ok && rawConfig.value && typeof rawConfig.value === 'object' && !Array.isArray(rawConfig.value)
        ? (rawConfig.value as Record<string, unknown>)
        : null;
    const extraForbidden: string[] = [ctx.paths.home.tokens];
    if (ctx.paths.archive) {
      extraForbidden.push(
        ctx.paths.archive.wechatRaw,
        ctx.paths.archive.qqRaw,
        join(ctx.paths.archive.root, 'wechat'),
        join(ctx.paths.archive.root, 'qq'),
      );
    }
    requestedDir = validateMailArchiveRoot(archiveDirRaw, 'archiveDir', { configRoot, extraForbidden });
    const written = writeMailArchiveRoot(ctx.config.configPath, requestedDir);
    if (!written.ok) {
      throw new MailToolError(`写入归档目录配置失败：${written.error}；未执行归档`);
    }
    // 强制一次热加载，使 ctx.config / ctx.paths 原地更新为新的 mailArchiveRoot（避免 mtime/size 恰好未变）。
    if (ctx.configState) {
      ctx.configState.mtimeMs = null;
      ctx.configState.size = null;
    }
    refreshConfigIfChanged(ctx);
    const applied = typeof ctx.config.mailArchiveRoot === 'string' ? ctx.config.mailArchiveRoot.trim() : '';
    if (applied === '' || resolve(applied) !== resolve(requestedDir)) {
      throw new MailToolError('归档目录配置写入后未能生效，请检查 config.json 内容');
    }
  }
  const configured = typeof ctx.config.mailArchiveRoot === 'string' ? ctx.config.mailArchiveRoot.trim() : '';
  if (configured === '') {
    return {
      ok: false,
      result: {
        status: 'need_archive_dir',
        message:
          '归档模式需要全局归档目录，但尚未配置 mailArchiveRoot。本次未联网、未下载、未写任何归档文件，也未改动游标。',
        next_step:
          '请先向用户询问要使用的全局归档目录（绝对路径），再带 archiveDir 参数重新调用 mail_sync（mode: "archive"）；该目录会写入配置并自动沿用，之后无需再次传入。',
      },
    };
  }
  return { ok: true };
}

function toProviderWindow(window: { since: string | null; until: string | null }): SyncWindow {
  return { since: window.since, until: window.until };
}

/** 游标一致性比较（键排序后比较 JSON；null / 空对象区分）。 */
function cursorKey(cursor: Record<string, unknown> | null): string {
  if (cursor === null) return 'null';
  const keys = Object.keys(cursor).sort();
  return JSON.stringify(keys.map((key) => [key, cursor[key]]));
}

/** 旧的全邮箱 deltaLink 游标已失效：失败时不能把它原样留在库里，否则下轮仍按旧游标重试。 */
function keepCursorForFailure(
  provider: MailAccountConfig['provider'] | undefined,
  cursor: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (
    cursor &&
    provider === 'outlook' &&
    typeof cursor.deltaLink === 'string' &&
    isLegacyFullMailboxDeltaLink(cursor.deltaLink)
  ) {
    return null;
  }
  return cursor;
}

export async function syncMail(ctx: ToolCtx, arg?: unknown, req?: ToolReq): Promise<SyncRunSummary> {
  if (!ctx.config.configured) {
    throw new MailToolError(`未配置：${ctx.config.error ?? '缺少 config.json'}`);
  }
  const configuredMailRoot = typeof ctx.config.mailArchiveRoot === 'string' ? ctx.config.mailArchiveRoot.trim() : '';
  if (configuredMailRoot === '') {
    throw new MailToolError(
      '归档模式需要全局归档目录：请先向用户询问归档目录，再带 archiveDir 重新调用 mail_sync（mode: "archive"）',
    );
  }
  const archive = ctx.paths.archive;
  if (!archive) throw new MailToolError('未配置归档目录（缺少 inboxProjectRoot）');
  const ensured = await ctx.paths.ensure(['mail']);
  const mailFailed = ensured.failed.some((item) => item.path === archive.mail);
  if (mailFailed) throw new MailToolError('归档 mail 目录不可用，请检查磁盘与权限');

  const { accountRaw, raw: rawInput } = normalizeSyncInput(arg);
  const windowInput: SyncMailWindowInput = parseSyncWindowInput(rawInput);
  const maxMessages = parseMaxMessages(rawInput);
  const restart = parseRestart(rawInput);
  const ids = parseRemoteIds(rawInput);
  const now = new Date();
  const deadline = Date.now() + SYNC_TIME_BUDGET_MS;

  const accountId = accountRaw === undefined || accountRaw === null ? '' : sanitizeAccountId(accountRaw);
  let accounts: MailAccountConfig[];
  if (accountId !== '') {
    const found = ctx.config.accounts.find((account) => account.id === accountId);
    if (!found) throw new MailToolError(`账号不存在：${accountId}`);
    accounts = [found];
  } else {
    accounts = ctx.config.accounts;
  }
  const accountWindows = new Map<string, ReturnType<typeof resolveSyncWindow>>();
  for (const account of accounts) {
    // 增量基线：目标归档目录里该账号已归档到的最新日期（没有则 null，走原有窗口规则）。
    const baseline = ids.length === 0 ? computeArchiveBaseline(archive.mail, archive.mailIndexDb, account.id) : null;
    accountWindows.set(account.id, resolveSyncWindow(account, windowInput, now, baseline));
  }
  if (ids.length > 0) {
    return syncArchiveByIds(ctx, accounts, ids, accountWindows, req, deadline, archive);
  }

  const index = MailIndex.open(archive.mailIndexDb);
  const outcomes: AccountSyncSummary[] = [];
  let callProcessed = 0;
  try {
    if (restart) {
      for (const account of accounts) index.clearProgress(account.id);
    }
    for (const account of accounts) {
      const startedAt = new Date().toISOString();
      const effectiveWindow = accountWindows.get(account.id)!;
      const isOAuth = account.provider !== 'imap';
      const tokenPath = isOAuth ? resolveTokenPath(ctx, account) : '';

      const summary: AccountSyncSummary = {
        account: account.id,
        provider: account.provider,
        mode: 'failed',
        added: 0,
        skipped: 0,
        preSkipped: 0,
        skippedAttachments: 0,
        failed: 0,
        cursor_reset: false,
        window: effectiveWindow,
        completed: false,
        processed: 0,
        remaining: null,
        last_sync_at: startedAt,
      };

      // 整次调用预算已用尽 / 被取消：还没轮到的账号标为本次未处理（不碰已有进度与游标）。
      if (req?.signal?.aborted === true || Date.now() >= deadline) {
        summary.mode = 'not_processed';
        summary.completed = false;
        summary.processed = 0;
        summary.remaining = null;
        summary.incomplete_reason = 'not_processed';
        summary.last_sync_at = null;
        outcomes.push(summary);
        ctx.audit.record({
          action: 'mail_sync',
          target: account.id,
          result: 'not_processed',
          detail: '本次调用预算已用尽或已取消，未处理该账号',
        });
        continue;
      }

      const prevState = index.getCursor(account.id);
      const cursor = prevState && prevState.provider === account.provider ? prevState.cursor : null;

      // 续传校验：起始游标与库里不一致（或 provider 不同）则丢弃进度重新开始。
      let existing = index.getProgress(account.id);
      if (
        existing &&
        (existing.provider !== account.provider || cursorKey(existing.startCursor) !== cursorKey(cursor))
      ) {
        index.clearProgress(account.id);
        existing = null;
      }

      const progressStartCursor = existing ? existing.startCursor : cursor;
      const progressStartedAt = existing ? existing.startedAt : startedAt;
      const processedBefore = existing ? existing.processed : 0;
      const checkpoint: SyncCheckpoint = {
        load: () => (existing ? existing.state : null),
        processedBefore,
        save: ({ mode, state, processed }) => {
          index.setProgress({
            account: account.id,
            provider: account.provider,
            mode,
            startCursor: progressStartCursor,
            state,
            processed,
            startedAt: progressStartedAt,
            updatedAt: new Date().toISOString(),
          });
        },
      };

      let used = 0;
      const budget: SyncBudget = {
        remainingMessages: () => Math.max(0, maxMessages - used),
        remainingMs: () => Math.max(0, deadline - Date.now()),
        exhausted: () => used >= maxMessages || Date.now() >= deadline,
        usedMessages: () => used,
        tryConsume: () => {
          if (used >= maxMessages || Date.now() >= deadline) return false;
          used += 1;
          callProcessed += 1;
          if (callProcessed % 20 === 0) req?.onProgress?.(callProcessed);
          return true;
        },
        consumeFetched: () => {
          if (used >= maxMessages) return false;
          used += 1;
          callProcessed += 1;
          if (callProcessed % 20 === 0) req?.onProgress?.(callProcessed);
          return true;
        },
      };

      try {
        const provider = createProvider(ctx, account);
        const ingest = async (ref: RawMailRef): Promise<IngestResult> => {
          const result = await archiveRawMessage({
            ctx,
            index,
            account: account.id,
            provider: account.provider,
            providerId: ref.providerId,
            raw: ref.raw,
            internalDate: ref.internalDate,
          });
          if (
            ref.remoteId !== undefined &&
            ref.remoteId !== '' &&
            (result.status === 'added' || result.status === 'skipped') &&
            result.msgid !== undefined &&
            index.hasMsgid(result.msgid)
          ) {
            index.addRef(account.id, ref.remoteId, result.msgid);
          }
          return result;
        };

        const result = await provider.sync({
          account,
          cursor,
          ctx,
          ingest,
          isArchived: (remoteId) => index.hasRef(account.id, remoteId),
          window: toProviderWindow(effectiveWindow),
          budget,
          ...(req?.signal !== undefined ? { signal: req.signal } : {}),
          checkpoint,
        });
        let skipped = result.skipped;
        if (result.added === 0 && skipped === 0 && result.failed === 0 && result.preSkipped === 0) {
          skipped = index.countByAccount(account.id);
        }
        const complete = result.complete !== false;
        const processed = result.processed ?? result.checked + result.preSkipped;
        const remaining = result.remaining ?? null;
        summary.mode = result.mode;
        summary.added = result.added;
        summary.skipped = skipped;
        summary.preSkipped = result.preSkipped;
        summary.skippedAttachments = result.skippedAttachments ?? 0;
        summary.failed = result.failed;
        summary.cursor_reset = result.reset !== undefined;
        if (result.reset !== undefined) summary.reset_reason = result.reset;
        summary.completed = complete;
        summary.processed = processed;
        summary.remaining = remaining;
        if (result.partial !== undefined) summary.partial = result.partial;

        if (!complete) {
          const cancelled = Boolean(req?.signal?.aborted);
          summary.incomplete_reason = cancelled ? 'cancelled' : 'budget';
          // 中途停下：游标不动、last_result='partial'，保留 sync_progress 以便下次续传。
          index.setCursor(account.id, account.provider, cursor, startedAt, 'partial');
          ctx.audit.record({
            action: 'mail_sync',
            target: account.id,
            result: 'partial',
            detail: `mode=${result.mode} reason=${summary.incomplete_reason} added=${result.added} processed=${processed} remaining=${
              remaining === null ? 'unknown' : remaining
            } failed=${result.failed}`,
          });
        } else if (result.failed > 0) {
          summary.error = `部分邮件归档失败（${result.failed} 封），游标未推进，可重跑 mail_sync 补漏`;
          index.setCursor(
            account.id,
            account.provider,
            keepCursorForFailure(account.provider, cursor),
            startedAt,
            'partial',
          );
          index.clearProgress(account.id);
          ctx.audit.record({
            action: 'mail_sync',
            target: account.id,
            result: 'partial',
            detail: `mode=${result.mode} added=${result.added} skipped=${skipped} preSkipped=${result.preSkipped} failed=${result.failed}`,
          });
        } else {
          index.setCursor(account.id, account.provider, result.cursor, startedAt, 'ok');
          index.clearProgress(account.id);
          if (isOAuth && tokenPath !== '') clearRefreshFailed(tokenPath);
          ctx.audit.record({
            action: 'mail_sync',
            target: account.id,
            result: 'ok',
            detail: `mode=${result.mode} added=${result.added} skipped=${skipped} preSkipped=${result.preSkipped} skippedAttachments=${summary.skippedAttachments} failed=0${
              result.reset ? ` reset=${result.reset}` : ''
            }`,
          });
        }
      } catch (err) {
        const isRefresh = err instanceof RefreshFailedError;
        if (isRefresh && isOAuth && tokenPath !== '') markRefreshFailed(tokenPath);
        const message = isRefresh
          ? err.message
          : err instanceof ProviderHttpError
            ? `同步失败：${ctx.guard.redact(err.message)}`
            : ctx.guard.redact(err instanceof Error ? err.message : String(err));
        summary.error = message;
        summary.failed = 1;
        summary.mode = 'failed';
        summary.completed = false;
        summary.processed = used;
        summary.remaining = null;
        const keepCursor = prevState && prevState.provider === account.provider ? prevState.cursor : null;
        index.setCursor(
          account.id,
          account.provider,
          keepCursorForFailure(account.provider, keepCursor),
          startedAt,
          isRefresh ? 'refresh_failed' : 'failed',
        );
        ctx.audit.record({
          action: 'mail_sync',
          target: account.id,
          result: isRefresh ? 'refresh_failed' : 'failed',
          detail: message,
        });
      }

      outcomes.push(summary);
    }
  } finally {
    index.close();
  }

  const added = outcomes.reduce((sum, item) => sum + item.added, 0);
  const skipped = outcomes.reduce((sum, item) => sum + item.skipped, 0);
  const preSkipped = outcomes.reduce((sum, item) => sum + item.preSkipped, 0);
  const skippedAttachments = outcomes.reduce((sum, item) => sum + item.skippedAttachments, 0);
  const failed = outcomes.reduce((sum, item) => sum + item.failed, 0);
  const hasMore = outcomes.some((item) => item.completed === false && item.mode !== 'failed');

  return {
    accounts: outcomes,
    added,
    skipped,
    preSkipped,
    skippedAttachments,
    failed,
    hasMore,
    ...(hasMore ? { hint: PARTIAL_SYNC_HINT } : {}),
    untrusted_notice: UNTRUSTED_NOTICE,
  };
}

function describeSyncError(ctx: ToolCtx, err: unknown): string {
  if (err instanceof RefreshFailedError) return err.message;
  if (err instanceof ProviderHttpError) return `同步失败：${ctx.guard.redact(err.message)}`;
  return ctx.guard.redact(err instanceof Error ? err.message : String(err));
}

/** archive 模式 ids：直接按远端 ID 取原文归档；不枚举、不动游标与续传进度。 */
async function syncArchiveByIds(
  ctx: ToolCtx,
  accounts: MailAccountConfig[],
  ids: string[],
  accountWindows: Map<string, EffectiveSyncWindow>,
  req: ToolReq | undefined,
  deadline: number,
  archive: NonNullable<ToolCtx['paths']['archive']>,
): Promise<SyncRunSummary> {
  const index = MailIndex.open(archive.mailIndexDb);
  const outcomes: AccountSyncSummary[] = [];
  try {
    for (const account of accounts) {
      const startedAt = new Date().toISOString();
      const effectiveWindow = accountWindows.get(account.id)!;
      const isOAuth = account.provider !== 'imap';
      const tokenPath = isOAuth ? resolveTokenPath(ctx, account) : '';
      const summary: AccountSyncSummary = {
        account: account.id,
        provider: account.provider,
        mode: 'ids',
        added: 0,
        skipped: 0,
        preSkipped: 0,
        skippedAttachments: 0,
        failed: 0,
        cursor_reset: false,
        window: effectiveWindow,
        completed: true,
        processed: 0,
        remaining: 0,
        last_sync_at: startedAt,
      };
      if (req?.signal?.aborted === true || Date.now() >= deadline) {
        summary.completed = false;
        summary.remaining = ids.length;
        summary.incomplete_reason = req?.signal?.aborted === true ? 'cancelled' : 'budget';
        outcomes.push(summary);
        ctx.audit.record({
          action: 'mail_sync',
          target: account.id,
          result: 'not_processed',
          detail: 'mode=ids 本次调用预算已用尽或已取消，未处理该账号',
        });
        continue;
      }
      try {
        const provider = createProvider(ctx, account);
        if (!provider.fetchRawById) throw new MailToolError('该账号 provider 不支持按 ID 归档');
        for (let i = 0; i < ids.length; i += 1) {
          const remoteId = ids[i]!;
          const cancelled = Boolean(req?.signal?.aborted);
          if (cancelled || Date.now() >= deadline) {
            summary.completed = false;
            summary.remaining = ids.length - i;
            summary.incomplete_reason = cancelled ? 'cancelled' : 'budget';
            break;
          }
          if (index.hasRef(account.id, remoteId)) {
            summary.preSkipped += 1;
            summary.processed += 1;
            continue;
          }
          try {
            const fetched = await provider.fetchRawById!(remoteId);
            const result = await archiveRawMessage({
              ctx,
              index,
              account: account.id,
              provider: account.provider,
              providerId: `id:${remoteId}`,
              raw: fetched.raw,
              ...(fetched.internalDate !== undefined ? { internalDate: fetched.internalDate } : {}),
            });
            if (result.status === 'added') summary.added += 1;
            else if (result.status === 'skipped') summary.skipped += 1;
            else summary.failed += 1;
            if (result.skippedAttachments !== undefined && result.skippedAttachments > 0) {
              summary.skippedAttachments += result.skippedAttachments;
            }
            if (
              (result.status === 'added' || result.status === 'skipped') &&
              result.msgid !== undefined &&
              index.hasMsgid(result.msgid)
            ) {
              index.addRef(account.id, remoteId, result.msgid);
            }
          } catch (err) {
            if (err instanceof RefreshFailedError) throw err;
            summary.failed += 1;
          }
          summary.processed += 1;
        }
        if (summary.failed > 0) summary.error = `部分邮件归档失败（${summary.failed} 封）`;
        ctx.audit.record({
          action: 'mail_sync',
          target: account.id,
          result: summary.failed > 0 ? 'partial' : 'ok',
          detail: `mode=ids added=${summary.added} skipped=${summary.skipped} preSkipped=${summary.preSkipped} skippedAttachments=${summary.skippedAttachments} failed=${summary.failed} processed=${summary.processed}${
            summary.completed ? '' : ` reason=${summary.incomplete_reason ?? 'budget'}`
          }`,
        });
      } catch (err) {
        const isRefresh = err instanceof RefreshFailedError;
        if (isRefresh && isOAuth && tokenPath !== '') markRefreshFailed(tokenPath);
        summary.error = describeSyncError(ctx, err);
        summary.failed = Math.max(summary.failed, 1);
        summary.mode = 'failed';
        summary.completed = false;
        summary.remaining = null;
        ctx.audit.record({
          action: 'mail_sync',
          target: account.id,
          result: isRefresh ? 'refresh_failed' : 'failed',
          detail: summary.error,
        });
      }
      outcomes.push(summary);
    }
  } finally {
    index.close();
  }
  const added = outcomes.reduce((sum, item) => sum + item.added, 0);
  const skipped = outcomes.reduce((sum, item) => sum + item.skipped, 0);
  const preSkipped = outcomes.reduce((sum, item) => sum + item.preSkipped, 0);
  const skippedAttachments = outcomes.reduce((sum, item) => sum + item.skippedAttachments, 0);
  const failed = outcomes.reduce((sum, item) => sum + item.failed, 0);
  const hasMore = outcomes.some((item) => item.completed === false && item.mode !== 'failed');
  return {
    accounts: outcomes,
    added,
    skipped,
    preSkipped,
    skippedAttachments,
    failed,
    hasMore,
    ...(hasMore ? { hint: PARTIAL_SYNC_HINT } : {}),
    untrusted_notice: UNTRUSTED_NOTICE,
  };
}

export interface MailMetadataSearchEntry extends MetadataEntry {
  account: string;
  provider: MailAccountConfig['provider'];
  /** 目标归档目录的本地索引是否已有该邮件（只读判定，不写库） */
  archived: boolean;
}

export interface MailMetadataAccountSearch {
  account: string;
  provider: MailAccountConfig['provider'];
  window: EffectiveSyncWindow;
  returned: number;
  truncated: boolean;
  error?: string;
}

export interface MailMetadataSearchResult {
  mode: 'search';
  accounts: MailMetadataAccountSearch[];
  entries: MailMetadataSearchEntry[];
  returned: number;
  truncated: boolean;
  /** 调用级生效窗口（调用参数 > 默认 105 天）；每账号细分窗口见 accounts[i].window */
  window: EffectiveSyncWindow;
  untrusted_notice: string;
}

/**
 * mail_sync search 模式：只按用户给的条件向邮箱查元数据。
 * 红线：不下载正文与附件、不创建归档目录、不写 index.db / sync_state / sync_progress、不动游标（只写审计日志）。
 */
export async function searchMailMetadata(
  ctx: ToolCtx,
  arg?: unknown,
  req?: ToolReq,
): Promise<MailMetadataSearchResult> {
  if (!ctx.config.configured) {
    throw new MailToolError(`未配置：${ctx.config.error ?? '缺少 config.json'}`);
  }
  const { accountRaw, raw: rawInput } = normalizeSyncInput(arg);
  const windowInput: SyncMailWindowInput = parseSyncWindowInput(rawInput);
  const since = windowInput.since;
  const until = windowInput.until;
  const from = readOptionalSearchText(rawInput, 'from');
  const subject = readOptionalSearchText(rawInput, 'subject');
  const keyword = readOptionalSearchText(rawInput, 'keyword');
  const limit = parseSearchLimit(rawInput);
  const now = new Date();
  const deadline = Date.now() + SYNC_TIME_BUDGET_MS;

  const accountId = accountRaw === undefined || accountRaw === null ? '' : sanitizeAccountId(accountRaw);
  let accounts: MailAccountConfig[];
  if (accountId !== '') {
    const found = ctx.config.accounts.find((account) => account.id === accountId);
    if (!found) throw new MailToolError(`账号不存在：${accountId}`);
    accounts = [found];
  } else {
    accounts = ctx.config.accounts;
  }

  const callWindowInput: SyncMailWindowInput = {
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
  };
  const defaultWindowAccount = { id: '', provider: 'gmail' } as unknown as MailAccountConfig;
  const topWindow = resolveSyncWindow(defaultWindowAccount, callWindowInput, now);
  const indexDbPath = ctx.paths.archive?.mailIndexDb ?? null;
  const entries: MailMetadataSearchEntry[] = [];
  const accountResults: MailMetadataAccountSearch[] = [];

  for (const account of accounts) {
    const accountWindow = resolveSyncWindow(account, callWindowInput, now);
    const item: MailMetadataAccountSearch = {
      account: account.id,
      provider: account.provider,
      window: accountWindow,
      returned: 0,
      truncated: false,
    };
    try {
      const provider = createProvider(ctx, account);
      if (!provider.searchMetadata) throw new MailToolError('该账号 provider 不支持元数据检索');
      const page = await provider.searchMetadata!({
        account,
        ctx,
        query: {
          ...(accountWindow.since !== null ? { since: accountWindow.since } : {}),
          ...(accountWindow.until !== null ? { until: accountWindow.until } : {}),
          ...(from !== undefined ? { from } : {}),
          ...(subject !== undefined ? { subject } : {}),
          ...(keyword !== undefined ? { keyword } : {}),
          limit,
        },
        ...(req?.signal !== undefined ? { signal: req.signal } : {}),
        deadline,
      });
      const archivedFlags = readArchivedFlags(
        indexDbPath,
        account.id,
        page.entries.map((entry) => entry.remoteId),
      );
      for (const entry of page.entries) {
        entries.push({
          account: account.id,
          provider: account.provider,
          ...entry,
          archived: archivedFlags.has(entry.remoteId),
        });
      }
      item.returned = page.entries.length;
      item.truncated = page.truncated;
    } catch (err) {
      item.error = ctx.guard.redact(err instanceof Error ? err.message : String(err));
    }
    accountResults.push(item);
    ctx.audit.record({
      action: 'mail_sync',
      target: account.id,
      result: item.error === undefined ? 'search' : 'failed',
      detail: `mode=search returned=${item.returned} truncated=${item.truncated}${item.error !== undefined ? ` error=${item.error}` : ''}`,
    });
  }

  return {
    mode: 'search',
    accounts: accountResults,
    entries,
    returned: entries.length,
    truncated: accountResults.some((item) => item.truncated),
    window: topWindow,
    untrusted_notice: UNTRUSTED_NOTICE,
  };
}
