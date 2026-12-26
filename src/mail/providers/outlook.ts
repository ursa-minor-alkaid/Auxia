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
import { dedupeStrings, ingestOne, newTally, normalizeInternalDate, type MailProvider } from './types.js';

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

export interface OutlookApi {
  getDelta(request: OutlookDeltaRequest): Promise<OutlookDeltaPage>;
  getRaw(id: string): Promise<Buffer>;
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

/** 纯逻辑 provider：可注入 fake OutlookApi 做 410 回退全量测试。 */
export function createOutlookProvider(api: OutlookApi): MailProvider {
  return {
    provider: 'outlook',
    async sync({ cursor, ingest, isArchived, window }): Promise<ProviderSyncResult> {
      const prevDelta = cursor && typeof cursor.deltaLink === 'string' ? cursor.deltaLink : '';
      const legacyDelta = prevDelta !== '' && isLegacyFullMailboxDeltaLink(prevDelta);
      let mode: 'full' | 'incremental' = prevDelta !== '' && !legacyDelta ? 'incremental' : 'full';
      let reset: string | undefined = legacyDelta ? 'delta_scope_changed' : undefined;
      let ids: string[] = [];
      let receivedDateTime: Record<string, string> = {};
      let newDelta: string | null = prevDelta !== '' && !legacyDelta ? prevDelta : null;
      let request: OutlookDeltaRequest = prevDelta !== '' && !legacyDelta ? { deltaLink: prevDelta } : {};

      for (let pages = 0; pages < 1000; pages += 1) {
        let page: OutlookDeltaPage;
        try {
          page = await api.getDelta(request);
        } catch (err) {
          if (mode === 'incremental' && isOutlookDeltaExpired(err)) {
            mode = 'full';
            reset = 'delta_expired';
            ids = [];
            receivedDateTime = {};
            request = {};
            continue;
          }
          throw err;
        }
        // 全量分支在本地按页内 receivedDateTime 过滤；增量分支不套窗口（避免漏新邮件）。
        if (mode === 'full') {
          for (const id of page.messageIds) {
            if (inFullWindow(page.receivedDateTime?.[id], window)) ids.push(id);
          }
        } else {
          ids.push(...page.messageIds);
        }
        if (page.receivedDateTime) receivedDateTime = { ...receivedDateTime, ...page.receivedDateTime };
        if (page.nextLink) {
          request = { nextLink: page.nextLink };
          continue;
        }
        newDelta = page.deltaLink ?? newDelta;
        break;
      }

      ids = dedupeStrings(ids);
      const tally = newTally();
      for (const id of ids) {
        if (isArchived?.(id)) {
          tally.preSkipped += 1;
          continue;
        }
        try {
          const raw = await api.getRaw(id);
          const internalDate = normalizeInternalDate(receivedDateTime[id]);
          await ingestOne(ingest, id, raw, tally, {
            remoteId: id,
            ...(internalDate !== undefined ? { internalDate } : {}),
          });
        } catch (err) {
          if (err instanceof RefreshFailedError) throw err;
          tally.checked += 1;
          tally.failed += 1;
        }
      }

      return {
        mode,
        cursor: newDelta ? { deltaLink: newDelta } : {},
        reset,
        checked: tally.checked,
        added: tally.added,
        skipped: tally.skipped,
        failed: tally.failed,
        preSkipped: tally.preSkipped,
      };
    },
  };
}
