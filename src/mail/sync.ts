// mail_sync 编排：逐账号创建 provider、注入归档器、持久化游标、写审计、显式报告失败。
// 约定：游标只在该账号本轮无失败时推进；token 续期失败写 refresh_failed 标记并在结果中显式报错。
import type { MailAccountConfig } from '../core/config.js';
import type { ToolCtx } from '../tools/types.js';
import { archiveRawMessage, UNTRUSTED_NOTICE } from './archive.js';
import { MailToolError, ProviderHttpError, RefreshFailedError } from './errors.js';
import { MailIndex } from './index-db.js';
import { createProvider } from './providers/index.js';
import { isLegacyFullMailboxDeltaLink } from './providers/outlook.js';
import { clearRefreshFailed, markRefreshFailed, resolveTokenPath } from './secret.js';
import type { AccountSyncSummary, IngestResult, RawMailRef, SyncRunSummary, SyncWindow } from './types.js';
import { parseSyncWindowInput, resolveSyncWindow } from './window.js';

function sanitizeAccountId(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, 100) : '';
}

/** 兼容旧调用 syncMail(ctx, accountId) 与新调用 syncMail(ctx, { account?, since?, lookbackDays?, until?, ... })。 */
function normalizeSyncInput(arg: unknown): { accountRaw: unknown; raw: Record<string, unknown> } {
  if (arg === undefined || arg === null) return { accountRaw: undefined, raw: {} };
  if (typeof arg === 'object' && !Array.isArray(arg)) {
    const record = arg as Record<string, unknown>;
    return { accountRaw: record.account, raw: record };
  }
  return { accountRaw: arg, raw: {} };
}

function toProviderWindow(window: { since: string | null; until: string | null }): SyncWindow {
  return { since: window.since, until: window.until };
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

export async function syncMail(ctx: ToolCtx, arg?: unknown): Promise<SyncRunSummary> {
  if (!ctx.config.configured) {
    throw new MailToolError(`未配置：${ctx.config.error ?? '缺少 config.json'}`);
  }
  const archive = ctx.paths.archive;
  if (!archive) throw new MailToolError('未配置归档目录（缺少 inboxProjectRoot）');
  const ensured = await ctx.paths.ensure();
  const mailFailed = ensured.failed.some((item) => item.path === archive.mail);
  if (mailFailed) throw new MailToolError('归档 mail 目录不可用，请检查磁盘与权限');

  const { accountRaw, raw: rawInput } = normalizeSyncInput(arg);
  const windowInput = parseSyncWindowInput(rawInput);
  const now = new Date();
  const accountId = accountRaw === undefined || accountRaw === null ? '' : sanitizeAccountId(accountRaw);
  let accounts: MailAccountConfig[];
  if (accountId !== '') {
    const found = ctx.config.accounts.find((account) => account.id === accountId);
    if (!found) throw new MailToolError(`账号不存在：${accountId}`);
    accounts = [found];
  } else {
    accounts = ctx.config.accounts;
  }

  const index = MailIndex.open(archive.mailIndexDb);
  const outcomes: AccountSyncSummary[] = [];
  try {
    for (const account of accounts) {
      const startedAt = new Date().toISOString();
      const effectiveWindow = resolveSyncWindow(account, windowInput, now);
      const prevState = index.getCursor(account.id);
      const cursor = prevState && prevState.provider === account.provider ? prevState.cursor : null;
      const isOAuth = account.provider !== 'imap';
      const tokenPath = isOAuth ? resolveTokenPath(ctx, account) : '';

      const summary: AccountSyncSummary = {
        account: account.id,
        provider: account.provider,
        mode: 'failed',
        added: 0,
        skipped: 0,
        preSkipped: 0,
        failed: 0,
        cursor_reset: false,
        window: effectiveWindow,
        last_sync_at: startedAt,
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
        });
        let skipped = result.skipped;
        if (result.added === 0 && skipped === 0 && result.failed === 0 && result.preSkipped === 0) {
          skipped = index.countByAccount(account.id);
        }
        summary.mode = result.mode;
        summary.added = result.added;
        summary.skipped = skipped;
        summary.preSkipped = result.preSkipped;
        summary.failed = result.failed;
        summary.cursor_reset = result.reset !== undefined;
        if (result.reset !== undefined) summary.reset_reason = result.reset;

        if (result.failed > 0) {
          summary.error = `部分邮件归档失败（${result.failed} 封），游标未推进，可重跑 mail_sync 补漏`;
          index.setCursor(
            account.id,
            account.provider,
            keepCursorForFailure(account.provider, cursor),
            startedAt,
            'partial',
          );
          ctx.audit.record({
            action: 'mail_sync',
            target: account.id,
            result: 'partial',
            detail: `mode=${result.mode} added=${result.added} skipped=${skipped} preSkipped=${result.preSkipped} failed=${result.failed}`,
          });
        } else {
          index.setCursor(account.id, account.provider, result.cursor, startedAt, 'ok');
          if (isOAuth && tokenPath !== '') clearRefreshFailed(tokenPath);
          ctx.audit.record({
            action: 'mail_sync',
            target: account.id,
            result: 'ok',
            detail: `mode=${result.mode} added=${result.added} skipped=${skipped} preSkipped=${result.preSkipped} failed=0${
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
  const failed = outcomes.reduce((sum, item) => sum + item.failed, 0);

  return {
    accounts: outcomes,
    added,
    skipped,
    preSkipped,
    failed,
    untrusted_notice: UNTRUSTED_NOTICE,
  };
}
