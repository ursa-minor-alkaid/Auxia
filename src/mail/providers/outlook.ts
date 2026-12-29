// Outlook：@azure/msal-node PublicClientApplication（authority 默认 common）+ cachePlugin 持久化 token，
// 同步逻辑基于 Graph deltaLink 增量 / 410（syncStateNotFound）回退全量。
// 仅收件箱：delta 走 /me/mailFolders/inbox/messages/delta（Graph 官方按文件夹 delta 的 well-known 名 inbox）。
// 注意：msal-node 没有 SerializableTokenCache 类（那是 MSAL Python 的），这里用 TokenCache serializer + cachePlugin。
import { existsSync, readFileSync } from 'node:fs';
import { PublicClientApplication, type AuthenticationResult, type ICachePlugin } from '@azure/msal-node';
import type { MailAccountConfig } from '../../core/config.js';
import type { ToolCtx } from '../../tools/types.js';
import { CredentialError, ProviderError, ProviderHttpError, RefreshFailedError } from '../errors.js';
import { createProxyNetworkClient } from '../proxy.js';
import {
  clearRefreshFailed,
  markRefreshFailed,
  readTokenFile,
  resolveOAuthSettings,
  writeTokenFile,
  type OAuthSettings,
} from '../secret.js';
import type { ProviderSyncResult, SyncWindow } from '../types.js';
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

export const OUTLOOK_SCOPES = ['Mail.Read', 'User.Read', 'offline_access'];
const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';
const GRAPH_HOST = 'graph.microsoft.com';
/** 收件箱文件夹的初始 delta 地址（well-known 文件夹名 inbox，$select 保持不变）。 */
export const OUTLOOK_INBOX_DELTA_URL = `${GRAPH_BASE}/me/mailFolders/inbox/messages/delta?$select=id,receivedDateTime,hasAttachments`;

/**
 * 旧版全邮箱 delta 游标（/me/messages/delta）不能用于收件箱增量：
 * 识别出就当作游标失效，重新走一次收件箱全量（靠 msgid 去重）。
 */
export function isLegacyFullMailboxDeltaLink(deltaLink: string): boolean {
  try {
    const url = new URL(deltaLink);
    return url.protocol === 'https:' && url.hostname === GRAPH_HOST && url.pathname.endsWith('/me/messages/delta');
  } catch {
    return false;
  }
}

/**
 * 写入 MSAL token 缓存（原子写、权限 0600），并保留同一文件里已有的 client_id：
 * CLI 首次授权的交互引导会把 client_id 存在这个 token 文件里，缓存写回时不能把它覆盖掉。
 */
export function writeMsalCacheWithClientId(tokenPath: string, serialized: string): void {
  const existing = readTokenFile(tokenPath);
  const existingClientId = typeof existing?.client_id === 'string' ? existing.client_id.trim() : '';
  let record: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(serialized);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      record = parsed as Record<string, unknown>;
    }
  } catch {
    record = {};
  }
  if (existingClientId !== '') record.client_id = existingClientId;
  writeTokenFile(tokenPath, record);
}

export function createMsalApp(settings: OAuthSettings): PublicClientApplication {
  const cachePlugin: ICachePlugin = {
    beforeCacheAccess: async (cacheContext) => {
      if (existsSync(settings.tokenPath)) {
        try {
          const data = readFileSync(settings.tokenPath, 'utf8');
          cacheContext.tokenCache.deserialize(data);
        } catch {
          // 缓存损坏按空缓存处理，下一次静默获取会失败并触发显式重新授权
        }
      }
    },
    afterCacheAccess: async (cacheContext) => {
      if (cacheContext.cacheHasChanged) {
        writeMsalCacheWithClientId(settings.tokenPath, cacheContext.tokenCache.serialize());
      }
    },
  };
  return new PublicClientApplication({
    auth: {
      clientId: settings.clientId,
      authority: settings.authority,
    },
    cache: { cachePlugin },
    ...(settings.proxy !== undefined
      ? { system: { networkClient: createProxyNetworkClient(settings.proxy) } }
      : {}),
  });
}

export interface OutlookDeltaRequest {
  deltaLink?: string;
  nextLink?: string;
}

export interface OutlookDeltaPage {
  messageIds: string[];
  /** 每个消息 id 对应的服务器收到时间（receivedDateTime，原样字符串） */
  receivedDateTime?: Record<string, string>;
  nextLink?: string;
  deltaLink?: string;
}

export interface OutlookMetadataQuery {
  since?: string;
  until?: string;
  from?: string;
  subject?: string;
  keyword?: string;
  limit: number;
}

export interface OutlookMessageMetadata {
  id: string;
  subject: string;
  from: string;
  to: string;
  date: string | null;
  hasAttachments: boolean;
}

export interface OutlookMetadataPage {
  entries: OutlookMessageMetadata[];
  truncated: boolean;
}

export interface OutlookMetadataOptions {
  signal?: AbortSignal;
  deadline?: number;
}

export interface OutlookApi {
  getDelta(request: OutlookDeltaRequest): Promise<OutlookDeltaPage>;
  getRaw(id: string): Promise<Buffer>;
  /** 只查元数据（search 模式）。可选实现。 */
  searchMetadata?(query: OutlookMetadataQuery, options?: OutlookMetadataOptions): Promise<OutlookMetadataPage>;
}

/**
 * 元数据检索 URL：只查收件箱（mailFolders/inbox），按接收时间倒序，$filter 仅带时间范围。
 * from / subject / keyword 由客户端对已取元数据做大小写不敏感子串过滤。
 */
export function buildOutlookMetadataUrl(query: OutlookMetadataQuery, top: number): string {
  const filters: string[] = [];
  if (query.since) filters.push(`receivedDateTime ge ${query.since}T00:00:00Z`);
  if (query.until) filters.push(`receivedDateTime le ${query.until}T23:59:59Z`);
  const params = new URLSearchParams({
    $select: 'id,subject,from,toRecipients,receivedDateTime,hasAttachments',
  });
  if (filters.length > 0) params.set('$filter', filters.join(' and '));
  params.set('$orderby', 'receivedDateTime desc');
  params.set('$top', String(top));
  return `${GRAPH_BASE}/me/mailFolders/inbox/messages?${params.toString()}`;
}

function isAllowedGraphUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && url.hostname === GRAPH_HOST;
  } catch {
    return false;
  }
}

export class HttpOutlookApi implements OutlookApi {
  private readonly pca: PublicClientApplication;
  private readonly tokenPath: string;
  private readonly initialDeltaUrl: string;

  constructor(ctx: ToolCtx, account: MailAccountConfig) {
    const settings = resolveOAuthSettings(ctx, account);
    this.tokenPath = settings.tokenPath;
    if (!existsSync(settings.tokenPath)) {
      throw new CredentialError('Outlook 凭据缺失：请先运行授权 CLI（src/cli/auth.ts）完成 OAuth 授权');
    }
    this.pca = createMsalApp(settings);
    this.initialDeltaUrl = OUTLOOK_INBOX_DELTA_URL;
  }

  private async getToken(forceRefresh = false): Promise<string> {
    try {
      const accounts = await this.pca.getAllAccounts();
      if (!accounts || accounts.length === 0) throw new Error('no cached account');
      const result: AuthenticationResult | null = await this.pca.acquireTokenSilent({
        account: accounts[0]!,
        scopes: OUTLOOK_SCOPES,
        forceRefresh,
      });
      if (!result?.accessToken) throw new Error('empty access token');
      clearRefreshFailed(this.tokenPath);
      return result.accessToken;
    } catch {
      markRefreshFailed(this.tokenPath);
      throw new RefreshFailedError();
    }
  }

  private async fetchWithAuth(url: string, accept: string): Promise<Response> {
    if (!isAllowedGraphUrl(url)) throw new ProviderError('Graph 返回了非预期的地址，已拒绝携带令牌访问');
    let token = await this.getToken();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}`, Accept: accept },
        });
      } catch {
        throw new ProviderError('Microsoft Graph 网络请求失败');
      }
      if (res.status === 401 && attempt === 0) {
        token = await this.getToken(true);
        continue;
      }
      if (!res.ok) {
        let code: string | undefined;
        try {
          const body = (await res.json()) as { error?: { code?: unknown } };
          if (typeof body?.error?.code === 'string') code = body.error.code;
        } catch {
          code = undefined;
        }
        if (res.status === 410 || code === 'syncStateNotFound') {
          throw new ProviderHttpError(410, 'Graph delta 游标已失效（HTTP 410）', code ?? 'syncStateNotFound');
        }
        throw new ProviderHttpError(res.status, `Microsoft Graph 请求失败（HTTP ${res.status}）`, code);
      }
      return res;
    }
    throw new ProviderHttpError(401, 'Microsoft Graph 认证失败（HTTP 401）', 'UNAUTHENTICATED');
  }

  async getDelta(request: OutlookDeltaRequest): Promise<OutlookDeltaPage> {
    let url = this.initialDeltaUrl;
    if (request.deltaLink) url = request.deltaLink;
    else if (request.nextLink) url = request.nextLink;
    const res = await this.fetchWithAuth(url, 'application/json');
    let data: {
      value?: Array<{ id?: unknown; receivedDateTime?: unknown; '@removed'?: unknown }>;
      '@odata.nextLink'?: unknown;
      '@odata.deltaLink'?: unknown;
    };
    try {
      data = (await res.json()) as typeof data;
    } catch {
      throw new ProviderError('Microsoft Graph 返回内容无法解析');
    }
    const messageIds: string[] = [];
    const receivedDateTime: Record<string, string> = {};
    if (Array.isArray(data.value)) {
      for (const item of data.value) {
        if (!item || item['@removed']) continue;
        if (typeof item.id === 'string' && item.id !== '') {
          messageIds.push(item.id);
          if (typeof item.receivedDateTime === 'string' && item.receivedDateTime !== '') {
            receivedDateTime[item.id] = item.receivedDateTime;
          }
        }
      }
    }
    const page: OutlookDeltaPage = { messageIds };
    if (Object.keys(receivedDateTime).length > 0) page.receivedDateTime = receivedDateTime;
    if (typeof data['@odata.nextLink'] === 'string' && data['@odata.nextLink'] !== '') {
      page.nextLink = data['@odata.nextLink'];
    }
    if (typeof data['@odata.deltaLink'] === 'string' && data['@odata.deltaLink'] !== '') {
      page.deltaLink = data['@odata.deltaLink'];
    }
    return page;
  }

  async getRaw(id: string): Promise<Buffer> {
    const url = `${GRAPH_BASE}/me/messages/${encodeURIComponent(id)}/$value`;
    const res = await this.fetchWithAuth(url, 'message/rfc822');
    try {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) throw new Error('empty');
      return buf;
    } catch {
      throw new ProviderError('Microsoft Graph 返回的邮件内容无法读取');
    }
  }

  /**
   * 只查元数据：收件箱 /me/mailFolders/inbox/messages，$select 元数据字段 + $filter 时间范围 + $orderby 倒序，
   * 按 @odata.nextLink 分页；from / subject / keyword 在客户端对已取元数据做子串过滤。
   */
  async searchMetadata(query: OutlookMetadataQuery, options: OutlookMetadataOptions = {}): Promise<OutlookMetadataPage> {
    const top = Math.min(100, Math.max(query.limit, 10));
    let nextUrl: string | undefined = buildOutlookMetadataUrl(query, top);
    const entries: OutlookMessageMetadata[] = [];
    let truncated = false;
    let pages = 0;
    while (nextUrl !== undefined && pages < 10) {
      if (options.signal?.aborted === true || (options.deadline !== undefined && Date.now() >= options.deadline)) {
        truncated = true;
        break;
      }
      const res = await this.fetchWithAuth(nextUrl, 'application/json');
      let data: {
        value?: Array<{
          id?: unknown;
          subject?: unknown;
          from?: { emailAddress?: { name?: unknown; address?: unknown } };
          toRecipients?: Array<{ emailAddress?: { name?: unknown; address?: unknown } }>;
          receivedDateTime?: unknown;
          hasAttachments?: unknown;
        }>;
        '@odata.nextLink'?: unknown;
      };
      try {
        data = (await res.json()) as typeof data;
      } catch {
        throw new ProviderError('Microsoft Graph 返回内容无法解析');
      }
      for (const item of Array.isArray(data.value) ? data.value : []) {
        if (!item || typeof item.id !== 'string' || item.id === '') continue;
        const entry: OutlookMessageMetadata = {
          id: item.id,
          subject: typeof item.subject === 'string' ? item.subject : '',
          from: graphEmailAddress(item.from?.emailAddress),
          to: (Array.isArray(item.toRecipients) ? item.toRecipients : [])
            .map((recipient) => graphEmailAddress(recipient?.emailAddress))
            .filter((value) => value !== '')
            .join(', '),
          date: typeof item.receivedDateTime === 'string' && item.receivedDateTime !== '' ? item.receivedDateTime : null,
          hasAttachments: item.hasAttachments === true,
        };
        if (!matchesMetadataFilters(entry, query)) continue;
        if (entries.length >= query.limit) {
          truncated = true;
          break;
        }
        entries.push(entry);
      }
      if (truncated) break;
      const next = data['@odata.nextLink'];
      nextUrl = typeof next === 'string' && next !== '' ? next : undefined;
      pages += 1;
    }
    if (!truncated && nextUrl !== undefined) truncated = true;
    entries.sort((a, b) => compareMetadataEntries({ date: a.date, remoteId: a.id }, { date: b.date, remoteId: b.id }));
    return { entries, truncated };
  }
}

function graphEmailAddress(address: { name?: unknown; address?: unknown } | undefined): string {
  if (!address) return '';
  const name = typeof address.name === 'string' ? address.name.trim() : '';
  const email = typeof address.address === 'string' ? address.address.trim() : '';
  if (name !== '' && email !== '') return `${name} <${email}>`;
  return email !== '' ? email : name;
}

export function isOutlookDeltaExpired(err: unknown): boolean {
  return (
    err instanceof ProviderHttpError &&
    (err.status === 410 || err.code === 'syncStateNotFound' || err.code === 'SyncStateNotFound')
  );
}

/** 全量分支本地过滤：按页里带回的 receivedDateTime（服务器收到时间）判断是否落在窗口内。 */
function inFullWindow(received: string | undefined, window: SyncWindow | undefined): boolean {
  if (!window || (window.since === null && window.until === null)) return true;
  if (received === undefined || received === '') return true;
  const ts = Date.parse(received);
  if (Number.isNaN(ts)) return true;
  if (window.since !== null) {
    const start = Date.parse(`${window.since}T00:00:00.000Z`);
    if (!Number.isNaN(start) && ts < start) return false;
  }
  if (window.until !== null) {
    const end = Date.parse(`${window.until}T23:59:59.999Z`);
    if (!Number.isNaN(end) && ts > end) return false;
  }
  return true;
}

interface OutlookPendingItem {
  id: string;
  receivedDateTime?: string;
}

interface OutlookSyncState {
  v: 1;
  mode: 'full' | 'incremental';
  reset?: string;
  /** 本批同步开始时的库内游标（增量 deltaLink） */
  baseDelta: string;
  window: { since: string | null; until: string | null };
  /** 已列举但尚未处理完的邮件（含收到时间） */
  pending: OutlookPendingItem[];
  /** 下一页链接 */
  nextLink?: string;
  newDelta: string;
  listingStarted: boolean;
  listingDone: boolean;
}

function parseOutlookState(raw: Record<string, unknown> | null): OutlookSyncState | null {
  if (!raw || raw.v !== 1) return null;
  if (raw.mode !== 'full' && raw.mode !== 'incremental') return null;
  if (typeof raw.baseDelta !== 'string' || typeof raw.newDelta !== 'string') return null;
  if (!Array.isArray(raw.pending) || typeof raw.listingDone !== 'boolean' || typeof raw.listingStarted !== 'boolean') {
    return null;
  }
  const pending: OutlookPendingItem[] = [];
  for (const item of raw.pending) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.id !== 'string' || record.id === '') continue;
    pending.push({
      id: record.id,
      ...(typeof record.receivedDateTime === 'string' ? { receivedDateTime: record.receivedDateTime } : {}),
    });
  }
  const win =
    raw.window && typeof raw.window === 'object' && !Array.isArray(raw.window)
      ? (raw.window as Record<string, unknown>)
      : {};
  return {
    v: 1,
    mode: raw.mode,
    ...(typeof raw.reset === 'string' ? { reset: raw.reset } : {}),
    baseDelta: raw.baseDelta,
    window: {
      since: typeof win.since === 'string' ? win.since : null,
      until: typeof win.until === 'string' ? win.until : null,
    },
    pending,
    ...(typeof raw.nextLink === 'string' && raw.nextLink !== '' ? { nextLink: raw.nextLink } : {}),
    newDelta: raw.newDelta,
    listingStarted: raw.listingStarted,
    listingDone: raw.listingDone,
  };
}

/** 纯逻辑 provider：可注入 fake OutlookApi 做 410 回退全量测试。 */
export function createOutlookProvider(api: OutlookApi): MailProvider {
  return {
    provider: 'outlook',
    async searchMetadata({ query, signal, deadline }): Promise<MetadataPage> {
      if (signal?.aborted === true) return { entries: [], truncated: false };
      if (!api.searchMetadata) throw new ProviderError('Outlook 元数据检索不可用');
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
      return { raw: await api.getRaw(remoteId) };
    },
    async sync({ cursor, ingest, isArchived, window, budget, signal, checkpoint }): Promise<ProviderSyncResult> {
      const tally = newTally();
      const loaded = parseOutlookState(checkpoint?.load() ?? null);
      let st: OutlookSyncState;
      if (loaded) {
        st = loaded;
      } else {
        const prevDelta = cursor && typeof cursor.deltaLink === 'string' ? cursor.deltaLink : '';
        const legacyDelta = prevDelta !== '' && isLegacyFullMailboxDeltaLink(prevDelta);
        st = {
          v: 1,
          mode: prevDelta !== '' && !legacyDelta ? 'incremental' : 'full',
          ...(legacyDelta ? { reset: 'delta_scope_changed' } : {}),
          baseDelta: prevDelta,
          window: { since: window?.since ?? null, until: window?.until ?? null },
          pending: [],
          newDelta: prevDelta !== '' && !legacyDelta ? prevDelta : '',
          listingStarted: false,
          listingDone: false,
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
        if (st.pending.length === 0 && !st.listingDone) {
          if (stopped()) break;
          let request: OutlookDeltaRequest;
          if (st.nextLink) request = { nextLink: st.nextLink };
          else if (st.mode === 'incremental' && !st.listingStarted) request = { deltaLink: st.baseDelta };
          else request = {};
          let page: OutlookDeltaPage;
          try {
            page = await api.getDelta(request);
          } catch (err) {
            if (st.mode === 'incremental' && isOutlookDeltaExpired(err)) {
              st = {
                v: 1,
                mode: 'full',
                reset: 'delta_expired',
                baseDelta: st.baseDelta,
                window: st.window,
                pending: [],
                newDelta: '',
                listingStarted: false,
                listingDone: false,
              };
              continue;
            }
            throw err;
          }
          st.listingStarted = true;
          for (const id of page.messageIds) {
            const received = page.receivedDateTime?.[id];
            // 全量分支在本地按页内 receivedDateTime 过滤；增量分支不套窗口（避免漏新邮件）。
            if (st.mode === 'full' && !inFullWindow(received, st.window)) continue;
            if (st.pending.some((item) => item.id === id)) continue;
            st.pending.push(
              received !== undefined && received !== ''
                ? { id, receivedDateTime: received }
                : { id },
            );
          }
          if (page.deltaLink) st.newDelta = page.deltaLink;
          if (page.nextLink) {
            st.nextLink = page.nextLink;
          } else {
            delete st.nextLink;
            st.listingDone = true;
          }
          saveState();
          continue;
        }
        if (st.pending.length === 0) break;
        if (signal?.aborted === true) break;
        if (!consumeOne()) break;
        const item = st.pending[0]!;
        if (isArchived?.(item.id)) {
          st.pending.shift();
          tally.preSkipped += 1;
          afterOne();
          continue;
        }
        try {
          const raw = await api.getRaw(item.id);
          const internalDate = normalizeInternalDate(item.receivedDateTime);
          await ingestOne(ingest, item.id, raw, tally, {
            remoteId: item.id,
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
        st.pending.shift();
        afterOne();
      }

      const complete = st.pending.length === 0 && st.listingDone;
      const cursorOut = st.newDelta !== '' ? { deltaLink: st.newDelta } : {};
      if (complete) {
        return {
          mode: st.mode,
          cursor: cursorOut,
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
        cursor: cursorOut,
        ...(st.reset !== undefined ? { reset: st.reset } : {}),
        checked: tally.checked,
        added: tally.added,
        skipped: tally.skipped,
        failed: tally.failed,
        preSkipped: tally.preSkipped,
        skippedAttachments: tally.skippedAttachments,
        complete: false,
        processed: processedRun,
        remaining: st.listingDone ? st.pending.length : null,
      };
    },
  };
}
