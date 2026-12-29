// mail_sync 编排：逐账号创建 provider、注入归档器、持久化游标、写审计、显式报告失败。
// 分批续传：每账号每次调用最多处理 maxMessages 封、整次调用不超过 SYNC_TIME_BUDGET_MS；
// 预算用尽或被取消时不写正式游标（last_result='partial'），保留 sync_progress 供下次续传。
// 约定：游标只在该账号本轮无失败且跑完时推进；token 续期失败写 refresh_failed 标记并在结果中显式报错。
import type { MailAccountConfig } from '../core/config.js';
import type { ToolCtx, ToolReq } from '../tools/types.js';
import { archiveRawMessage, UNTRUSTED_NOTICE } from './archive.js';
import { MailToolError, ProviderHttpError, RefreshFailedError } from './errors.js';
import { MailIndex } from './index-db.js';
import { createProvider } from './providers/index.js';
import type { SyncBudget, SyncCheckpoint } from './providers/types.js';
import { isLegacyFullMailboxDeltaLink } from './providers/outlook.js';
import { clearRefreshFailed, markRefreshFailed, resolveTokenPath } from './secret.js';
import type { AccountSyncSummary, IngestResult, RawMailRef, SyncRunSummary, SyncWindow } from './types.js';
import { parseSyncWindowInput, resolveSyncWindow, type SyncMailWindowInput } from './window.js';

export const DEFAULT_SYNC_MAX_MESSAGES = 200;
export const SYNC_MAX_MESSAGES_LIMIT = 5000;
/** 整次 mail_sync 调用总时长上限（毫秒）。 */
export const SYNC_TIME_BUDGET_MS = 20_000;
export const PARTIAL_SYNC_HINT = '还有未完成的同步，请再次调用 mail_sync 继续';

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
  const archive = ctx.paths.archive;
  if (!archive) throw new MailToolError('未配置归档目录（缺少 inboxProjectRoot）');
  const ensured = await ctx.paths.ensure(['mail']);
  const mailFailed = ensured.failed.some((item) => item.path === archive.mail);
  if (mailFailed) throw new MailToolError('归档 mail 目录不可用，请检查磁盘与权限');

  const { accountRaw, raw: rawInput } = normalizeSyncInput(arg);
  const windowInput: SyncMailWindowInput = parseSyncWindowInput(rawInput);
  const maxMessages = parseMaxMessages(rawInput);
  const restart = parseRestart(rawInput);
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
    accountWindows.set(account.id, resolveSyncWindow(account, windowInput, now));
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
