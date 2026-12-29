// QQ / IMAP：imapflow（imap.qq.com:993 SSL + 授权码），单连接、低并发、QQ 默认请求间隔 1–3 秒，支持批量拉取；
// 遇 550 Connection frequency limited / Ip frequency limited 按独立退避参数重试而非崩溃。
// 增量游标：UIDVALIDITY + UIDNEXT（UIDVALIDITY 变化时回退全量，已存在 msgid 跳过不重复）。
// 取信容错：批量取信有超时/取消上限；超时后已取回的邮件照常归档，慢邮件转为单封分段取信（BODY.PEEK[]<start.len>），
// 原始字节缓存在本地临时目录、偏移写入续传状态，跨多次 mail_sync 调用续传，不因单封大邮件无限卡死。
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { ImapFlow, type FetchMessageObject } from 'imapflow';
import { resolveAccountProxy } from '../../core/config.js';
import type { MailAccountConfig } from '../../core/config.js';
import type { ToolCtx } from '../../tools/types.js';
import { CredentialError, MailNetworkError, ProviderError, RefreshFailedError } from '../errors.js';
import { M365_DEFAULT_IMAP_HOST, M365_DEFAULT_IMAP_PORT, acquireM365AccessToken } from '../m365-auth.js';
import { readAuthCode, readRateLimitConfig } from '../secret.js';
import type { PartialFetchProgress, ProviderSyncResult } from '../types.js';
import {
  compareMetadataEntries,
  ingestOne,
  matchesMetadataFilters,
  newTally,
  normalizeInternalDate,
  type MailProvider,
  type MetadataEntry,
  type MetadataPage,
} from './types.js';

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

export interface ImapFetchOptions {
  /** 本次取信的超时上限（毫秒）；到点中断连接，不无限挂起 */
  timeoutMs?: number;
  /** 取消信号；触发后中断连接 */
  signal?: AbortSignal;
}

export interface ImapFetchedChunk {
  uid: number;
  /** 邮件在服务器上不存在（FETCH 未返回该 UID） */
  missing?: boolean;
  /** 从请求 offset 起的原始字节；邮件不存在时为 undefined */
  data?: Buffer;
  /** 服务器报告的总字节数（RFC822.SIZE）；未返回时 undefined */
  totalSize?: number;
  /** 服务器收到时间（ISO 8601）；未返回时 undefined */
  internalDate?: string;
}

export interface ImapSearchRange {
  since: string | null;
  until: string | null;
  /** 可选：发件人包含（服务端 SEARCH FROM） */
  from?: string;
  /** 可选：主题包含（服务端 SEARCH SUBJECT） */
  subject?: string;
  /** 可选：全文关键词（服务端 SEARCH TEXT） */
  text?: string;
}

/** 一条 IMAP 元数据（envelope + bodyStructure + internalDate + size；不含原文）。 */
export interface ImapMetadataMessage {
  uid: number;
  subject: string;
  from: string;
  to: string;
  /** 服务器收到时间（ISO 8601）；未返回时不带。 */
  internalDate?: string;
  hasAttachments: boolean;
}

export interface ImapApi {
  state(): Promise<ImapMailboxState>;
  /** afterUid 为 null 表示全量；否则返回 uid >= afterUid 的邮件 UID。 */
  listUidsSince(afterUid: number | null): Promise<number[]>;
  /** 按服务器收到时间与可选 from / subject / text 搜索（日期 YYYY-MM-DD；null 表示该端不设界）。 */
  searchUids(range: ImapSearchRange): Promise<number[]>;
  /** 批量取一批 UID 的原文与服务器收到时间（按账号 batchSize 分块请求）；缺失的 UID 不返回。 */
  fetchMany(uids: number[], options?: ImapFetchOptions): Promise<ImapFetchedMessage[]>;
  /**
   * 批量取一批 UID 的元数据（envelope + bodyStructure + internalDate + size，不取原文）。可选实现；
   * 未实现时元数据检索不可用。
   */
  fetchMetadata?(uids: number[], options?: ImapFetchOptions): Promise<ImapMetadataMessage[]>;
  fetchRaw(uid: number): Promise<Buffer>;
  /**
   * 分段取单封邮件的原始字节（从 offset 起最多 maxLength 字节）。可选实现；
   * 未实现时 provider 退回 fetchMany 整封取信（测试里的 fake 可不实现）。
   */
  fetchRange?(
    uid: number,
    offset: number,
    maxLength: number,
    options?: ImapFetchOptions,
  ): Promise<ImapFetchedChunk>;
  close(): Promise<void>;
}

/** 取信被超时/取消中断：连接已主动断开；fetched 是中断前已完整取回的邮件。 */
export class ImapFetchInterruptedError extends Error {
  readonly reason: 'timeout' | 'aborted';
  readonly fetched: ImapFetchedMessage[];

  constructor(reason: 'timeout' | 'aborted', fetched: ImapFetchedMessage[] = []) {
    super(reason === 'timeout' ? 'IMAP 取信超时，已中断本次请求' : 'IMAP 取信已取消');
    this.name = 'ImapFetchInterruptedError';
    this.reason = reason;
    this.fetched = fetched;
  }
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
  if (typeof err === 'object') return isImapAuthErrorFor(err as Record<string, unknown>);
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
  const isM365 = account.provider === 'm365';
  const options: ImapConnectOptions = {
    host: imap?.host ?? (isM365 ? M365_DEFAULT_IMAP_HOST : 'imap.qq.com'),
    port: imap?.port ?? (isM365 ? M365_DEFAULT_IMAP_PORT : 993),
    secure: imap?.secure ?? true,
  };
  if (proxy !== undefined) options.proxy = proxy;
  return options;
}

/** 判断认证失败错误（XOAUTH2 / LOGIN 均覆盖）。 */
function isImapAuthErrorFor(record: Record<string, unknown>): boolean {
  if (record.authenticationFailed === true) return true;
  const code = typeof record.code === 'string' ? record.code : '';
  if (/AUTHENTICATIONFAILED|AUTHORIZATIONFAILED/i.test(code)) return true;
  const text = `${record.responseText ?? ''} ${record.message ?? ''}`;
  return /authentication\s*failed|invalid credentials|login failed|authenticate failed|authentication_failed|authorization_failed/i.test(
    text,
  );
}

function imapStructureHasAttachment(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  const record = node as { disposition?: unknown; childNodes?: unknown };
  const disposition = typeof record.disposition === 'string' ? record.disposition.toLowerCase() : '';
  if (disposition.includes('attachment')) return true;
  if (Array.isArray(record.childNodes)) {
    for (const child of record.childNodes) {
      if (imapStructureHasAttachment(child)) return true;
    }
  }
  return false;
}

function formatImapAddressList(list: unknown): string {
  if (!Array.isArray(list)) return '';
  const parts: string[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const record = item as { name?: unknown; address?: unknown };
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    const address = typeof record.address === 'string' ? record.address.trim() : '';
    if (name !== '' && address !== '') parts.push(`${name} <${address}>`);
    else if (address !== '') parts.push(address);
    else if (name !== '') parts.push(name);
  }
  return parts.join(', ');
}

function parseImapMetadataMessage(msg: FetchMessageObject): ImapMetadataMessage | null {
  if (typeof msg.uid !== 'number' || !Number.isFinite(msg.uid)) return null;
  const envelope = msg.envelope;
  const internalDate = normalizeInternalDate(msg.internalDate);
  return {
    uid: msg.uid,
    subject: envelope && typeof envelope.subject === 'string' ? envelope.subject : '',
    from: formatImapAddressList(envelope?.from),
    to: formatImapAddressList(envelope?.to),
    ...(internalDate !== undefined ? { internalDate } : {}),
    hasAttachments: imapStructureHasAttachment(msg.bodyStructure),
  };
}

export class RealImapApi implements ImapApi {
  private readonly host: string;
  private readonly port: number;
  private readonly secure: boolean;
  private readonly proxy?: string;
  private readonly user: string;
  private readonly authCode: string;
  /** m365：每次连接前获取 XOAUTH2 access token（forceRefresh=true 表示强制续期一次）。 */
  private readonly tokenProvider?: (forceRefresh: boolean) => Promise<string>;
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
    const isM365 = account.provider === 'm365';
    const user = imap?.user ?? account.address ?? '';
    if (user === '') {
      throw new CredentialError(
        isM365
          ? 'M365 账号缺少登录用户名（请在账号配置中提供 address 或 imap.user）'
          : 'IMAP 账号缺少用户名（请在账号配置中提供 address 或 imap.user）',
      );
    }
    this.user = user;
    // m365 走 XOAUTH2（accessToken），不读取 secretRef 授权码。
    this.authCode = isM365 ? '' : readAuthCode(account);
    this.tokenProvider = isM365
      ? (forceRefresh) => acquireM365AccessToken(ctx, account, { forceRefresh })
      : undefined;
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

  /** 立即断开连接（不等待 LOGOUT）：用于超时/取消时打断正在进行的 FETCH。 */
  private abortConnection(client: ImapFlow): void {
    if (this.client === client) this.client = null;
    try {
      client.close();
    } catch {
      // 忽略关闭失败
    }
  }

  /** 让取信操作与超时/取消信号竞速；中断时主动关闭连接并抛出 ImapFetchInterruptedError。 */
  private async raceWithInterrupt<T>(
    client: ImapFlow,
    operation: Promise<T>,
    options: ImapFetchOptions | undefined,
    makeError: (reason: 'timeout' | 'aborted') => ImapFetchInterruptedError,
  ): Promise<T> {
    const timeoutMs = options?.timeoutMs;
    const signal = options?.signal;
    if (signal?.aborted === true) {
      const error = makeError('aborted');
      this.abortConnection(client);
      operation.catch(() => undefined);
      throw error;
    }
    const hasTimeout = timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0;
    if (!hasTimeout && signal === undefined) return operation;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<T>((resolve, reject) => {
        operation.then(resolve, reject);
        if (hasTimeout) {
          timer = setTimeout(() => {
            reject(makeError('timeout'));
            this.abortConnection(client);
          }, timeoutMs);
        }
        if (signal) {
          onAbort = () => {
            reject(makeError('aborted'));
            this.abortConnection(client);
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  private async connectWithAuth(auth: { pass: string } | { accessToken: string }): Promise<ImapFlow> {
    const client = new ImapFlow({
      host: this.host,
      port: this.port,
      secure: this.secure,
      ...(this.proxy !== undefined ? { proxy: this.proxy } : {}),
      auth: { user: this.user, ...auth },
      logger: false,
    });
    // 避免连接错误事件无人监听导致进程崩溃；具体错误由操作调用捕获。
    client.on('error', () => undefined);
    try {
      await client.connect();
      await client.mailboxOpen('INBOX', { readOnly: true });
      return client;
    } catch (err) {
      try {
        client.close();
      } catch {
        // 忽略关闭失败
      }
      throw err;
    }
  }

  private async ensureConnected(): Promise<ImapFlow> {
    if (this.client && this.client.usable) return this.client;
    this.client = null;
    if (this.tokenProvider) {
      // m365：用 accessToken 走 XOAUTH2；认证失败时强制续期令牌一次再重试。
      let accessToken = await this.tokenProvider(false);
      try {
        this.client = await this.connectWithAuth({ accessToken });
        return this.client;
      } catch (err) {
        if (!isImapAuthError(err)) throw err;
      }
      accessToken = await this.tokenProvider(true);
      try {
        this.client = await this.connectWithAuth({ accessToken });
        return this.client;
      } catch (err) {
        if (isImapAuthError(err)) {
          throw new CredentialError(
            'M365 IMAP 认证失败（XOAUTH2 令牌被拒绝或缺少 IMAP 权限）：请重新调用 mail_auth 或运行 admin-assistant --auth <accountId> 完成设备码授权',
          );
        }
        throw err;
      }
    }
    this.client = await this.connectWithAuth({ pass: this.authCode });
    return this.client;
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
      // 令牌 / 凭据 / 网络类错误已带有区分明确的文案，原样上抛（不误归为 refresh_failed 或泛化 IMAP 失败）。
      if (
        err instanceof CredentialError ||
        err instanceof RefreshFailedError ||
        err instanceof MailNetworkError ||
        err instanceof ImapFetchInterruptedError
      ) {
        throw err;
      }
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

  async searchUids(range: ImapSearchRange): Promise<number[]> {
    return this.runRequest(async (client) => {
      const query: { since?: Date; before?: Date; from?: string; subject?: string; text?: string } = {};
      if (range.since) query.since = new Date(`${range.since}T00:00:00.000Z`);
      if (range.until) query.before = new Date(`${range.until}T00:00:00.000Z`);
      if (range.from !== undefined && range.from.trim() !== '') query.from = range.from.trim();
      if (range.subject !== undefined && range.subject.trim() !== '') query.subject = range.subject.trim();
      if (range.text !== undefined && range.text.trim() !== '') query.text = range.text.trim();
      const found = await client.search(query, { uid: true });
      const uids = Array.isArray(found)
        ? found.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
        : [];
      return Array.from(new Set(uids)).sort((a, b) => a - b);
    });
  }

  async fetchMany(uids: number[], options?: ImapFetchOptions): Promise<ImapFetchedMessage[]> {
    const unique = Array.from(new Set(uids)).filter((uid) => Number.isFinite(uid));
    const out: ImapFetchedMessage[] = [];
    const deadline = options?.timeoutMs !== undefined ? Date.now() + options.timeoutMs : undefined;
    for (let offset = 0; offset < unique.length; offset += this.batchSize) {
      if (options?.signal?.aborted === true) {
        throw new ImapFetchInterruptedError('aborted', [...out]);
      }
      let remainingMs: number | undefined;
      if (deadline !== undefined) {
        remainingMs = deadline - Date.now();
        if (remainingMs <= 0) throw new ImapFetchInterruptedError('timeout', [...out]);
      }
      const chunk = unique.slice(offset, offset + this.batchSize);
      const fetched = await this.runRequest(async (client) => {
        const collected: ImapFetchedMessage[] = [];
        const iterate = (async (): Promise<ImapFetchedMessage[]> => {
          for await (const msg of client.fetch(
            chunk.join(','),
            { uid: true, source: true, internalDate: true },
            { uid: true },
          )) {
            if (!msg || typeof msg.uid !== 'number' || !msg.source) continue;
            const raw = Buffer.isBuffer(msg.source) ? msg.source : Buffer.from(msg.source);
            const internalDate = normalizeInternalDate(msg.internalDate);
            collected.push(internalDate !== undefined ? { uid: msg.uid, raw, internalDate } : { uid: msg.uid, raw });
          }
          return collected;
        })();
        return this.raceWithInterrupt(
          client,
          iterate,
          remainingMs !== undefined || options?.signal !== undefined
            ? {
                ...(remainingMs !== undefined ? { timeoutMs: remainingMs } : {}),
                ...(options?.signal !== undefined ? { signal: options.signal } : {}),
              }
            : undefined,
          (reason) => new ImapFetchInterruptedError(reason, [...out, ...collected]),
        );
      });
      out.push(...fetched);
    }
    return out;
  }

  /**
   * 只取元数据：请求 envelope + bodyStructure + internalDate + size（绝不传 source / 不下载原文），
   * 按账号 batchSize 分块并复用限速 / 550 退避与超时中断。
   */
  async fetchMetadata(uids: number[], options?: ImapFetchOptions): Promise<ImapMetadataMessage[]> {
    const unique = Array.from(new Set(uids)).filter((uid) => Number.isFinite(uid));
    const out: ImapMetadataMessage[] = [];
    const deadline = options?.timeoutMs !== undefined ? Date.now() + options.timeoutMs : undefined;
    // imapflow 2.15.2 的 FetchQueryObject 支持 envelope / bodyStructure（不传 source，不下载原文）。
    const query: Parameters<ImapFlow['fetch']>[1] = {
      uid: true,
      envelope: true,
      bodyStructure: true,
      internalDate: true,
      size: true,
    };
    for (let offset = 0; offset < unique.length; offset += this.batchSize) {
      if (options?.signal?.aborted === true) {
        throw new ImapFetchInterruptedError('aborted');
      }
      let remainingMs: number | undefined;
      if (deadline !== undefined) {
        remainingMs = deadline - Date.now();
        if (remainingMs <= 0) throw new ImapFetchInterruptedError('timeout');
      }
      const chunk = unique.slice(offset, offset + this.batchSize);
      const fetched = await this.runRequest(async (client) => {
        const collected: ImapMetadataMessage[] = [];
        const iterate = (async (): Promise<ImapMetadataMessage[]> => {
          for await (const rawMsg of client.fetch(chunk.join(','), query, { uid: true })) {
            const parsed = parseImapMetadataMessage(rawMsg);
            if (parsed) collected.push(parsed);
          }
          return collected;
        })();
        return this.raceWithInterrupt(
          client,
          iterate,
          remainingMs !== undefined || options?.signal !== undefined
            ? {
                ...(remainingMs !== undefined ? { timeoutMs: remainingMs } : {}),
                ...(options?.signal !== undefined ? { signal: options.signal } : {}),
              }
            : undefined,
          (reason) => new ImapFetchInterruptedError(reason),
        );
      });
      out.push(...fetched);
    }
    return out;
  }

  async fetchRange(
    uid: number,
    offset: number,
    maxLength: number,
    options?: ImapFetchOptions,
  ): Promise<ImapFetchedChunk> {
    if (!Number.isFinite(offset) || offset < 0 || !Number.isFinite(maxLength) || maxLength <= 0) {
      throw new ProviderError('IMAP 分段取信参数不合法');
    }
    return this.runRequest(async (client) => {
      const query = {
        uid: true,
        internalDate: true,
        size: true,
        source: { start: offset, maxLength },
      };
      const pending = client.fetchOne(String(uid), query, { uid: true });
      const msg: FetchMessageObject | false = await this.raceWithInterrupt(
        client,
        pending,
        options,
        (reason) => new ImapFetchInterruptedError(reason),
      );
      if (!msg) return { uid, missing: true };
      const data = msg.source !== undefined ? (Buffer.isBuffer(msg.source) ? msg.source : Buffer.from(msg.source)) : undefined;
      const totalSize =
        typeof msg.size === 'number' && Number.isFinite(msg.size) && msg.size >= 0 ? msg.size : undefined;
      const internalDate = normalizeInternalDate(msg.internalDate);
      return {
        uid,
        ...(data !== undefined ? { data } : {}),
        ...(totalSize !== undefined ? { totalSize } : {}),
        ...(internalDate !== undefined ? { internalDate } : {}),
      };
    });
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

interface ImapPartialState {
  uid: number;
  /** 已缓存到本地分段文件的原始字节数 */
  offset: number;
  /** 服务器报告的总字节数（RFC822.SIZE）；未知时缺省 */
  totalSize?: number;
  /** 服务器收到时间（ISO 8601）；未知时缺省 */
  internalDate?: string;
}

interface ImapSyncState {
  v: 1;
  mode: 'full' | 'incremental';
  reset?: string;
  uidvalidity: number;
  uidnext: number;
  window: { since: string | null; until: string | null };
  /** 已列举但尚未处理完的 UID */
  pendingUids: number[];
  listingDone: boolean;
  /** 正在分段取信的大邮件进度（对应 pendingUids[0]） */
  partial?: ImapPartialState;
}

/** 分段取信每块请求的字节数：小到单块能在一次调用的预算内完成，又能减少往返次数。 */
export const IMAP_PARTIAL_CHUNK_BYTES = 64 * 1024;
/** 批量取信的软超时：到点中断并为慢邮件切换到分段取信，给同一次调用留出继续分段取信的时间。 */
export const IMAP_BATCH_FETCH_TIMEOUT_MS = 10_000;
/** 剩余时间不足该值就不再发起新的分段请求。 */
const IMAP_PARTIAL_MIN_REMAINING_MS = 1_000;

function parsePartialState(raw: unknown): ImapPartialState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.uid !== 'number' || !Number.isFinite(record.uid)) return undefined;
  if (typeof record.offset !== 'number' || !Number.isFinite(record.offset) || record.offset < 0) return undefined;
  const totalSize =
    typeof record.totalSize === 'number' && Number.isFinite(record.totalSize) && record.totalSize >= 0
      ? record.totalSize
      : undefined;
  const internalDate =
    typeof record.internalDate === 'string' && record.internalDate !== '' ? record.internalDate : undefined;
  return {
    uid: record.uid,
    offset: record.offset,
    ...(totalSize !== undefined ? { totalSize } : {}),
    ...(internalDate !== undefined ? { internalDate } : {}),
  };
}

function parseImapState(raw: Record<string, unknown> | null): ImapSyncState | null {
  if (!raw || raw.v !== 1) return null;
  if (raw.mode !== 'full' && raw.mode !== 'incremental') return null;
  if (typeof raw.uidvalidity !== 'number' || !Number.isFinite(raw.uidvalidity)) return null;
  if (typeof raw.uidnext !== 'number' || !Number.isFinite(raw.uidnext)) return null;
  if (!Array.isArray(raw.pendingUids) || raw.listingDone !== true) return null;
  const pendingUids = raw.pendingUids.filter(
    (item): item is number => typeof item === 'number' && Number.isFinite(item),
  );
  const win =
    raw.window && typeof raw.window === 'object' && !Array.isArray(raw.window)
      ? (raw.window as Record<string, unknown>)
      : {};
  const partial = parsePartialState(raw.partial);
  return {
    v: 1,
    mode: raw.mode,
    ...(typeof raw.reset === 'string' ? { reset: raw.reset } : {}),
    uidvalidity: raw.uidvalidity,
    uidnext: raw.uidnext,
    window: {
      since: typeof win.since === 'string' ? win.since : null,
      until: typeof win.until === 'string' ? win.until : null,
    },
    pendingUids,
    listingDone: true,
    ...(partial !== undefined ? { partial } : {}),
  };
}

function accountFileKey(accountId: string): string {
  return accountId.replace(/[^A-Za-z0-9._-]/g, '_');
}

function partialFilePath(
  ctx: ToolCtx,
  account: MailAccountConfig,
  uidvalidity: number,
  uid: number,
): string {
  return join(ctx.paths.home.root, 'mail-partial', `${accountFileKey(account.id)}-${uidvalidity}-${uid}.part`);
}

function removeFileQuietly(filePath: string): void {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // 忽略清理失败
  }
}

/** 清掉该账号遗留的分段缓存（保留当前续传引用的那一个文件）。 */
function cleanupStalePartials(ctx: ToolCtx, account: MailAccountConfig, keepPath: string | undefined): void {
  const dir = join(ctx.paths.home.root, 'mail-partial');
  const prefix = `${accountFileKey(account.id)}-`;
  try {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix)) continue;
      const full = join(dir, name);
      if (keepPath !== undefined && full === keepPath) continue;
      removeFileQuietly(full);
    }
  } catch {
    // 忽略目录读取失败
  }
}

/** 纯逻辑 provider：可注入 fake ImapApi 做 UIDVALIDITY 变化回退全量测试。m365 复用同一管线。 */
export function createImapProvider(api: ImapApi, providerKind: 'imap' | 'm365' = 'imap'): MailProvider {
  return {
    provider: providerKind,
    async searchMetadata({ account, query, signal, deadline }): Promise<MetadataPage> {
      if (signal?.aborted === true) return { entries: [], truncated: false };
      if (!api.fetchMetadata) throw new ProviderError('IMAP 元数据检索不可用');
      const state = await api.state();
      const fromText = query.from?.trim() ?? '';
      const subjectText = query.subject?.trim() ?? '';
      const keywordText = query.keyword?.trim() ?? '';
      const hasConstraint = Boolean(
        (query.since !== undefined && query.since !== '') ||
          (query.until !== undefined && query.until !== '') ||
          fromText !== '' ||
          subjectText !== '' ||
          keywordText !== '',
      );
      const range: ImapSearchRange = {
        since: query.since ?? null,
        until: query.until ?? null,
        ...(fromText !== '' ? { from: fromText } : {}),
        ...(subjectText !== '' ? { subject: subjectText } : {}),
        ...(keywordText !== '' ? { text: keywordText } : {}),
      };
      const found = hasConstraint ? await api.searchUids(range) : await api.listUidsSince(null);
      let uids = Array.from(new Set(found))
        .filter((uid) => Number.isFinite(uid))
        .sort((a, b) => b - a);
      const batchSize = Math.max(1, readRateLimitConfig(account).batchSize);
      const candidateCap = Math.max(query.limit * 4, 200);
      let truncated = uids.length > candidateCap;
      if (truncated) uids = uids.slice(0, candidateCap);
      const matches: MetadataEntry[] = [];
      for (let offset = 0; offset < uids.length; offset += batchSize) {
        const cancelled = Boolean(signal?.aborted);
        if (cancelled || (deadline !== undefined && Date.now() >= deadline)) {
          truncated = true;
          break;
        }
        const chunk = uids.slice(offset, offset + batchSize);
        let meta: ImapMetadataMessage[];
        try {
          const remainingMs = deadline !== undefined ? Math.max(1, deadline - Date.now()) : undefined;
          meta = await api.fetchMetadata!(chunk, {
            ...(remainingMs !== undefined ? { timeoutMs: remainingMs } : {}),
            ...(signal !== undefined ? { signal } : {}),
          });
        } catch (err) {
          if (err instanceof ImapFetchInterruptedError) {
            truncated = true;
            break;
          }
          throw err;
        }
        for (const message of meta) {
          const entry: MetadataEntry = {
            remoteId: `${state.uidvalidity}:${message.uid}`,
            date: message.internalDate ?? null,
            from: message.from,
            to: message.to,
            subject: message.subject,
            hasAttachments: message.hasAttachments,
          };
          if (!matchesMetadataFilters(entry, query)) continue;
          matches.push(entry);
        }
      }
      matches.sort(compareMetadataEntries);
      const entries = matches.slice(0, query.limit);
      if (matches.length > entries.length) truncated = true;
      return { entries, truncated };
    },
    async fetchRawById(remoteId: string) {
      const matched = /^(\d+):(\d+)$/.exec(remoteId.trim());
      if (!matched) throw new ProviderError('IMAP 远端 ID 格式应为 uidvalidity:uid');
      const validity = Number(matched[1]);
      const uid = Number(matched[2]);
      const state = await api.state();
      if (state.uidvalidity !== validity) {
        throw new ProviderError('IMAP UIDVALIDITY 已变化，无法按旧 ID 取原文');
      }
      const fetched = await api.fetchMany([uid]);
      const found = fetched[0];
      if (!found) throw new ProviderError('IMAP 未找到指定邮件');
      return {
        raw: found.raw,
        ...(found.internalDate !== undefined ? { internalDate: found.internalDate } : {}),
      };
    },
    async sync({ account, ctx, cursor, ingest, isArchived, window, budget, signal, checkpoint }): Promise<ProviderSyncResult> {
      const tally = newTally();
      const processedBefore = checkpoint?.processedBefore ?? 0;
      let processedRun = 0;
      let st: ImapSyncState | undefined;
      const saveState = (): void => {
        if (!checkpoint || !st) return;
        checkpoint.save({
          mode: st.mode,
          state: { ...st } as unknown as Record<string, unknown>,
          processed: processedBefore + processedRun,
        });
      };
      const consumeOne = (): boolean => {
        if (signal?.aborted === true) return false;
        if (budget && !budget.tryConsume()) return false;
        processedRun += 1;
        return true;
      };
      /** 已取回邮件的归档计数：超时不能把已下载的邮件丢掉重下（只受数量上限约束）。 */
      const consumeFetched = (): boolean => {
        if (budget && !budget.consumeFetched()) return false;
        processedRun += 1;
        return true;
      };
      // 每处理完一封就落检查点：中途异常或超时不会丢掉已归档的进度。
      const afterOne = (): void => {
        if (processedRun > 0) saveState();
      };
      const stopped = (): boolean => Boolean(signal?.aborted) || budget?.exhausted() === true;

      try {
        const state = await api.state();
        const loaded = parseImapState(checkpoint?.load() ?? null);
        if (loaded && loaded.uidvalidity === state.uidvalidity) {
          st = { ...loaded, uidvalidity: state.uidvalidity, uidnext: state.uidnext };
          if (st.partial && (st.pendingUids[0] !== st.partial.uid || !api.fetchRange)) delete st.partial;
        } else {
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
          st = {
            v: 1,
            mode,
            ...(reset !== undefined ? { reset } : {}),
            uidvalidity: state.uidvalidity,
            uidnext: state.uidnext,
            window: { since: window?.since ?? null, until: window?.until ?? null },
            pendingUids: Array.from(new Set(uids))
              .filter((uid) => Number.isFinite(uid) && uid >= 0)
              .sort((a, b) => a - b),
            listingDone: true,
          };
          // 列举完成后保存一次续传状态
          saveState();
        }

        // 清掉上次遗留、不再被当前续传引用的分段缓存文件
        cleanupStalePartials(
          ctx,
          account,
          st.partial ? partialFilePath(ctx, account, st.uidvalidity, st.partial.uid) : undefined,
        );

        const batchSize = readRateLimitConfig(account).batchSize;
        const remoteIdFor = (uid: number): string => `${st!.uidvalidity}:${uid}`;
        const partialProgress = (): PartialFetchProgress | undefined =>
          st?.partial
            ? {
                uid: st.partial.uid,
                received_bytes: st.partial.offset,
                total_bytes: st.partial.totalSize ?? null,
              }
            : undefined;

        while (st.pendingUids.length > 0) {
          if (stopped()) break;
          // 队首已归档的直接下载前跳过（仍计入本次处理数与预算）
          const firstUid = st.pendingUids[0]!;
          if (isArchived?.(remoteIdFor(firstUid))) {
            if (!consumeOne()) break;
            st.pendingUids.shift();
            if (st.partial?.uid === firstUid) {
              removeFileQuietly(partialFilePath(ctx, account, st.uidvalidity, firstUid));
              delete st.partial;
            }
            tally.preSkipped += 1;
            afterOne();
            continue;
          }

          // 分段取信：处理上次中断的大邮件，每块落盘并保存偏移，预算用尽后下次调用从 offset 续传
          if (st.partial && (st.partial.uid !== firstUid || !api.fetchRange)) delete st.partial;
          if (st.partial) {
            const partial = st.partial;
            const filePath = partialFilePath(ctx, account, st.uidvalidity, partial.uid);
            if (partial.offset > 0) {
              let sizeOk = false;
              try {
                sizeOk = existsSync(filePath) && statSync(filePath).size === partial.offset;
              } catch {
                sizeOk = false;
              }
              if (!sizeOk) {
                // 本地缓存与偏移不一致：从头重新分段
                partial.offset = 0;
                removeFileQuietly(filePath);
              }
            } else {
              removeFileQuietly(filePath);
            }

            let stopSync = false;
            let missing = false;
            let readyRaw: Buffer | undefined;
            let readyFromFile = false;
            while (!stopSync) {
              if (signal?.aborted === true) {
                stopSync = true;
                break;
              }
              if (budget) {
                if (
                  budget.exhausted() ||
                  budget.remainingMs() < IMAP_PARTIAL_MIN_REMAINING_MS ||
                  budget.remainingMessages() <= 0
                ) {
                  stopSync = true;
                  break;
                }
              }
              const timeoutMs = budget ? budget.remainingMs() : undefined;
              let chunk: ImapFetchedChunk;
              try {
                chunk = await api.fetchRange!(partial.uid, partial.offset, IMAP_PARTIAL_CHUNK_BYTES, {
                  ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                  ...(signal !== undefined ? { signal } : {}),
                });
              } catch (err) {
                if (err instanceof ImapFetchInterruptedError) {
                  stopSync = true;
                  break;
                }
                // 其它错误（续期失败/网络/凭据）：保留已缓存的分段与偏移，交给 sync 层报错
                saveState();
                throw err;
              }
              const data = chunk.data;
              if (chunk.missing === true || data === undefined || data.length === 0) {
                if (chunk.missing !== true && partial.offset > 0) {
                  // 服务器返回空片段（通常表示偏移已到末尾）：用已缓存分段完成整封
                  readyFromFile = true;
                  break;
                }
                missing = true;
                break;
              }
              if (chunk.totalSize !== undefined) partial.totalSize = chunk.totalSize;
              if (chunk.internalDate !== undefined && partial.internalDate === undefined) {
                partial.internalDate = chunk.internalDate;
              }
              const totalSize = partial.totalSize;
              // 服务器忽略分段参数直接返回了整封邮件：直接按整封处理，避免拼出重复前缀
              const wholeMessageReturned =
                data.length > IMAP_PARTIAL_CHUNK_BYTES ||
                (partial.offset > 0 && totalSize !== undefined && data.length >= totalSize);
              if (wholeMessageReturned) {
                readyRaw = data;
                break;
              }
              const nextOffset = partial.offset + data.length;
              const isComplete =
                (totalSize !== undefined && nextOffset >= totalSize) ||
                (totalSize === undefined && data.length < IMAP_PARTIAL_CHUNK_BYTES);
              if (isComplete) {
                if (partial.offset === 0) {
                  readyRaw = data;
                } else {
                  try {
                    appendFileSync(filePath, data, { mode: 0o600 });
                  } catch {
                    throw new ProviderError('大邮件分段缓存写入失败，请检查磁盘与权限');
                  }
                  readyFromFile = true;
                }
                break;
              }
              try {
                mkdirSync(dirname(filePath), { recursive: true });
                writeFileSync(filePath, data, { flag: 'a', mode: 0o600 });
              } catch {
                throw new ProviderError('大邮件分段缓存写入失败，请检查磁盘与权限');
              }
              partial.offset = nextOffset;
              // 每块都落检查点：进程中断/宿主超时后也不会丢掉已下载的部分
              saveState();
            }

            if (missing) {
              removeFileQuietly(filePath);
              delete st.partial;
              if (!consumeFetched()) {
                stopSync = true;
              } else {
                st.pendingUids.shift();
                afterOne();
              }
              if (stopSync) break;
              continue;
            }
            if (readyRaw !== undefined || readyFromFile) {
              if (!consumeFetched()) {
                // 数量预算已满（进入分段循环前已确认有名额，理论上不会发生）：重置分段下次重来
                partial.offset = 0;
                removeFileQuietly(filePath);
                saveState();
                stopSync = true;
              } else {
                let raw: Buffer;
                try {
                  raw = readyFromFile ? readFileSync(filePath) : readyRaw!;
                } catch {
                  throw new ProviderError('大邮件分段缓存读取失败，请检查磁盘与权限');
                }
                const internalDate = partial.internalDate;
                removeFileQuietly(filePath);
                delete st.partial;
                try {
                  await ingestOne(ingest, `uid:${partial.uid}`, raw, tally, {
                    remoteId: remoteIdFor(partial.uid),
                    ...(internalDate !== undefined ? { internalDate } : {}),
                  });
                } catch (err) {
                  if (err instanceof RefreshFailedError) {
                    saveState();
                    throw err;
                  }
                  tally.checked += 1;
                  tally.failed += 1;
                }
                st.pendingUids.shift();
                afterOne();
              }
              if (stopSync) break;
              continue;
            }
            // 预算/信号中断：保存当前分段进度，等待下次调用从 offset 续传
            saveState();
            if (stopSync) break;
            continue;
          }

          if (budget && budget.remainingMessages() <= 0) break;

          // 从队首收集最多 batchSize 个未归档 UID（仍留在 pendingUids 中，处理成功后才逐个移除，保证检查点一致）
          const batch: number[] = [];
          let stoppedScan = false;
          let scan = 0;
          while (batch.length < batchSize && scan < st.pendingUids.length) {
            const uid = st.pendingUids[scan]!;
            if (isArchived?.(remoteIdFor(uid))) {
              if (!consumeOne()) {
                stoppedScan = true;
                break;
              }
              st.pendingUids.splice(scan, 1);
              tally.preSkipped += 1;
              afterOne();
              continue;
            }
            batch.push(uid);
            scan += 1;
          }
          if (stoppedScan || batch.length === 0) break;
          // 预取前按剩余数量预算截断（未纳入本批的 UID 留在队列里）
          if (budget) {
            const remaining = budget.remainingMessages();
            if (remaining <= 0) break;
            if (batch.length > remaining) batch.length = remaining;
          }
          if (stopped()) break;

          let fetched: ImapFetchedMessage[];
          let interrupted: ImapFetchInterruptedError | undefined;
          try {
            const remainingBudgetMs = budget ? budget.remainingMs() : undefined;
            const timeoutMs =
              remainingBudgetMs !== undefined ? Math.min(remainingBudgetMs, IMAP_BATCH_FETCH_TIMEOUT_MS) : undefined;
            fetched = await api.fetchMany(batch, {
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
              ...(signal !== undefined ? { signal } : {}),
            });
          } catch (err) {
            if (err instanceof ImapFetchInterruptedError) {
              // 批量取信超时/取消：保留已完整取回的邮件，剩余 UID 交给分段取信续传
              interrupted = err;
              fetched = err.fetched;
            } else if (err instanceof RefreshFailedError) {
              saveState();
              throw err;
            } else if (signal?.aborted === true || budget?.exhausted() === true) {
              // 普通错误发生在预算/取消之后：按未完成留在队列，下轮重试
              saveState();
              break;
            } else {
              for (let index = 0; index < batch.length; index += 1) {
                if (!consumeFetched()) break;
                st.pendingUids.shift();
                tally.checked += 1;
                tally.failed += 1;
                afterOne();
              }
              continue;
            }
          }

          const byUid = new Map(fetched.map((message) => [message.uid, message]));
          let unprocessedIndex = -1;
          for (let index = 0; index < batch.length; index += 1) {
            const uid = batch[index]!;
            const message = byUid.get(uid);
            // 取信被中断时，没取回的 UID 留在队列里，不记为失败
            if (interrupted && !message) {
              unprocessedIndex = index;
              break;
            }
            // 取回后即使已超出时间预算也要归档（consumeFetched 只受数量上限约束）
            if (!consumeFetched()) {
              unprocessedIndex = index;
              break;
            }
            if (!message) {
              // 服务器已不存在的 UID：按已处理计
              st.pendingUids.shift();
              afterOne();
              continue;
            }
            try {
              await ingestOne(ingest, `uid:${uid}`, message.raw, tally, {
                remoteId: remoteIdFor(uid),
                ...(message.internalDate !== undefined ? { internalDate: message.internalDate } : {}),
              });
            } catch (err) {
              if (err instanceof RefreshFailedError) {
                saveState();
                throw err;
              }
              tally.checked += 1;
              tally.failed += 1;
            }
            st.pendingUids.shift();
            afterOne();
          }
          if (unprocessedIndex >= 0) {
            const nextUid = batch[unprocessedIndex]!;
            if (interrupted && !byUid.has(nextUid) && api.fetchRange) {
              // 慢邮件下一轮直接走分段取信（从 0 开始），避免再次整封超时
              st.partial = { uid: nextUid, offset: 0 };
              saveState();
              // 批量取信超时短于整次调用预算时，同一次调用里就能先取几块
              if (!stopped() && (budget ? budget.remainingMs() >= IMAP_PARTIAL_MIN_REMAINING_MS : true)) {
                continue;
              }
            } else {
              saveState();
            }
            break;
          }
          if (interrupted) {
            saveState();
            if (stopped()) break;
            continue;
          }
        }

        const complete = st.pendingUids.length === 0;
        if (complete) {
          return {
            mode: st.mode,
            cursor: { uidvalidity: st.uidvalidity, uidnext: st.uidnext },
            ...(st.reset !== undefined ? { reset: st.reset } : {}),
            checked: tally.checked,
            added: tally.added,
            skipped: tally.skipped,
            failed: tally.failed,
            preSkipped: tally.preSkipped,
            skippedAttachments: tally.skippedAttachments,
            complete: true,
            processed: processedRun,
            remaining: 0,
          };
        }
        saveState();
        const partial = partialProgress();
        return {
          mode: st.mode,
          cursor: { uidvalidity: st.uidvalidity, uidnext: st.uidnext },
          ...(st.reset !== undefined ? { reset: st.reset } : {}),
          checked: tally.checked,
          added: tally.added,
          skipped: tally.skipped,
          failed: tally.failed,
          preSkipped: tally.preSkipped,
          skippedAttachments: tally.skippedAttachments,
          complete: false,
          processed: processedRun,
          remaining: st.pendingUids.length,
          ...(partial !== undefined ? { partial } : {}),
        };
      } finally {
        await api.close().catch(() => undefined);
      }
    },
  };
}
