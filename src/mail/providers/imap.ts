// QQ / IMAP：imapflow（imap.qq.com:993 SSL + 授权码），单连接、低并发、QQ 默认请求间隔 1–3 秒，支持批量拉取；
// 遇 550 Connection frequency limited / Ip frequency limited 按独立退避参数重试而非崩溃。
// 增量游标：UIDVALIDITY + UIDNEXT（UIDVALIDITY 变化时回退全量，已存在 msgid 跳过不重复）。
import { ImapFlow } from 'imapflow';
import { resolveAccountProxy } from '../../core/config.js';
import type { MailAccountConfig } from '../../core/config.js';
import type { ToolCtx } from '../../tools/types.js';
import { CredentialError, ProviderError, RefreshFailedError } from '../errors.js';
import { readAuthCode, readRateLimitConfig } from '../secret.js';
import type { ProviderSyncResult } from '../types.js';
import { ingestOne, newTally, normalizeInternalDate, type MailProvider } from './types.js';

export interface ImapMailboxState {
  uidvalidity: number;
  uidnext: number;
}

export interface ImapFetchedMessage {
  uid: number;
  raw: Buffer;
  /** 服务器收到时间（ISO 8601）；服务器未返回时不带。 */
  internalDate?: string;
}

export interface ImapApi {
  state(): Promise<ImapMailboxState>;
  /** afterUid 为 null 表示全量；否则返回 uid >= afterUid 的邮件 UID。 */
  listUidsSince(afterUid: number | null): Promise<number[]>;
  /** 按服务器收到时间搜索：SINCE since / BEFORE until（日期 YYYY-MM-DD；null 表示该端不设界）。 */
  searchUids(range: { since: string | null; until: string | null }): Promise<number[]>;
  /** 批量取一批 UID 的原文与服务器收到时间（按账号 batchSize 分块请求）；缺失的 UID 不返回。 */
  fetchMany(uids: number[]): Promise<ImapFetchedMessage[]>;
  fetchRaw(uid: number): Promise<Buffer>;
  close(): Promise<void>;
}

export function isFrequencyLimitedError(err: unknown): boolean {
  if (!err) return false;
  const parts: string[] = [];
  if (err instanceof Error) parts.push(err.message);
  if (typeof err === 'object') {
    const record = err as Record<string, unknown>;
    for (const key of ['responseText', 'responseStatus', 'code', 'message']) {
      const value = record[key];
      if (typeof value === 'string') parts.push(value);
    }
  }
  const text = parts.join(' ');
  if (/frequency\s+limited/i.test(text)) return true;
  if (/ip\s+frequency/i.test(text)) return true;
  if (/\b550\b/.test(text) && /\blimit(?:ed)?\b/i.test(text)) return true;
  const responseCode =
    typeof err === 'object' && err !== null
      ? (err as Record<string, unknown>).serverResponseCode ?? (err as Record<string, unknown>).responseCode
      : undefined;
  return Number(responseCode) === 550 && /\blimit/i.test(text);
}

export interface FrequencyRetryOptions {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (attempt: number, delayMs: number, err: unknown) => Promise<void> | void;
}

export async function withFrequencyRetry<T>(
  operation: () => Promise<T>,
  options: FrequencyRetryOptions,
): Promise<T> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastError: unknown;
  for (let attempt = 0; attempt <= options.maxRetries; attempt += 1) {
    try {
      return await operation();
    } catch (err) {
      lastError = err;
      if (!isFrequencyLimitedError(err) || attempt >= options.maxRetries) throw err;
      const delay = Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** attempt);
      if (options.onRetry) await options.onRetry(attempt, delay, err);
      await sleep(delay);
    }
  }
  throw lastError;
}

function isImapAuthError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === 'object') {
    const record = err as Record<string, unknown>;
    if (record.authenticationFailed === true) return true;
    const code = typeof record.code === 'string' ? record.code : '';
    if (/AUTHENTICATIONFAILED|AUTHORIZATIONFAILED/i.test(code)) return true;
    const text = `${record.responseText ?? ''} ${record.message ?? ''}`;
    if (/authentication failed|invalid credentials|login failed|AUTHENTICATIONFAILED/i.test(text)) return true;
  }
  return false;
}

export interface ImapConnectOptions {
  host: string;
  port: number;
  secure: boolean;
  proxy?: string;
}

/** 连接选项（host / port / secure，以及配置生效的代理）；未配置代理时不带 proxy 字段。 */
export function buildImapConnectOptions(account: MailAccountConfig, proxy?: string): ImapConnectOptions {
  const imap = account.imap;
  const options: ImapConnectOptions = {
    host: imap?.host ?? 'imap.qq.com',
    port: imap?.port ?? 993,
    secure: imap?.secure ?? true,
  };
  if (proxy !== undefined) options.proxy = proxy;
  return options;
}

export class RealImapApi implements ImapApi {
  private readonly host: string;
  private readonly port: number;
  private readonly secure: boolean;
  private readonly proxy?: string;
  private readonly user: string;
  private readonly authCode: string;
  private readonly minIntervalMs: number;
  private readonly maxIntervalMs: number;
  private readonly maxRetries: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly batchSize: number;
  private readonly redactFn: (input: unknown) => string;
  private readonly sleep: (ms: number) => Promise<void>;
  private client: ImapFlow | null = null;
  private lastRequestAt = 0;
  private closed = false;

  constructor(ctx: ToolCtx, account: MailAccountConfig) {
    const imap = account.imap;
    const options = buildImapConnectOptions(account, resolveAccountProxy(account, ctx.config.proxy));
    this.host = options.host;
    this.port = options.port;
    this.secure = options.secure;
    this.proxy = options.proxy;
    const user = imap?.user ?? account.address ?? '';
    if (user === '') {
      throw new CredentialError('IMAP 账号缺少用户名（请在账号配置中提供 address 或 imap.user）');
    }
    this.user = user;
    this.authCode = readAuthCode(account);
    const rate = readRateLimitConfig(account);
    this.minIntervalMs = rate.minIntervalMs;
    this.maxIntervalMs = rate.maxIntervalMs;
    this.maxRetries = rate.maxRetries;
    this.backoffBaseMs = rate.backoffBaseMs;
    this.backoffMaxMs = rate.backoffMaxMs;
    this.batchSize = rate.batchSize;
    this.redactFn = (value) => ctx.guard.redact(value);
    this.sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  }

  private async throttle(): Promise<void> {
    if (this.minIntervalMs > 0 && this.lastRequestAt > 0) {
      const span = Math.max(0, this.maxIntervalMs - this.minIntervalMs);
      const delay = this.minIntervalMs + (span > 0 ? Math.floor(Math.random() * (span + 1)) : 0);
      await this.sleep(delay);
    }
    this.lastRequestAt = Date.now();
  }

  private async disconnect(): Promise<void> {
    const client = this.client;
    this.client = null;
    if (!client) return;
    try {
      await client.logout();
    } catch {
      try {
        client.close();
      } catch {
        // 忽略关闭失败
      }
    }
  }

  private async ensureConnected(): Promise<ImapFlow> {
    if (this.client && this.client.usable) return this.client;
    this.client = null;
    const client = new ImapFlow({
      host: this.host,
      port: this.port,
      secure: this.secure,
      ...(this.proxy !== undefined ? { proxy: this.proxy } : {}),
      auth: { user: this.user, pass: this.authCode },
      logger: false,
    });
    // 避免连接错误事件无人监听导致进程崩溃；具体错误由操作调用捕获。
    client.on('error', () => undefined);
    await client.connect();
    await client.mailboxOpen('INBOX', { readOnly: true });
    this.client = client;
    return client;
  }

  private async runRequest<T>(operation: (client: ImapFlow) => Promise<T>): Promise<T> {
    if (this.closed) throw new ProviderError('IMAP 连接已关闭');
    try {
      return await withFrequencyRetry(
        async () => {
          await this.throttle();
          const client = await this.ensureConnected();
          return operation(client);
        },
        {
          maxRetries: this.maxRetries,
          baseDelayMs: this.backoffBaseMs,
          maxDelayMs: this.backoffMaxMs,
          sleep: this.sleep,
          onRetry: async () => {
            await this.disconnect();
          },
        },
      );
    } catch (err) {
      if (isFrequencyLimitedError(err)) {
        const retryText =
          this.maxRetries > 0
            ? `退避重试 ${this.maxRetries} 次后仍失败`
            : '未重试，可在账号的 rateLimit.maxRetries 配置';
        throw new ProviderError(`${this.host} 频率限制（550），${retryText}，请稍后再试`);
      }
      if (isImapAuthError(err)) {
        throw new CredentialError('IMAP 认证失败（请检查授权码，或重新生成授权码后重试）');
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new ProviderError(`IMAP 请求失败：${this.redactFn(message)}`);
    }
  }

  async state(): Promise<ImapMailboxState> {
    return this.runRequest(async (client) => {
      const mailbox = client.mailbox;
      if (!mailbox) throw new ProviderError('IMAP 邮箱未打开');
      const uidvalidity = Number(mailbox.uidValidity);
      const uidnext = mailbox.uidNext;
      if (!Number.isFinite(uidvalidity) || !Number.isFinite(uidnext)) {
        throw new ProviderError('IMAP 邮箱状态缺少 UIDVALIDITY / UIDNEXT');
      }
      return { uidvalidity, uidnext };
    });
  }

  async listUidsSince(afterUid: number | null): Promise<number[]> {
    return this.runRequest(async (client) => {
      const range = afterUid === null ? '1:*' : `${afterUid}:*`;
      const uids: number[] = [];
      for await (const msg of client.fetch(range, { uid: true }, { uid: true })) {
        if (typeof msg.uid !== 'number') continue;
        if (afterUid !== null && msg.uid < afterUid) continue;
        uids.push(msg.uid);
      }
      uids.sort((a, b) => a - b);
      return uids;
    });
  }

  async searchUids(range: { since: string | null; until: string | null }): Promise<number[]> {
    return this.runRequest(async (client) => {
      const query: { since?: Date; before?: Date } = {};
      if (range.since) query.since = new Date(`${range.since}T00:00:00.000Z`);
      if (range.until) query.before = new Date(`${range.until}T00:00:00.000Z`);
      const found = await client.search(query, { uid: true });
      const uids = Array.isArray(found)
        ? found.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
        : [];
      return Array.from(new Set(uids)).sort((a, b) => a - b);
    });
  }

  async fetchMany(uids: number[]): Promise<ImapFetchedMessage[]> {
    const unique = Array.from(new Set(uids)).filter((uid) => Number.isFinite(uid));
    const out: ImapFetchedMessage[] = [];
    for (let offset = 0; offset < unique.length; offset += this.batchSize) {
      const chunk = unique.slice(offset, offset + this.batchSize);
      const fetched = await this.runRequest(async (client) => {
        const results: ImapFetchedMessage[] = [];
        for await (const msg of client.fetch(
          chunk.join(','),
          { uid: true, source: true, internalDate: true },
          { uid: true },
        )) {
          if (!msg || typeof msg.uid !== 'number' || !msg.source) continue;
          const raw = Buffer.isBuffer(msg.source) ? msg.source : Buffer.from(msg.source);
          const internalDate = normalizeInternalDate(msg.internalDate);
          results.push(internalDate !== undefined ? { uid: msg.uid, raw, internalDate } : { uid: msg.uid, raw });
        }
        return results;
      });
      out.push(...fetched);
    }
    return out;
  }

  async fetchRaw(uid: number): Promise<Buffer> {
    const [found] = await this.fetchMany([uid]);
    if (!found) throw new ProviderError('IMAP 未找到指定邮件');
    return found.raw;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.disconnect();
  }
}

export function createRealImapApi(ctx: ToolCtx, account: MailAccountConfig): ImapApi {
  return new RealImapApi(ctx, account);
}

function parseCursor(cursor: Record<string, unknown> | null): { uidvalidity: number; uidnext: number } | null {
  if (!cursor) return null;
  const uidvalidity = cursor.uidvalidity;
  const uidnext = cursor.uidnext;
  if (
    typeof uidvalidity !== 'number' ||
    !Number.isFinite(uidvalidity) ||
    typeof uidnext !== 'number' ||
    !Number.isFinite(uidnext)
  ) {
    return null;
  }
  return { uidvalidity, uidnext };
}

/** 纯逻辑 provider：可注入 fake ImapApi 做 UIDVALIDITY 变化回退全量测试。 */
export function createImapProvider(api: ImapApi): MailProvider {
  return {
    provider: 'imap',
    async sync({ account, cursor, ingest, isArchived, window }): Promise<ProviderSyncResult> {
      try {
        const state = await api.state();
        const prev = parseCursor(cursor);
        let mode: 'full' | 'incremental' = 'full';
        let reset: string | undefined;
        let uids: number[] = [];

        if (prev && prev.uidvalidity === state.uidvalidity) {
          mode = 'incremental';
          if (prev.uidnext < state.uidnext) {
            const fetched = await api.listUidsSince(prev.uidnext);
            uids = fetched.filter((uid) => uid >= prev.uidnext);
          }
        } else {
          if (prev) reset = 'uidvalidity_changed';
          mode = 'full';
          // 全量且有窗口：改用 server SEARCH SINCE / BEFORE（按服务器收到时间），不再按 UID 数值下界。
          if (window && (window.since !== null || window.until !== null)) {
            uids = await api.searchUids(window);
          } else {
            uids = await api.listUidsSince(null);
          }
        }

        const uniqueUids = Array.from(new Set(uids)).sort((a, b) => a - b);
        const tally = newTally();
        const remoteIdFor = (uid: number): string => `${state.uidvalidity}:${uid}`;
        const pendingUids: number[] = [];
        for (const uid of uniqueUids) {
          if (isArchived?.(remoteIdFor(uid))) {
            tally.preSkipped += 1;
            continue;
          }
          pendingUids.push(uid);
        }
        const batchSize = readRateLimitConfig(account).batchSize;
        for (let offset = 0; offset < pendingUids.length; offset += batchSize) {
          const chunk = pendingUids.slice(offset, offset + batchSize);
          let fetched: ImapFetchedMessage[];
          try {
            fetched = await api.fetchMany(chunk);
          } catch (err) {
            if (err instanceof RefreshFailedError) throw err;
            tally.checked += chunk.length;
            tally.failed += chunk.length;
            continue;
          }
          const byUid = new Map(fetched.map((message) => [message.uid, message]));
          for (const uid of chunk) {
            const message = byUid.get(uid);
            if (!message) continue;
            try {
              await ingestOne(ingest, `uid:${uid}`, message.raw, tally, {
                remoteId: remoteIdFor(uid),
                ...(message.internalDate !== undefined ? { internalDate: message.internalDate } : {}),
              });
            } catch (err) {
              if (err instanceof RefreshFailedError) throw err;
              tally.checked += 1;
              tally.failed += 1;
            }
          }
        }

        return {
          mode,
          cursor: { uidvalidity: state.uidvalidity, uidnext: state.uidnext },
          reset,
          checked: tally.checked,
          added: tally.added,
          skipped: tally.skipped,
          failed: tally.failed,
          preSkipped: tally.preSkipped,
        };
      } finally {
        await api.close().catch(() => undefined);
      }
    },
  };
}
