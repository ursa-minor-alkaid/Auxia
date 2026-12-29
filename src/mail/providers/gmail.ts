// Gmail：google-auth-library（OAuth2Client，PKCE + 回环重定向在 CLI 授权中完成），
// 同步逻辑基于 historyId 增量 / 404 回退全量；游标持久化由 sync 核心负责。
import { OAuth2Client } from 'google-auth-library';
import type { MailAccountConfig } from '../../core/config.js';
import type { ToolCtx } from '../../tools/types.js';
import { CredentialError, ProviderError, ProviderHttpError, RefreshFailedError } from '../errors.js';
import { clearRefreshFailed, markRefreshFailed, readTokenFile, resolveOAuthSettings, writeTokenFile } from '../secret.js';
import type { ProviderSyncResult } from '../types.js';
import {
  compareMetadataEntries,
  dedupeStrings,
  ingestOne,
  matchesMetadataFilters,
  newTally,
  normalizeInternalDate,
  type MailProvider,
  type MetadataEntry,
  type MetadataPage,
} from './types.js';

export const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

export interface GmailHistoryResult {
  messageIds: string[];
  lastHistoryId: string | null;
}

export interface GmailRawMessage {
  raw: Buffer;
  /** 服务器收到时间（ISO 8601）；响应里没有 internalDate 时不带。 */
  internalDate?: string;
}

export interface GmailListOptions {
  /** 全量窗口下界（YYYY-MM-DD，服务器收到时间）→ q=after:YYYY/MM/DD */
  since?: string;
  /** 全量窗口上界（YYYY-MM-DD）→ q=before:YYYY/MM/DD */
  until?: string;
  pageToken?: string;
}

export interface GmailMessageListPage {
  ids: string[];
  nextPageToken?: string;
}

export interface GmailHistoryPageOptions {
  startHistoryId: string;
  pageToken?: string;
}

export interface GmailHistoryPage {
  messageIds: string[];
  /** 本页最大 historyId（无则 null） */
  lastHistoryId: string | null;
  nextPageToken?: string;
}

export interface GmailMetadataQuery {
  since?: string;
  until?: string;
  from?: string;
  subject?: string;
  keyword?: string;
  limit: number;
}

export interface GmailMessageMetadata {
  id: string;
  subject: string;
  from: string;
  to: string;
  /** 服务器收到时间（ISO 8601）；未知时 null */
  date: string | null;
  hasAttachments: boolean;
}

export interface GmailMetadataPage {
  entries: GmailMessageMetadata[];
  truncated: boolean;
}

export interface GmailMetadataOptions {
  signal?: AbortSignal;
  deadline?: number;
}

export interface GmailApi {
  getProfile(): Promise<{ historyId: string }>;
  listHistory(startHistoryId: string): Promise<GmailHistoryResult>;
  /** 分页枚举历史（可选实现；未实现时回退 listHistory 一次性返回） */
  listHistoryPage?(options: GmailHistoryPageOptions): Promise<GmailHistoryPage>;
  listMessageIds(options?: GmailListOptions): Promise<string[]>;
  /** 分页枚举全量 ID（可选实现；未实现时回退 listMessageIds 一次性返回） */
  listMessageIdsPage?(options: GmailListOptions): Promise<GmailMessageListPage>;
  getRaw(id: string): Promise<GmailRawMessage>;
  /** 只查元数据（search 模式；不请求 format=raw）。可选实现。 */
  searchMetadata?(query: GmailMetadataQuery, options?: GmailMetadataOptions): Promise<GmailMetadataPage>;
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export class HttpGmailApi implements GmailApi {
  private readonly client: OAuth2Client;
  private readonly tokenPath: string;
  private lastPersisted = '';

  constructor(ctx: ToolCtx, account: MailAccountConfig) {
    const settings = resolveOAuthSettings(ctx, account);
    this.tokenPath = settings.tokenPath;
    const tokenData = readTokenFile(settings.tokenPath);
    if (!tokenData) {
      throw new CredentialError('Gmail 凭据缺失：请先运行授权 CLI（src/cli/auth.ts）完成 OAuth 授权');
    }
    const refreshToken = stringField(tokenData.refresh_token) ?? stringField(tokenData.refreshToken);
    if (!refreshToken) {
      throw new CredentialError('Gmail 凭据不完整（缺少 refresh_token）：请重新运行授权 CLI');
    }
    this.client = new OAuth2Client({
      clientId: settings.clientId,
      clientSecret: settings.clientSecret === '' ? undefined : settings.clientSecret,
    });
    const credentials = {
      access_token: stringField(tokenData.access_token),
      refresh_token: refreshToken,
      expiry_date: numberField(tokenData.expiry_date),
      scope: stringField(tokenData.scope),
      token_type: stringField(tokenData.token_type) ?? 'Bearer',
    };
    this.client.setCredentials(credentials);
    this.lastPersisted = JSON.stringify(credentials);
  }

  private persistCredentials(): void {
    const c = this.client.credentials;
    const snapshot = {
      access_token: c.access_token ?? undefined,
      refresh_token: c.refresh_token ?? undefined,
      expiry_date: typeof c.expiry_date === 'number' ? c.expiry_date : undefined,
      scope: c.scope ?? undefined,
      token_type: c.token_type ?? 'Bearer',
    };
    const serialized = JSON.stringify(snapshot);
    if (serialized === this.lastPersisted) return;
    this.lastPersisted = serialized;
    const existing = readTokenFile(this.tokenPath) ?? {};
    writeTokenFile(this.tokenPath, {
      ...existing,
      provider: 'gmail',
      ...snapshot,
    });
  }

  private async getAccessToken(forceRefresh = false): Promise<string> {
    try {
      if (forceRefresh) {
        const refreshed = await this.client.refreshAccessToken();
        this.client.setCredentials({ ...this.client.credentials, ...refreshed.credentials });
        const token = refreshed.credentials.access_token;
        if (!token) throw new Error('empty access token');
        this.persistCredentials();
        clearRefreshFailed(this.tokenPath);
        return token;
      }
      const res = await this.client.getAccessToken();
      if (!res.token) throw new Error('empty access token');
      this.persistCredentials();
      clearRefreshFailed(this.tokenPath);
      return res.token;
    } catch {
      markRefreshFailed(this.tokenPath);
      throw new RefreshFailedError();
    }
  }

  private async requestJson<T>(url: string): Promise<T> {
    let token = await this.getAccessToken();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        });
      } catch {
        throw new ProviderError('Gmail API 网络请求失败');
      }
      if (res.status === 401 && attempt === 0) {
        token = await this.getAccessToken(true);
        continue;
      }
      if (!res.ok) {
        let code: string | undefined;
        try {
          const body = (await res.json()) as { error?: { status?: unknown } };
          code = stringField(body?.error?.status);
        } catch {
          code = undefined;
        }
        throw new ProviderHttpError(res.status, `Gmail API 请求失败（HTTP ${res.status}）`, code);
      }
      try {
        return (await res.json()) as T;
      } catch {
        throw new ProviderError('Gmail API 返回内容无法解析');
      }
    }
    throw new ProviderHttpError(401, 'Gmail API 认证失败（HTTP 401）', 'UNAUTHENTICATED');
  }

  async getProfile(): Promise<{ historyId: string }> {
    const data = await this.requestJson<{ historyId?: unknown }>(`${GMAIL_API_BASE}/profile`);
    const historyId = stringField(data.historyId);
    if (!historyId) throw new ProviderError('Gmail profile 缺少 historyId');
    return { historyId };
  }

  async listHistoryPage(options: GmailHistoryPageOptions): Promise<GmailHistoryPage> {
    const messageIds: string[] = [];
    let lastHistoryId: bigint | null = null;
    let lastHistoryText: string | null = null;
    const params = new URLSearchParams({
      startHistoryId: options.startHistoryId,
      // 只拉收件箱新增：其它标签 / 垃圾箱 / 已删除的变化不进入归档。
      labelId: 'INBOX',
      maxResults: '500',
    });
    // 同时拉 messageAdded 与 labelAdded：从垃圾箱 / 归档等位置移回收件箱只产生 labelAdded。
    params.append('historyTypes', 'messageAdded');
    params.append('historyTypes', 'labelAdded');
    if (options.pageToken) params.set('pageToken', options.pageToken);
    const data = await this.requestJson<{
      history?: Array<{
        id?: unknown;
        messagesAdded?: Array<{ message?: { id?: unknown } }>;
        labelsAdded?: Array<{
          message?: { id?: unknown; labelIds?: unknown };
          messageId?: unknown;
          labelIds?: unknown;
        }>;
      }>;
      nextPageToken?: unknown;
    }>(`${GMAIL_API_BASE}/history?${params.toString()}`);
    if (Array.isArray(data.history)) {
      for (const item of data.history) {
        const idText = typeof item.id === 'string' ? item.id : undefined;
        if (idText && /^\d+$/.test(idText)) {
          const idNum = BigInt(idText);
          if (lastHistoryId === null || idNum > lastHistoryId) {
            lastHistoryId = idNum;
            lastHistoryText = idText;
          }
        }
        if (Array.isArray(item.messagesAdded)) {
          for (const added of item.messagesAdded) {
            const id = added?.message?.id;
            if (typeof id === 'string' && id !== '') messageIds.push(id);
          }
        }
        if (Array.isArray(item.labelsAdded)) {
          for (const added of item.labelsAdded) {
            const labels = Array.isArray(added?.labelIds)
              ? added.labelIds
              : Array.isArray(added?.message?.labelIds)
                ? added.message.labelIds
                : [];
            if (!labels.includes('INBOX')) continue;
            const id =
              typeof added?.messageId === 'string'
                ? added.messageId
                : typeof added?.message?.id === 'string'
                  ? added.message.id
                  : undefined;
            if (id !== undefined && id !== '') messageIds.push(id);
          }
        }
      }
    }
    const next = stringField(data.nextPageToken);
    return {
      messageIds: dedupeStrings(messageIds),
      lastHistoryId: lastHistoryText,
      ...(next ? { nextPageToken: next } : {}),
    };
  }

  async listHistory(startHistoryId: string): Promise<GmailHistoryResult> {
    const messageIds: string[] = [];
    let lastHistoryId: string | null = null;
    let pageToken: string | undefined;
    for (let page = 0; page < 10_000; page += 1) {
      const result = await this.listHistoryPage({
        startHistoryId,
        ...(pageToken ? { pageToken } : {}),
      });
      messageIds.push(...result.messageIds);
      if (result.lastHistoryId !== null) {
        lastHistoryId = maxHistoryId(lastHistoryId ?? '', result.lastHistoryId) || null;
      }
      if (!result.nextPageToken) break;
      pageToken = result.nextPageToken;
    }
    return { messageIds: dedupeStrings(messageIds), lastHistoryId };
  }

  /**
   * Gmail 日期查询按官方语法：`after:YYYY/MM/DD` / `before:YYYY/MM/DD`（服务器收到时间，按天）。
   * 仅全量分支传入窗口；增量只走 history。
   */
  async listMessageIdsPage(options: GmailListOptions = {}): Promise<GmailMessageListPage> {
    const ids: string[] = [];
    const qParts: string[] = [];
    if (options.since) qParts.push(`after:${options.since.replace(/-/g, '/')}`);
    if (options.until) qParts.push(`before:${options.until.replace(/-/g, '/')}`);
    const q = qParts.join(' ');
    // 仅收件箱：labelIds=INBOX，不带 includeSpamTrash（垃圾箱 / 已删除 / 其它标签均不扫）。
    const params = new URLSearchParams({ maxResults: '500', labelIds: 'INBOX' });
    if (q !== '') params.set('q', q);
    if (options.pageToken) params.set('pageToken', options.pageToken);
    const data = await this.requestJson<{ messages?: Array<{ id?: unknown }>; nextPageToken?: unknown }>(
      `${GMAIL_API_BASE}/messages?${params.toString()}`,
    );
    if (Array.isArray(data.messages)) {
      for (const msg of data.messages) {
        if (typeof msg?.id === 'string' && msg.id !== '') ids.push(msg.id);
      }
    }
    const next = stringField(data.nextPageToken);
    return { ids, ...(next ? { nextPageToken: next } : {}) };
  }

  async listMessageIds(options: GmailListOptions = {}): Promise<string[]> {
    const ids: string[] = [];
    let pageToken: string | undefined = options.pageToken;
    for (let page = 0; page < 10_000; page += 1) {
      const result = await this.listMessageIdsPage({
        ...(options.since ? { since: options.since } : {}),
        ...(options.until ? { until: options.until } : {}),
        ...(pageToken ? { pageToken } : {}),
      });
      ids.push(...result.ids);
      if (!result.nextPageToken) break;
      pageToken = result.nextPageToken;
    }
    return ids;
  }

  async getRaw(id: string): Promise<GmailRawMessage> {
    const data = await this.requestJson<{ raw?: unknown; internalDate?: unknown }>(
      `${GMAIL_API_BASE}/messages/${encodeURIComponent(id)}?format=raw`,
    );
    if (typeof data.raw !== 'string' || data.raw === '') {
      throw new ProviderError('Gmail 邮件内容缺少 raw 字段');
    }
    const raw = Buffer.from(data.raw, 'base64url');
    const internalDate = normalizeInternalDate(data.internalDate);
    return internalDate !== undefined ? { raw, internalDate } : { raw };
  }

  /**
   * 只查元数据：messages.list（INBOX + q）→ 逐条 messages/{id}?format=metadata&metadataHeaders=Subject&From&To&Date。
   * 绝不请求 format=raw，也不下载正文与附件。
   */
  async searchMetadata(query: GmailMetadataQuery, options: GmailMetadataOptions = {}): Promise<GmailMetadataPage> {
    const qParts: string[] = [];
    if (query.since) qParts.push(`after:${query.since.replace(/-/g, '/')}`);
    if (query.until) qParts.push(`before:${query.until.replace(/-/g, '/')}`);
    if (query.from && query.from.trim() !== '') qParts.push(`from:${quoteGmailTerm(query.from)}`);
    if (query.subject && query.subject.trim() !== '') qParts.push(`subject:${quoteGmailTerm(query.subject)}`);
    if (query.keyword && query.keyword.trim() !== '') qParts.push(quoteGmailTerm(query.keyword));
    const q = qParts.join(' ');
    const params = new URLSearchParams({
      maxResults: String(Math.min(500, Math.max(query.limit * 2, query.limit))),
      labelIds: 'INBOX',
    });
    if (q !== '') params.set('q', q);
    const listData = await this.requestJson<{ messages?: Array<{ id?: unknown }>; nextPageToken?: unknown }>(
      `${GMAIL_API_BASE}/messages?${params.toString()}`,
    );
    const ids: string[] = [];
    if (Array.isArray(listData.messages)) {
      for (const msg of listData.messages) {
        if (typeof msg?.id === 'string' && msg.id !== '') ids.push(msg.id);
      }
    }
    let truncated = stringField(listData.nextPageToken) !== undefined;
    const entries: GmailMessageMetadata[] = [];
    for (const id of ids) {
      if (options.signal?.aborted === true) {
        truncated = true;
        break;
      }
      if (options.deadline !== undefined && Date.now() >= options.deadline) {
        truncated = true;
        break;
      }
      const metadataParams = new URLSearchParams({ format: 'metadata' });
      for (const header of ['Subject', 'From', 'To', 'Date']) metadataParams.append('metadataHeaders', header);
      const detail = await this.requestJson<{
        internalDate?: unknown;
        payload?: { headers?: Array<{ name?: unknown; value?: unknown }> };
      }>(`${GMAIL_API_BASE}/messages/${encodeURIComponent(id)}?${metadataParams.toString()}`);
      const headers = detail.payload?.headers ?? [];
      const date = normalizeInternalDate(detail.internalDate) ?? null;
      const entry: GmailMessageMetadata = {
        id,
        subject: gmailHeaderValue(headers, 'Subject'),
        from: gmailHeaderValue(headers, 'From'),
        to: gmailHeaderValue(headers, 'To'),
        date,
        // format=metadata 只返回头信息，无法得知附件；Gmail 元数据检索固定为 false。
        hasAttachments: false,
      };
      if (!matchesMetadataFilters(entry, query)) continue;
      if (entries.length >= query.limit) {
        truncated = true;
        break;
      }
      entries.push(entry);
    }
    entries.sort((a, b) => compareMetadataEntries({ date: a.date, remoteId: a.id }, { date: b.date, remoteId: b.id }));
    return { entries, truncated };
  }
}

function quoteGmailTerm(value: string): string {
  const trimmed = value.trim();
  if (trimmed === '') return '';
  return /\s/.test(trimmed) ? `"${trimmed.replace(/"/g, ' ')}"` : trimmed;
}

function gmailHeaderValue(headers: ReadonlyArray<{ name?: unknown; value?: unknown }>, name: string): string {
  const lower = name.toLowerCase();
  for (const header of headers) {
    if (typeof header?.name === 'string' && header.name.toLowerCase() === lower && typeof header.value === 'string') {
      return header.value;
    }
  }
  return '';
}

export function isGmailHistoryExpired(err: unknown): boolean {
  return err instanceof ProviderHttpError && err.status === 404;
}

function maxHistoryId(base: string, candidate: string | null | undefined): string {
  if (candidate === null || candidate === undefined || candidate === '') return base;
  if (base === '') return candidate;
  try {
    return BigInt(candidate) > BigInt(base) ? candidate : base;
  } catch {
    return base;
  }
}

interface GmailSyncState {
  v: 1;
  mode: 'full' | 'incremental';
  reset?: string;
  /** 本批同步开始时的库内游标（增量 startHistoryId） */
  baseHistoryId: string;
  window: { since: string | null; until: string | null };
  /** 已列举但尚未处理完的 ID */
  pendingIds: string[];
  /** 下一步列举的页令牌 */
  pageToken?: string;
  listingDone: boolean;
  /** 全量开始拿到的 profile historyId */
  profileHistoryId?: string;
  newHistoryId: string;
  /** 增量批是否见过任何 ID（未见过时用 profile 推进游标） */
  sawIds: boolean;
}

function parseGmailState(raw: Record<string, unknown> | null): GmailSyncState | null {
  if (!raw || raw.v !== 1) return null;
  if (raw.mode !== 'full' && raw.mode !== 'incremental') return null;
  if (typeof raw.baseHistoryId !== 'string' || typeof raw.newHistoryId !== 'string') return null;
  if (!Array.isArray(raw.pendingIds) || typeof raw.listingDone !== 'boolean') return null;
  const win =
    raw.window && typeof raw.window === 'object' && !Array.isArray(raw.window)
      ? (raw.window as Record<string, unknown>)
      : {};
  return {
    v: 1,
    mode: raw.mode,
    ...(typeof raw.reset === 'string' ? { reset: raw.reset } : {}),
    baseHistoryId: raw.baseHistoryId,
    window: {
      since: typeof win.since === 'string' ? win.since : null,
      until: typeof win.until === 'string' ? win.until : null,
    },
    pendingIds: raw.pendingIds.filter((item): item is string => typeof item === 'string'),
    ...(typeof raw.pageToken === 'string' && raw.pageToken !== '' ? { pageToken: raw.pageToken } : {}),
    listingDone: raw.listingDone,
    ...(typeof raw.profileHistoryId === 'string' ? { profileHistoryId: raw.profileHistoryId } : {}),
    newHistoryId: raw.newHistoryId,
    sawIds: raw.sawIds === true,
  };
}

/** 纯逻辑 provider：可注入 fake GmailApi 做游标失效回退测试。 */
export function createGmailProvider(api: GmailApi): MailProvider {
  return {
    provider: 'gmail',
    async searchMetadata({ query, signal, deadline }): Promise<MetadataPage> {
      if (signal?.aborted === true) return { entries: [], truncated: false };
      if (!api.searchMetadata) throw new ProviderError('Gmail 元数据检索不可用');
      const page = await api.searchMetadata(query, {
        ...(signal !== undefined ? { signal } : {}),
        ...(deadline !== undefined ? { deadline } : {}),
      });
      const entries: MetadataEntry[] = page.entries
        .filter((entry) => matchesMetadataFilters(entry, query))
        .map((entry) => ({
          remoteId: entry.id,
          date: entry.date,
          from: entry.from,
          to: entry.to,
          subject: entry.subject,
          hasAttachments: entry.hasAttachments,
        }));
      entries.sort(compareMetadataEntries);
      let truncated = page.truncated;
      if (entries.length > query.limit) {
        entries.length = query.limit;
        truncated = true;
      }
      return { entries, truncated };
    },
    async fetchRawById(remoteId: string) {
      const fetched = await api.getRaw(remoteId);
      return {
        raw: fetched.raw,
        ...(fetched.internalDate !== undefined ? { internalDate: fetched.internalDate } : {}),
      };
    },
    async sync({ cursor, ingest, isArchived, window, budget, signal, checkpoint }): Promise<ProviderSyncResult> {
      const tally = newTally();
      const prevHistory = cursor && typeof cursor.historyId === 'string' ? cursor.historyId : '';
      const loaded = parseGmailState(checkpoint?.load() ?? null);
      let st: GmailSyncState;
      if (loaded) {
        st = loaded;
      } else {
        st = {
          v: 1,
          mode: prevHistory !== '' ? 'incremental' : 'full',
          baseHistoryId: prevHistory,
          window: { since: window?.since ?? null, until: window?.until ?? null },
          pendingIds: [],
          listingDone: false,
          newHistoryId: prevHistory,
          sawIds: false,
        };
      }
      let processedRun = 0;
      const processedBefore = checkpoint?.processedBefore ?? 0;
      const saveState = (): void => {
        checkpoint?.save({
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
      const afterOne = (): void => {
        if (processedRun > 0 && processedRun % 20 === 0) saveState();
      };
      const stopped = (): boolean => Boolean(signal?.aborted) || budget?.exhausted() === true;

      for (let guard = 0; guard < 1_000_000; guard += 1) {
        if (st.pendingIds.length === 0 && !st.listingDone) {
          if (stopped()) break;
          if (st.mode === 'full') {
            if (st.profileHistoryId === undefined) {
              if (stopped()) break;
              const profile = await api.getProfile();
              st.profileHistoryId = profile.historyId;
              st.newHistoryId = maxHistoryId(st.baseHistoryId, profile.historyId);
            }
            const options: GmailListOptions = {};
            if (st.window.since !== null) options.since = st.window.since;
            if (st.window.until !== null) options.until = st.window.until;
            if (api.listMessageIdsPage) {
              if (st.pageToken) options.pageToken = st.pageToken;
              const page = await api.listMessageIdsPage(options);
              st.pendingIds = dedupeStrings([...st.pendingIds, ...page.ids]);
              if (page.nextPageToken) {
                st.pageToken = page.nextPageToken;
              } else {
                delete st.pageToken;
                st.listingDone = true;
              }
            } else {
              const ids = await api.listMessageIds(options);
              st.pendingIds = dedupeStrings([...st.pendingIds, ...ids]);
              delete st.pageToken;
              st.listingDone = true;
            }
            saveState();
          } else {
            let page: GmailHistoryPage;
            try {
              if (api.listHistoryPage) {
                page = await api.listHistoryPage({
                  startHistoryId: st.baseHistoryId,
                  ...(st.pageToken ? { pageToken: st.pageToken } : {}),
                });
              } else {
                const history = await api.listHistory(st.baseHistoryId);
                page = { messageIds: history.messageIds, lastHistoryId: history.lastHistoryId };
              }
            } catch (err) {
              if (!isGmailHistoryExpired(err)) throw err;
              st = {
                v: 1,
                mode: 'full',
                reset: 'history_expired',
                baseHistoryId: st.baseHistoryId,
                window: st.window,
                pendingIds: [],
                listingDone: false,
                newHistoryId: st.newHistoryId,
                sawIds: false,
              };
              continue;
            }
            st.pendingIds = dedupeStrings([...st.pendingIds, ...page.messageIds]);
            st.newHistoryId = maxHistoryId(st.newHistoryId, page.lastHistoryId ?? st.newHistoryId);
            if (page.messageIds.length > 0) st.sawIds = true;
            if (page.nextPageToken) {
              st.pageToken = page.nextPageToken;
            } else {
              delete st.pageToken;
              st.listingDone = true;
            }
            saveState();
          }
          continue;
        }
        if (st.pendingIds.length === 0) break;
        if (signal?.aborted === true) break;
        if (!consumeOne()) break;
        const id = st.pendingIds[0]!;
        if (isArchived?.(id)) {
          st.pendingIds.shift();
          tally.preSkipped += 1;
          afterOne();
          continue;
        }
        try {
          const fetched = await api.getRaw(id);
          await ingestOne(ingest, id, fetched.raw, tally, {
            remoteId: id,
            ...(fetched.internalDate !== undefined ? { internalDate: fetched.internalDate } : {}),
          });
        } catch (err) {
          if (err instanceof RefreshFailedError) {
            saveState();
            throw err;
          }
          tally.checked += 1;
          tally.failed += 1;
        }
        st.pendingIds.shift();
        afterOne();
      }

      const complete = st.pendingIds.length === 0 && st.listingDone;
      if (complete) {
        if (st.mode === 'incremental') {
          if (!st.sawIds) {
            // 空增量里游标可能停在原值：用 profile 的最新 historyId 推进，但绝不倒退。
            const profile = await api.getProfile();
            st.newHistoryId = maxHistoryId(st.baseHistoryId, profile.historyId);
          } else {
            st.newHistoryId = maxHistoryId(st.baseHistoryId, st.newHistoryId);
          }
        } else if (st.profileHistoryId === undefined) {
          const profile = await api.getProfile();
          st.profileHistoryId = profile.historyId;
          st.newHistoryId = maxHistoryId(st.baseHistoryId, profile.historyId);
        }
        return {
          mode: st.mode,
          cursor: { historyId: st.newHistoryId },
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
      return {
        mode: st.mode,
        cursor: { historyId: st.newHistoryId },
        ...(st.reset !== undefined ? { reset: st.reset } : {}),
        checked: tally.checked,
        added: tally.added,
        skipped: tally.skipped,
        failed: tally.failed,
        preSkipped: tally.preSkipped,
        skippedAttachments: tally.skippedAttachments,
        complete: false,
        processed: processedRun,
        remaining: st.listingDone ? st.pendingIds.length : null,
      };
    },
  };
}
