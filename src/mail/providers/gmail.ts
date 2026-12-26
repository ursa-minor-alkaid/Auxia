// Gmail：google-auth-library（OAuth2Client，PKCE + 回环重定向在 CLI 授权中完成），
// 同步逻辑基于 historyId 增量 / 404 回退全量；游标持久化由 sync 核心负责。
import { OAuth2Client } from 'google-auth-library';
import type { MailAccountConfig } from '../../core/config.js';
import type { ToolCtx } from '../../tools/types.js';
import { CredentialError, ProviderError, ProviderHttpError, RefreshFailedError } from '../errors.js';
import { clearRefreshFailed, markRefreshFailed, readTokenFile, resolveOAuthSettings, writeTokenFile } from '../secret.js';
import type { ProviderSyncResult } from '../types.js';
import { dedupeStrings, ingestOne, newTally, normalizeInternalDate, type MailProvider } from './types.js';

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

export interface GmailApi {
  getProfile(): Promise<{ historyId: string }>;
  listHistory(startHistoryId: string): Promise<GmailHistoryResult>;
  listMessageIds(options?: GmailListOptions): Promise<string[]>;
  getRaw(id: string): Promise<GmailRawMessage>;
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

  async listHistory(startHistoryId: string): Promise<GmailHistoryResult> {
    const messageIds: string[] = [];
    let lastHistoryId: bigint | null = null;
    let lastHistoryText: string | null = null;
    let pageToken: string | undefined;
    for (let page = 0; page < 10_000; page += 1) {
      const params = new URLSearchParams({
        startHistoryId,
        // 只拉收件箱新增：其它标签 / 垃圾箱 / 已删除的变化不进入归档。
        labelId: 'INBOX',
        maxResults: '500',
      });
      // 同时拉 messageAdded 与 labelAdded：从垃圾箱 / 归档等位置移回收件箱只产生 labelAdded。
      params.append('historyTypes', 'messageAdded');
      params.append('historyTypes', 'labelAdded');
      if (pageToken) params.set('pageToken', pageToken);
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
      if (!next) break;
      pageToken = next;
    }
    return { messageIds: dedupeStrings(messageIds), lastHistoryId: lastHistoryText };
  }

  /**
   * Gmail 日期查询按官方语法：`after:YYYY/MM/DD` / `before:YYYY/MM/DD`（服务器收到时间，按天）。
   * 仅全量分支传入窗口；增量只走 history。
   */
  async listMessageIds(options: GmailListOptions = {}): Promise<string[]> {
    const ids: string[] = [];
    const qParts: string[] = [];
    if (options.since) qParts.push(`after:${options.since.replace(/-/g, '/')}`);
    if (options.until) qParts.push(`before:${options.until.replace(/-/g, '/')}`);
    const q = qParts.join(' ');
    let pageToken: string | undefined = options.pageToken;
    for (let page = 0; page < 10_000; page += 1) {
      // 仅收件箱：labelIds=INBOX，不带 includeSpamTrash（垃圾箱 / 已删除 / 其它标签均不扫）。
      const params = new URLSearchParams({ maxResults: '500', labelIds: 'INBOX' });
      if (q !== '') params.set('q', q);
      if (pageToken) params.set('pageToken', pageToken);
      const data = await this.requestJson<{ messages?: Array<{ id?: unknown }>; nextPageToken?: unknown }>(
        `${GMAIL_API_BASE}/messages?${params.toString()}`,
      );
      if (Array.isArray(data.messages)) {
        for (const msg of data.messages) {
          if (typeof msg?.id === 'string' && msg.id !== '') ids.push(msg.id);
        }
      }
      const next = stringField(data.nextPageToken);
      if (!next) break;
      pageToken = next;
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

/** 纯逻辑 provider：可注入 fake GmailApi 做游标失效回退测试。 */
export function createGmailProvider(api: GmailApi): MailProvider {
  return {
    provider: 'gmail',
    async sync({ cursor, ingest, isArchived, window }): Promise<ProviderSyncResult> {
      const prevHistory = cursor && typeof cursor.historyId === 'string' ? cursor.historyId : '';
      let mode: 'full' | 'incremental' = prevHistory !== '' ? 'incremental' : 'full';
      let reset: string | undefined;
      let ids: string[] = [];
      let newHistoryId = prevHistory;

      if (mode === 'incremental') {
        try {
          const history = await api.listHistory(prevHistory);
          ids = dedupeStrings(history.messageIds);
          if (ids.length === 0) {
            // 空增量里游标可能停在原值：用 profile 的最新 historyId 推进，但绝不倒退。
            const profile = await api.getProfile();
            newHistoryId = maxHistoryId(prevHistory, profile.historyId);
          } else {
            newHistoryId = maxHistoryId(prevHistory, history.lastHistoryId ?? prevHistory);
          }
        } catch (err) {
          if (!isGmailHistoryExpired(err)) throw err;
          mode = 'full';
          reset = 'history_expired';
        }
      }

      if (mode === 'full') {
        const profile = await api.getProfile();
        newHistoryId = maxHistoryId(prevHistory, profile.historyId);
        // 时间窗口只作用于全量（首次 / 游标失效回退）；增量分支不传窗口。
        const options: GmailListOptions = {};
        if (window?.since) options.since = window.since;
        if (window?.until) options.until = window.until;
        ids = dedupeStrings(await api.listMessageIds(options));
      }

      const tally = newTally();
      for (const id of ids) {
        if (isArchived?.(id)) {
          tally.preSkipped += 1;
          continue;
        }
        try {
          const fetched = await api.getRaw(id);
          await ingestOne(ingest, id, fetched.raw, tally, {
            remoteId: id,
            ...(fetched.internalDate !== undefined ? { internalDate: fetched.internalDate } : {}),
          });
        } catch (err) {
          if (err instanceof RefreshFailedError) throw err;
          tally.checked += 1;
          tally.failed += 1;
        }
      }

      return {
        mode,
        cursor: { historyId: newHistoryId },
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
