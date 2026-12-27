// Microsoft 365（学校 / 公司邮箱）IMAP + XOAUTH2 的授权与令牌获取：
// - 默认使用 Thunderbird 公共客户端身份，设备码流程不需要注册应用、不需要回环端口，可由 AI 宿主分步引导；
// - 令牌文件落在 ~/.admin-assistant/tokens/<accountId>.json（0600 + 原子写），任何返回值都不含 access/refresh/id token；
// - MSAL 请求经 proxy.ts 的网络客户端走本地代理（MSAL 7.x 没有 proxyUrl 配置项）。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type {
  AuthenticationResult,
  DeviceCodeRequest,
  PublicClientApplication,
} from '@azure/msal-node';
import type { MailAccountConfig } from '../core/config.js';
import { resolveAccountProxy } from '../core/config.js';
import { redact } from '../core/guard.js';
import type { ToolCtx } from '../tools/types.js';
import { AuthConfigError, CredentialError, MailNetworkError, ProviderError, RefreshFailedError } from './errors.js';
import { redactOAuthErrorParams } from './outlook-setup.js';
import { createMsalApp, writeMsalCacheWithClientId } from './providers/outlook.js';
import {
  clearRefreshFailed,
  markRefreshFailed,
  readTokenFile,
  resolveTokenPath,
  type OAuthSettings,
} from './secret.js';

export const M365_DEFAULT_CLIENT_ID = '9e5f94bc-e8a4-4e73-b8be-63364c29d753';
export const M365_DEFAULT_AUTHORITY = 'https://login.microsoftonline.com/common';
export const M365_DEFAULT_SCOPES = [
  'https://outlook.office.com/IMAP.AccessAsUser.All',
  'offline_access',
] as const;
export const M365_DEFAULT_IMAP_HOST = 'outlook.office365.com';
export const M365_DEFAULT_IMAP_PORT = 993;

export interface M365OAuthSettings extends OAuthSettings {
  scopes: string[];
  /** 回环回调主机：默认 127.0.0.1；自建应用注册为 http://localhost 时可配置覆盖。 */
  redirectHost: string;
}

function readRawOAuth(account: MailAccountConfig): Record<string, unknown> {
  const raw = (account as Record<string, unknown>).oauth;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  return {};
}

function readScopes(rawOauth: Record<string, unknown>): string[] {
  if (Array.isArray(rawOauth.scopes)) {
    const cleaned = rawOauth.scopes
      .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      .map((item) => item.trim());
    if (cleaned.length > 0) return cleaned;
  }
  return [...M365_DEFAULT_SCOPES];
}

/** 解析 m365 的 OAuth 配置：clientId / authority / scopes 均可配置，默认按 Thunderbird 公共客户端身份。 */
export function resolveM365OAuthSettings(ctx: ToolCtx, account: MailAccountConfig): M365OAuthSettings {
  const oauth = readRawOAuth(account);
  const tokenPath = resolveTokenPath(ctx, account);
  const tokenData = readTokenFile(tokenPath) ?? {};
  const configuredId = typeof oauth.clientId === 'string' ? oauth.clientId.trim() : '';
  const savedId = typeof tokenData.client_id === 'string' ? tokenData.client_id.trim() : '';
  const clientId = configuredId !== '' ? configuredId : savedId !== '' ? savedId : M365_DEFAULT_CLIENT_ID;
  const authority =
    typeof oauth.authority === 'string' && oauth.authority.trim() !== ''
      ? oauth.authority.trim()
      : M365_DEFAULT_AUTHORITY;
  const redirectPortRaw = oauth.redirectPort;
  const redirectPort =
    typeof redirectPortRaw === 'number' && Number.isFinite(redirectPortRaw) && redirectPortRaw >= 0
      ? Math.floor(redirectPortRaw)
      : undefined;
  const redirectHostRaw = oauth.redirectHost;
  const redirectHost =
    typeof redirectHostRaw === 'string' && redirectHostRaw.trim() !== '' ? redirectHostRaw.trim() : '127.0.0.1';
  const proxy = resolveAccountProxy(account, ctx.config.proxy);
  return {
    tokenPath,
    clientId,
    clientSecret: '',
    redirectPort,
    redirectHost,
    authority,
    scopes: readScopes(oauth),
    ...(proxy !== undefined ? { proxy } : {}),
  };
}

/** 汇总错误对象里的错误码与消息（不含任何响应体原文以外的凭据取值，调用方仍会脱敏）。 */
function collectErrorText(err: unknown): string {
  if (err instanceof Error) {
    const record = err as unknown as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ['errorCode', 'subError', 'code', 'message']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim() !== '' && !parts.includes(value.trim())) {
        parts.push(value.trim());
      }
    }
    return parts.length > 0 ? parts.join(' ') : err.message;
  }
  if (typeof err === 'string') return err;
  if (err === undefined || err === null) return '';
  return String(err);
}

export function isNetworkErrorText(text: string): boolean {
  return /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EAI_AGAIN|Network request failed|socket hang up|网络请求超时/i.test(
    text,
  );
}

/** 设备码错误脱敏（覆盖 URL 参数、JSON、裸 key= 与长串 / UUID），绝不回显令牌。 */
function sanitizeReason(raw: string): string {
  const cleaned = redact(redactOAuthErrorParams(raw)).trim();
  const clipped = cleaned.length > 300 ? `${cleaned.slice(0, 300)}…` : cleaned;
  return clipped === '' ? '未知错误' : clipped;
}

export type M365AuthMethod = 'device' | 'loopback';
export type DeviceAuthFailureStatus =
  | 'expired'
  | 'declined'
  | 'consent_required'
  | 'admin_consent_required'
  | 'blocked_by_policy'
  | 'mfa_required'
  | 'redirect_mismatch'
  | 'public_client_blocked'
  | 'network_error'
  | 'failed';
export type DevicePollStatus = 'pending' | 'authorized' | DeviceAuthFailureStatus;

export function classifyDeviceAuthFailure(err: unknown): DeviceAuthFailureStatus {
  const raw = collectErrorText(err);
  if (/user_code_expired|expired_token|code_expired/i.test(raw)) return 'expired';
  if (/AADSTS90094|admin_consent_required/i.test(raw)) return 'admin_consent_required';
  if (/AADSTS65001|consent_required/i.test(raw)) return 'consent_required';
  if (/AADSTS53003|AADSTS53002/i.test(raw)) return 'blocked_by_policy';
  if (/AADSTS50076/i.test(raw)) return 'mfa_required';
  if (/AADSTS50011/i.test(raw)) return 'redirect_mismatch';
  if (/AADSTS7000218/i.test(raw)) return 'public_client_blocked';
  if (/authorization_declined|access_denied|AADSTS65004/i.test(raw)) return 'declined';
  if (isNetworkErrorText(raw)) return 'network_error';
  return 'failed';
}

const NETWORK_HINT =
  '网络或代理不通：请检查网络，并在配置里设置可用的本地 proxy（如 http://127.0.0.1:7890）后重试。';
const LOOPBACK_FALLBACK_HINT =
  '请改用 --loopback（CLI / exe --auth）或 mail_auth 的 method=loopback 走回环授权，或联系管理员放行。';

function failureCopy(
  status: DeviceAuthFailureStatus,
  method: M365AuthMethod,
  err: unknown,
): { message: string; next_step: string } {
  switch (status) {
    case 'expired':
      return {
        message: '设备码已过期，请重新获取授权码',
        next_step: '重新调用 mail_auth action=start 获取新的 user_code。',
      };
    case 'declined':
      return {
        message: '授权被拒绝（用户取消或管理员拒绝）',
        next_step: '如需授权请重新调用 mail_auth action=start。',
      };
    case 'consent_required':
      return {
        message: '需要用户同意权限（AADSTS65001）',
        next_step: '请重新发起授权并在浏览器页面同意所需权限；若无法同意请联系管理员批准后重试。',
      };
    case 'admin_consent_required':
      return {
        message: '需要学校 / 公司 IT 管理员批准（AADSTS90094）',
        next_step: '请联系学校 / 公司 IT 管理员在 Entra ID 中批准该应用与权限后重新授权。',
      };
    case 'blocked_by_policy':
      return {
        message: '登录被条件访问或应用审批策略阻断（AADSTS53003 / AADSTS53002）',
        next_step:
          method === 'device'
            ? LOOPBACK_FALLBACK_HINT
            : '请联系学校 / 公司管理员在条件访问或应用审批策略中放行后重试。',
      };
    case 'mfa_required':
      return {
        message: '需要在浏览器完成多因素认证（AADSTS50076）',
        next_step: '请在浏览器页面完成 MFA 后重新授权。',
      };
    case 'redirect_mismatch':
      return {
        message: '应用注册的回调地址不匹配（AADSTS50011），回环授权不可用',
        next_step: '可改用设备码（默认 method=device，或 CLI 不加 --loopback）；或把 oauth.redirectHost 设为自己应用注册的回调主机（如 localhost）并配置 oauth.redirectPort 后重试。',
      };
    case 'public_client_blocked':
      return {
        message: '当前 Microsoft 365 租户禁用了设备码流程（AADSTS7000218）',
        next_step:
          method === 'device'
            ? LOOPBACK_FALLBACK_HINT
            : '请确认应用注册允许公共客户端流，或使用自建应用并配置 oauth.clientId 后重试。',
      };
    case 'network_error':
      return {
        message: `连接 Microsoft 登录服务失败：${NETWORK_HINT}`,
        next_step: '检查网络与 proxy 配置后重新发起授权。',
      };
    case 'failed':
    default:
      return {
        message: `授权失败：${sanitizeReason(collectErrorText(err))}`,
        next_step: '请重新调用 mail_auth action=start 重试；仍失败请检查网络与代理。',
      };
  }
}

function authStartError(method: M365AuthMethod, err: unknown): Error {
  const status = classifyDeviceAuthFailure(err);
  if (status === 'network_error') {
    return new MailNetworkError(`M365 授权请求失败：${NETWORK_HINT}`);
  }
  const info = failureCopy(status, method, err);
  if (status === 'failed') {
    return new ProviderError(`M365 授权启动失败：${sanitizeReason(collectErrorText(err))}。${info.next_step}`);
  }
  return new AuthConfigError(`M365 授权被阻止：${info.message}。${info.next_step}`);
}

function authPollFailure(account: string, method: M365AuthMethod, err: unknown): DevicePollResult {
  const status = classifyDeviceAuthFailure(err);
  const info = failureCopy(status, method, err);
  return { account, status, message: info.message, next_step: info.next_step };
}

export interface DeviceStartResult {
  user_code: string;
  verification_uri: string;
  expires_on: string;
  message: string;
}

export interface DevicePollResult {
  account: string;
  status: DevicePollStatus;
  message: string;
  next_step?: string;
}

type DeviceAuthOutcome = { ok: true } | { ok: false; error: unknown };

interface PendingAuthEntry {
  method: M365AuthMethod;
  outcome: Promise<DeviceAuthOutcome>;
  /** 回环流程：覆盖/取消旧授权时关闭回调服务并结束待完成 promise。 */
  cancel?: () => void;
}

export interface LoopbackStartResult {
  auth_url: string;
}

// 模块级进行中的授权（按 accountId，设备码 / 回环共用）；MSAL 的 promise 跨 mail_auth 的 start / poll 调用保留。
const pendingAuth = new Map<string, PendingAuthEntry>();

/** 把 MSAL 的授权 promise 统一收敛成结果对象：成功时写 token 缓存，失败保留原始错误供 poll 映射。 */
function trackTokenPromise(
  pca: PublicClientApplication,
  tokenPromise: Promise<AuthenticationResult | null>,
  settings: M365OAuthSettings,
): Promise<DeviceAuthOutcome> {
  return tokenPromise
    .then(async (result): Promise<DeviceAuthOutcome> => {
      if (!result?.accessToken) return { ok: false, error: new Error('empty access token') };
      try {
        writeMsalCacheWithClientId(settings.tokenPath, pca.getTokenCache().serialize());
        clearRefreshFailed(settings.tokenPath);
      } catch {
        // 缓存写入失败时由后续同步的「未授权」提示兜底
      }
      return { ok: true };
    })
    .catch((err: unknown): DeviceAuthOutcome => ({ ok: false, error: err }));
}

/**
 * 发起设备码授权并立即返回 user_code / verification_uri（不等待用户在浏览器登录完成）。
 * 登录结果对应的 MSAL promise 存在模块级 Map，由 poll 查询。
 */
export async function startDeviceCodeAuth(ctx: ToolCtx, account: MailAccountConfig): Promise<DeviceStartResult> {
  const settings = resolveM365OAuthSettings(ctx, account);
  const pca: PublicClientApplication = createMsalApp(settings);
  let resolveReady!: (value: DeviceStartResult) => void;
  let rejectReady!: (reason: unknown) => void;
  const ready = new Promise<DeviceStartResult>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const request: DeviceCodeRequest = {
    scopes: settings.scopes,
    deviceCodeCallback: (response) => {
      const expiresInSeconds = Number(response.expiresIn);
      const expiresOn = new Date(
        Date.now() + (Number.isFinite(expiresInSeconds) && expiresInSeconds > 0 ? expiresInSeconds : 0) * 1000,
      ).toISOString();
      resolveReady({
        user_code: response.userCode,
        verification_uri: response.verificationUri,
        expires_on: expiresOn,
        message: response.message,
      });
    },
  };

  let tokenPromise: Promise<AuthenticationResult | null>;
  try {
    tokenPromise = pca.acquireTokenByDeviceCode(request);
  } catch (err) {
    throw authStartError('device', err);
  }

  const outcomePromise = trackTokenPromise(pca, tokenPromise, settings);
  pendingAuth.set(account.id, { method: 'device', outcome: outcomePromise });

  // 设备码请求阶段就失败（网络 / 租户禁止）时 deviceCodeCallback 不会被调用，让 ready 同时失败。
  void outcomePromise.then((outcome) => {
    if (!outcome.ok) rejectReady(outcome.error);
  });

  let started: DeviceStartResult;
  try {
    started = await ready;
  } catch (err) {
    pendingAuth.delete(account.id);
    throw authStartError('device', err);
  }
  return started;
}

function randomBase64Url(byteLength: number): string {
  return randomBytes(byteLength).toString('base64url');
}

function safeEqualText(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      resolve();
    };
    try {
      server.close(() => finish());
    } catch {
      finish();
    }
    try {
      server.closeAllConnections();
    } catch {
      // 忽略关闭失败
    }
    const timer = setTimeout(finish, 500);
    timer.unref();
  });
}

function finishResponse(res: ServerResponse, status: number, body: string): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      resolve();
    };
    res.once('finish', finish);
    res.once('close', finish);
    try {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(body);
    } catch {
      finish();
    }
  });
}

/**
 * 发起回环（auth code + PKCE）授权：
 * - 自建 HTTP 服务监听 oauth.redirectHost（默认 127.0.0.1）与 oauth.redirectPort（0 为随机端口），
 *   redirectUri 精确对齐 Thunderbird 注册形态 `http://<host>:<port>`（无尾部斜杠）；
 * - 用 MSAL 手动授权码流程：getAuthCodeUrl 生成授权 URL；回调校验 state 后 acquireTokenByCode 换令牌；
 * - 只接受一次回调，拿到 code 或错误后立即返回 HTML 并关闭服务；结果 promise 存入模块级 Map 由 poll 查询。
 */
export async function startLoopbackAuth(ctx: ToolCtx, account: MailAccountConfig): Promise<LoopbackStartResult> {
  const settings = resolveM365OAuthSettings(ctx, account);
  const pca: PublicClientApplication = createMsalApp(settings);
  const codeVerifier = randomBase64Url(32);
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const state = randomBase64Url(24);

  let resolveOutcome!: (outcome: DeviceAuthOutcome) => void;
  const outcomePromise = new Promise<DeviceAuthOutcome>((resolve) => {
    resolveOutcome = resolve;
  });
  let settled = false;
  const settle = (outcome: DeviceAuthOutcome): void => {
    if (settled) return;
    settled = true;
    resolveOutcome(outcome);
  };

  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      server.once('error', onError);
      server.listen(settings.redirectPort ?? 0, settings.redirectHost, () => {
        server.removeListener('error', onError);
        resolve();
      });
    });
  } catch (err) {
    await closeServer(server);
    throw new AuthConfigError(
      `回环回调地址监听失败（${settings.redirectHost}:${settings.redirectPort ?? 0}）：${sanitizeReason(collectErrorText(err))}。请确认 oauth.redirectHost / oauth.redirectPort 可用后重试。`,
    );
  }
  const address = server.address();
  const actualPort = typeof address === 'object' && address !== null ? address.port : 0;
  if (actualPort <= 0) {
    await closeServer(server);
    throw new AuthConfigError('无法分配回环回调端口，请检查 oauth.redirectHost / oauth.redirectPort 配置');
  }
  const redirectUri = `http://${settings.redirectHost}:${actualPort}`;

  const previous = pendingAuth.get(account.id);
  if (previous?.cancel) previous.cancel();

  let handled = false;
  server.on('error', () => undefined);
  server.on('request', (req, res) => {
    void (async () => {
      let parsed: URL;
      try {
        parsed = new URL(req.url ?? '/', redirectUri);
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad request');
        return;
      }
      if (req.method !== 'GET' || parsed.pathname !== '/') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      const isCallback =
        parsed.searchParams.has('code') || parsed.searchParams.has('error') || parsed.searchParams.has('state');
      if (!isCallback) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad request');
        return;
      }
      if (handled) {
        res.writeHead(409, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Callback already handled');
        return;
      }
      handled = true;

      const returnedState = parsed.searchParams.get('state') ?? '';
      if (!safeEqualText(returnedState, state)) {
        await finishResponse(res, 400, '<h1>授权回调校验失败，请回到终端或工具查看。</h1>');
        await closeServer(server);
        settle({ ok: false, error: Object.assign(new Error('授权回调 state 校验失败'), { errorCode: 'state_mismatch' }) });
        return;
      }

      const errorParam = parsed.searchParams.get('error');
      if (errorParam !== null) {
        const errorDescription = parsed.searchParams.get('error_description') ?? '';
        const raw = errorDescription !== '' ? `${errorParam}: ${errorDescription}` : errorParam;
        await finishResponse(res, 400, '<h1>授权失败，请回到终端或工具查看。</h1>');
        await closeServer(server);
        settle({ ok: false, error: Object.assign(new Error(raw), { errorCode: errorParam }) });
        return;
      }

      const code = parsed.searchParams.get('code') ?? '';
      if (code === '') {
        await finishResponse(res, 400, '<h1>授权回调缺少 code，请重新发起授权。</h1>');
        await closeServer(server);
        settle({ ok: false, error: new Error('授权回调缺少 code') });
        return;
      }

      await finishResponse(res, 200, '<h1>授权完成，可关闭此窗口。</h1>');
      await closeServer(server);
      try {
        const tokenPromise = pca.acquireTokenByCode({
          code,
          scopes: settings.scopes,
          redirectUri,
          codeVerifier,
        });
        settle(await trackTokenPromise(pca, tokenPromise, settings));
      } catch (err) {
        settle({ ok: false, error: err });
      }
    })().catch((err: unknown) => {
      settle({ ok: false, error: err });
      void closeServer(server);
    });
  });

  let authUrl: string;
  try {
    authUrl = await pca.getAuthCodeUrl({
      scopes: settings.scopes,
      redirectUri,
      codeChallenge,
      codeChallengeMethod: 'S256',
      state,
      responseMode: 'query',
    });
  } catch (err) {
    await closeServer(server);
    settle({ ok: false, error: err });
    throw authStartError('loopback', err);
  }

  pendingAuth.set(account.id, {
    method: 'loopback',
    outcome: outcomePromise,
    cancel: () => {
      void closeServer(server);
      settle({ ok: false, error: Object.assign(new Error('授权已取消'), { errorCode: 'cancelled' }) });
    },
  });
  return { auth_url: authUrl };
}

/** 轮询一次授权结果（设备码 / 回环共用）：最多等待 waitMs（默认 45 秒），超时返回 pending 且保留待完成状态。 */
export async function pollDeviceCodeAuth(accountId: string, waitMs = 45_000): Promise<DevicePollResult> {
  const pending = pendingAuth.get(accountId);
  if (!pending) {
    return {
      account: accountId,
      status: 'failed',
      message: '没有进行中的授权，请先调用 mail_auth action=start',
      next_step: '调用 mail_auth action=start（可带 method=device 或 method=loopback）。',
    };
  }
  const timeoutMs = Number.isFinite(waitMs) && waitMs > 0 ? Math.max(1, Math.floor(waitMs)) : 45_000;
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
    timer.unref();
  });
  const raced = await Promise.race([
    pending.outcome.then((outcome) => ({ kind: 'settled' as const, outcome })),
    timeoutPromise.then(() => ({ kind: 'timeout' as const })),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (raced.kind === 'timeout') {
    return {
      account: accountId,
      status: 'pending',
      message: '尚未在浏览器完成登录',
      next_step: '请在浏览器打开授权链接输入代码或完成登录后，再次调用 mail_auth action=poll。',
    };
  }
  pendingAuth.delete(accountId);
  if (raced.outcome.ok) {
    return {
      account: accountId,
      status: 'authorized',
      message: '授权完成，令牌已保存到本地 token 文件',
      next_step: '可以调用 mail_sync 同步邮件。',
    };
  }
  return authPollFailure(accountId, pending.method, raced.outcome.error);
}

function tokenAcquireError(tokenPath: string, err: unknown): Error {
  const raw = collectErrorText(err);
  if (isNetworkErrorText(raw)) {
    return new MailNetworkError(`M365 令牌请求失败：${NETWORK_HINT}`);
  }
  if (
    /invalid_grant|interaction_required|login_required|consent_required|AADSTS50173|AADSTS700082|no cached account|empty access token/i.test(
      raw,
    )
  ) {
    markRefreshFailed(tokenPath);
    return new RefreshFailedError(
      'M365 授权已过期或被撤销（refresh_failed）：请重新调用 mail_auth 或运行 admin-assistant --auth <accountId> 完成设备码授权',
    );
  }
  return new ProviderError(`M365 令牌续期失败：${sanitizeReason(raw)}。请稍后重试；若持续失败请重新运行授权。`);
}

/**
 * 静默获取 m365 的 IMAP access token（never 回显 / 落日志）。
 * 错误区分：未授权（没有 token 文件）/ 续期失败（refresh_failed）/ 网络或代理不通 / 其它不归类为 refresh_failed。
 */
export async function acquireM365AccessToken(
  ctx: ToolCtx,
  account: MailAccountConfig,
  options: { forceRefresh?: boolean } = {},
): Promise<string> {
  const settings = resolveM365OAuthSettings(ctx, account);
  if (!existsSync(settings.tokenPath)) {
    throw new CredentialError(
      `M365 账号 ${account.id} 尚未授权（没有 token 文件）：请调用 mail_auth（action=start 再 action=poll）或运行 admin-assistant --auth ${account.id} 完成登录`,
    );
  }
  const pca = createMsalApp(settings);
  let accounts: Awaited<ReturnType<PublicClientApplication['getAllAccounts']>>;
  try {
    accounts = await pca.getAllAccounts();
  } catch (err) {
    throw tokenAcquireError(settings.tokenPath, err);
  }
  if (!accounts || accounts.length === 0) {
    markRefreshFailed(settings.tokenPath);
    throw new RefreshFailedError(
      `M365 授权文件缺少有效账号（refresh_failed）：请重新调用 mail_auth 或运行 admin-assistant --auth ${account.id} 完成授权`,
    );
  }
  try {
    const result = await pca.acquireTokenSilent({
      account: accounts[0]!,
      scopes: settings.scopes,
      forceRefresh: options.forceRefresh === true,
    });
    if (!result?.accessToken) throw new Error('empty access token');
    clearRefreshFailed(settings.tokenPath);
    return result.accessToken;
  } catch (err) {
    throw tokenAcquireError(settings.tokenPath, err);
  }
}

export interface DeviceTerminalOptions {
  print?: (text: string) => void;
  /** 单次 poll 的等待上限（毫秒）；默认 60 秒，超时继续下一轮。 */
  waitMs?: number;
}

/**
 * 终端（CLI / exe --auth）里的设备码授权流程：打印 verification_uri 与 user_code，等待登录完成后返回 token 文件路径。
 * 绝不打印任何令牌；失败时抛出带中文「怎么办」的错误。
 */
export async function runM365DeviceAuthTerminal(
  ctx: ToolCtx,
  account: MailAccountConfig,
  options: DeviceTerminalOptions = {},
): Promise<{ tokenPath: string }> {
  const print = options.print ?? ((text: string) => process.stdout.write(`${text}\n`));
  const waitMs = options.waitMs ?? 60_000;
  const started = await startDeviceCodeAuth(ctx, account);
  print(`请在浏览器打开：${started.verification_uri}`);
  print(`并输入验证码：${started.user_code}`);
  print(started.message);
  print(`验证码有效期至：${started.expires_on}`);
  print('等待浏览器登录完成…');
  for (;;) {
    const polled = await pollDeviceCodeAuth(account.id, waitMs);
    if (polled.status === 'authorized') {
      return { tokenPath: resolveTokenPath(ctx, account) };
    }
    if (polled.status === 'pending') continue;
    const suffix = polled.next_step ? ` ${polled.next_step}` : '';
    throw new ProviderError(`${polled.message}${suffix}`);
  }
}

export interface LoopbackTerminalOptions extends DeviceTerminalOptions {
  /** 打开系统浏览器的辅助函数（CLI / exe 传入现有 openExternalBrowser）；缺省只打印授权 URL。 */
  openBrowser?: (url: string) => Promise<void>;
}

/**
 * 终端（CLI / exe --auth --loopback）里的回环授权流程：捕获并打印授权 URL，复用系统浏览器打开，
 * 等待回环回调完成后返回 token 文件路径。绝不打印任何令牌。
 */
export async function runM365LoopbackAuthTerminal(
  ctx: ToolCtx,
  account: MailAccountConfig,
  options: LoopbackTerminalOptions = {},
): Promise<{ tokenPath: string }> {
  const print = options.print ?? ((text: string) => process.stdout.write(`${text}\n`));
  const waitMs = options.waitMs ?? 60_000;
  const openBrowser =
    options.openBrowser ??
    (async (url: string) => {
      print(`请在浏览器打开：${url}`);
    });
  const started = await startLoopbackAuth(ctx, account);
  await openBrowser(started.auth_url);
  print('等待浏览器完成回环授权…');
  for (;;) {
    const polled = await pollDeviceCodeAuth(account.id, waitMs);
    if (polled.status === 'authorized') {
      return { tokenPath: resolveTokenPath(ctx, account) };
    }
    if (polled.status === 'pending') continue;
    const suffix = polled.next_step ? ` ${polled.next_step}` : '';
    throw new ProviderError(`${polled.message}${suffix}`);
  }
}
