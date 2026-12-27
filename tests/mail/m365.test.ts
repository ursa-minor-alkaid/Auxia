// Microsoft 365（IMAP + XOAUTH2）：配置 / provider 工厂与 XOAUTH2 认证 / 设备码 mail_auth 工具 / 错误区分。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeCtx } from '../core/helpers.js';
import { runTool } from '../../src/server.js';
import type { ToolCtx } from '../../src/tools/types.js';
import { isDeniedUnattendedTool } from '../../src/core/guard.js';
import {
  CredentialError,
  MailNetworkError,
  RefreshFailedError,
} from '../../src/mail/errors.js';
import {
  M365_DEFAULT_CLIENT_ID,
  M365_DEFAULT_SCOPES,
  acquireM365AccessToken,
  pollDeviceCodeAuth,
  resolveM365OAuthSettings,
} from '../../src/mail/m365-auth.js';
import { runAccountAuth } from '../../src/mail/oauth.js';
import { buildImapConnectOptions } from '../../src/mail/providers/imap.js';
import { clearProviderOverrides, createProvider } from '../../src/mail/providers/index.js';
import { registerMailTools } from '../../src/tools/mail.js';
import { registerStatusTools } from '../../src/tools/status.js';
import { makeMailTestEnv, type MailTestEnv } from './fixtures.js';

const imapMock = vi.hoisted(() => ({
  instances: [] as Array<{ options: Record<string, unknown> }>,
  failConnectAuthTimes: 0,
  connectAttempts: 0,
}));

vi.mock('imapflow', () => ({
  ImapFlow: class FakeImapFlow {
    usable = true;
    mailbox = { uidValidity: 7n, uidNext: 3 };

    constructor(options: Record<string, unknown>) {
      imapMock.instances.push({ options });
    }

    on(): this {
      return this;
    }

    async connect(): Promise<void> {
      imapMock.connectAttempts += 1;
      if (imapMock.connectAttempts <= imapMock.failConnectAuthTimes) {
        throw Object.assign(new Error('AUTHENTICATIONFAILED'), { authenticationFailed: true });
      }
    }

    async mailboxOpen(): Promise<void> {}

    async logout(): Promise<void> {}

    close(): void {}

    async search(): Promise<number[]> {
      return [];
    }
  },
}));

const msalMock = vi.hoisted(() => ({
  accounts: [] as Array<{ homeAccountId: string }>,
  silentResult: null as unknown,
  silentResults: [] as unknown[],
  silentError: null as unknown,
  silentCalls: [] as Array<Record<string, unknown>>,
  deviceResponse: {
    userCode: 'ABCD-EFGH',
    deviceCode: 'device-code-secret',
    verificationUri: 'https://microsoft.com/devicelogin',
    expiresIn: 900,
    interval: 5,
    message:
      'To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code ABCD-EFGH to authenticate.',
  },
  deviceDeferred: null as null | { resolve: (value: unknown) => void; reject: (reason: unknown) => void },
  deviceCalls: [] as Array<Record<string, unknown>>,
  deviceError: null as unknown,
  authCodeUrlCalls: [] as Array<Record<string, unknown>>,
  authCodeUrlError: null as unknown,
  codeCalls: [] as Array<Record<string, unknown>>,
  codeError: null as unknown,
  codeResult: {
    accessToken: 'LOOPBACK_ACCESS_TOKEN_SENTINEL',
    idToken: 'LOOPBACK_ID_TOKEN_SENTINEL',
    refreshToken: 'LOOPBACK_REFRESH_TOKEN_SENTINEL',
  } as unknown,
  cacheSerialize: '{"AccessToken":{"fake":"CACHE_SECRET_SENTINEL"}}',
  lastConfig: null as unknown,
}));

vi.mock('@azure/msal-node', () => ({
  PublicClientApplication: class FakePublicClientApplication {
    constructor(config?: unknown) {
      msalMock.lastConfig = config;
    }

    async acquireTokenByDeviceCode(request: {
      deviceCodeCallback: (response: Record<string, unknown>) => void;
    }): Promise<unknown> {
      msalMock.deviceCalls.push(request as unknown as Record<string, unknown>);
      if (msalMock.deviceError) throw msalMock.deviceError;
      request.deviceCodeCallback(msalMock.deviceResponse);
      return await new Promise<unknown>((resolve, reject) => {
        msalMock.deviceDeferred = { resolve, reject };
      });
    }

    async getAuthCodeUrl(request: {
      scopes: string[];
      redirectUri: string;
      codeChallenge?: string;
      codeChallengeMethod?: string;
      state?: string;
      responseMode?: string;
    }): Promise<string> {
      msalMock.authCodeUrlCalls.push(request as unknown as Record<string, unknown>);
      if (msalMock.authCodeUrlError) throw msalMock.authCodeUrlError;
      const params = new URLSearchParams();
      params.set('client_id', '9e5f94bc-e8a4-4e73-b8be-63364c29d753');
      params.set('response_type', 'code');
      params.set('redirect_uri', request.redirectUri);
      params.set('scope', request.scopes.join(' '));
      if (request.state !== undefined) params.set('state', request.state);
      if (request.codeChallenge !== undefined) params.set('code_challenge', request.codeChallenge);
      if (request.codeChallengeMethod !== undefined) {
        params.set('code_challenge_method', request.codeChallengeMethod);
      }
      if (request.responseMode !== undefined) params.set('response_mode', request.responseMode);
      return `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?${params.toString()}`;
    }

    async acquireTokenByCode(request: {
      code: string;
      scopes: string[];
      redirectUri: string;
      codeVerifier?: string;
    }): Promise<unknown> {
      msalMock.codeCalls.push(request as unknown as Record<string, unknown>);
      if (msalMock.codeError) throw msalMock.codeError;
      return msalMock.codeResult;
    }

    async getAllAccounts(): Promise<unknown[]> {
      return msalMock.accounts;
    }

    async acquireTokenSilent(request: Record<string, unknown>): Promise<unknown> {
      msalMock.silentCalls.push(request);
      if (msalMock.silentError) throw msalMock.silentError;
      return msalMock.silentResults.length > 0 ? msalMock.silentResults.shift() : msalMock.silentResult;
    }

    getTokenCache(): { serialize(): string } {
      return { serialize: () => msalMock.cacheSerialize };
    }
  },
}));

function resetMocks(): void {
  imapMock.instances.length = 0;
  imapMock.failConnectAuthTimes = 0;
  imapMock.connectAttempts = 0;
  msalMock.accounts = [];
  msalMock.silentResult = null;
  msalMock.silentResults = [];
  msalMock.silentError = null;
  msalMock.silentCalls.length = 0;
  msalMock.deviceCalls.length = 0;
  msalMock.deviceDeferred = null;
  msalMock.deviceError = null;
  msalMock.authCodeUrlCalls.length = 0;
  msalMock.authCodeUrlError = null;
  msalMock.codeCalls.length = 0;
  msalMock.codeError = null;
  msalMock.codeResult = {
    accessToken: 'LOOPBACK_ACCESS_TOKEN_SENTINEL',
    idToken: 'LOOPBACK_ID_TOKEN_SENTINEL',
    refreshToken: 'LOOPBACK_REFRESH_TOKEN_SENTINEL',
  };
  msalMock.lastConfig = null;
}

const envs: MailTestEnv[] = [];

afterEach(() => {
  clearProviderOverrides();
  resetMocks();
  for (const env of envs.splice(0)) env.cleanup();
});

function makeM365Env(id: string, extra: Record<string, unknown> = {}): MailTestEnv {
  const env = makeMailTestEnv(() => [
    { id, provider: 'm365', address: `${id}@school.edu`, ...extra },
  ]);
  envs.push(env);
  return env;
}

function writeM365Token(env: MailTestEnv, id: string): string {
  const dir = join(env.env.home, 'tokens');
  mkdirSync(dir, { recursive: true });
  const tokenPath = join(dir, `${id}.json`);
  writeFileSync(tokenPath, JSON.stringify({ AccessToken: { k: 'v' } }), 'utf8');
  return tokenPath;
}

async function captureError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
  throw new Error('预期抛出错误但成功返回');
}

async function callMailAuth(
  ctx: ToolCtx,
  args: Record<string, unknown>,
): Promise<{ text: string; json: Record<string, unknown>; isError?: boolean }> {
  const tool = registerMailTools(ctx).find((item) => item.name === 'mail_auth');
  if (!tool) throw new Error('mail_auth 工具未注册');
  const result = await tool.handler(args, {});
  const text = result.content[0]?.text ?? '';
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = {};
  }
  return { text, json, ...(result.isError !== undefined ? { isError: result.isError } : {}) };
}

function tokenFieldNames(json: Record<string, unknown>): string[] {
  return Object.keys(json).filter((key) => /token/i.test(key));
}

function parseLoopbackAuthUrl(json: Record<string, unknown>): {
  authUrl: URL;
  redirectUri: string;
  state: string;
} {
  const authUrl = new URL(String(json.auth_url));
  const redirectUri = authUrl.searchParams.get('redirect_uri') ?? '';
  const state = authUrl.searchParams.get('state') ?? '';
  return { authUrl, redirectUri, state };
}

async function sendLoopbackCallback(
  redirectUri: string,
  params: Record<string, string>,
): Promise<Response> {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return await fetch(url);
}

async function freeLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

describe('m365 配置与 OAuth 参数', () => {
  it('最小配置 { id, provider: "m365", address } 通过，IMAP 默认 outlook.office365.com:993', () => {
    const env = makeM365Env('m365-min');
    expect(env.ctx.config.configured).toBe(true);
    const account = env.ctx.config.accounts[0]!;
    expect(account.provider).toBe('m365');
    expect(account.address).toBe('m365-min@school.edu');
    expect(account.secretRef).toBeUndefined();
    expect(buildImapConnectOptions(account)).toEqual({
      host: 'outlook.office365.com',
      port: 993,
      secure: true,
    });
  });

  it('m365 缺 address 时配置报错', () => {
    const env = makeMailTestEnv(() => [{ id: 'm365-bad', provider: 'm365' }]);
    envs.push(env);
    expect(env.ctx.config.configured).toBe(false);
    expect(env.ctx.config.error).toContain('address');
  });

  it('可选 imap 覆盖 host / port / secure / user 生效', () => {
    const env = makeM365Env('m365-imap-override', {
      imap: { host: 'imap.school.edu', port: 1993, secure: false, user: 'login@school.edu' },
    });
    const account = env.ctx.config.accounts[0]!;
    expect(account.imap).toEqual({
      host: 'imap.school.edu',
      port: 1993,
      secure: false,
      user: 'login@school.edu',
    });
    expect(buildImapConnectOptions(account)).toEqual({
      host: 'imap.school.edu',
      port: 1993,
      secure: false,
    });
  });

  it('OAuth 默认按 Thunderbird 公共客户端身份，且允许配置覆盖', () => {
    const env = makeM365Env('m365-oauth-default');
    const settings = resolveM365OAuthSettings(env.ctx, env.ctx.config.accounts[0]!);
    expect(settings.clientId).toBe(M365_DEFAULT_CLIENT_ID);
    expect(settings.clientId).toBe('9e5f94bc-e8a4-4e73-b8be-63364c29d753');
    expect(settings.authority).toBe('https://login.microsoftonline.com/common');
    expect(settings.scopes).toEqual(['https://outlook.office.com/IMAP.AccessAsUser.All', 'offline_access']);
    expect(settings.clientSecret).toBe('');
    expect(settings.tokenPath).toBe(join(env.env.home, 'tokens', 'm365-oauth-default.json'));

    const env2 = makeM365Env('m365-oauth-custom', {
      oauth: {
        clientId: 'custom-client-id',
        authority: 'https://login.microsoftonline.com/tenant-id',
        scopes: ['https://outlook.office.com/IMAP.AccessAsUser.All'],
      },
    });
    const custom = resolveM365OAuthSettings(env2.ctx, env2.ctx.config.accounts[0]!);
    expect(custom.clientId).toBe('custom-client-id');
    expect(custom.authority).toBe('https://login.microsoftonline.com/tenant-id');
    expect(custom.scopes).toEqual(['https://outlook.office.com/IMAP.AccessAsUser.All']);
  });
});

describe('m365 provider 复用 IMAP 管线 + XOAUTH2', () => {
  it('provider 工厂返回 m365 的 IMAP provider，连接与认证使用 accessToken', async () => {
    const env = makeM365Env('m365-provider');
    const account = env.ctx.config.accounts[0]!;
    writeM365Token(env, 'm365-provider');
    msalMock.accounts = [{ homeAccountId: 'acc' }];
    msalMock.silentResult = { accessToken: 'FAKE_ACCESS_TOKEN_SENTINEL' };

    const provider = createProvider(env.ctx, account);
    expect(provider.provider).toBe('m365');
    const result = await provider.sync({
      account,
      cursor: null,
      ctx: env.ctx,
      ingest: async () => ({ status: 'skipped' }),
      window: { since: '2026-01-01', until: null },
    });
    expect(result.checked).toBe(0);
    expect(result.mode).toBe('full');
    expect(imapMock.instances).toHaveLength(1);
    const options = imapMock.instances[0]!.options;
    expect(options.host).toBe('outlook.office365.com');
    expect(options.port).toBe(993);
    expect(options.secure).toBe(true);
    expect(options.auth).toEqual({ user: 'm365-provider@school.edu', accessToken: 'FAKE_ACCESS_TOKEN_SENTINEL' });
    expect((options.auth as Record<string, unknown>).pass).toBeUndefined();

    expect(msalMock.silentCalls).toHaveLength(1);
    expect(msalMock.silentCalls[0]!.scopes).toEqual([...M365_DEFAULT_SCOPES]);
    expect(msalMock.silentCalls[0]!.forceRefresh).toBe(false);
    const msalConfig = msalMock.lastConfig as { auth?: { clientId?: string; authority?: string } } | null;
    expect(msalConfig?.auth?.clientId).toBe(M365_DEFAULT_CLIENT_ID);
    expect(msalConfig?.auth?.authority).toBe('https://login.microsoftonline.com/common');
  });

  it('IMAP 认证失败时 acquireTokenSilent({ forceRefresh: true }) 续期一次再重试，仍失败给明确文案', async () => {
    const env = makeM365Env('m365-retry');
    const account = env.ctx.config.accounts[0]!;
    writeM365Token(env, 'm365-retry');
    msalMock.accounts = [{ homeAccountId: 'acc' }];
    msalMock.silentResults = [
      { accessToken: 'TOKEN_ONE_SENTINEL' },
      { accessToken: 'TOKEN_TWO_SENTINEL' },
    ];
    imapMock.failConnectAuthTimes = 1;

    const provider = createProvider(env.ctx, account);
    await provider.sync({
      account,
      cursor: null,
      ctx: env.ctx,
      ingest: async () => ({ status: 'skipped' }),
      window: { since: '2026-01-01', until: null },
    });
    expect(imapMock.instances).toHaveLength(2);
    expect(imapMock.instances[0]!.options.auth).toEqual({
      user: 'm365-retry@school.edu',
      accessToken: 'TOKEN_ONE_SENTINEL',
    });
    expect(imapMock.instances[1]!.options.auth).toEqual({
      user: 'm365-retry@school.edu',
      accessToken: 'TOKEN_TWO_SENTINEL',
    });
    expect(msalMock.silentCalls).toHaveLength(2);
    expect(msalMock.silentCalls[0]!.forceRefresh).toBe(false);
    expect(msalMock.silentCalls[1]!.forceRefresh).toBe(true);

    // 续期后仍认证失败：不再无限重试，给出明确凭据错误且不回显 token
    resetMocks();
    msalMock.accounts = [{ homeAccountId: 'acc' }];
    msalMock.silentResults = [
      { accessToken: 'TOKEN_ONE_SENTINEL' },
      { accessToken: 'TOKEN_TWO_SENTINEL' },
    ];
    imapMock.failConnectAuthTimes = 2;
    const providerAgain = createProvider(env.ctx, account);
    const err = await captureError(
      providerAgain.sync({
        account,
        cursor: null,
        ctx: env.ctx,
        ingest: async () => ({ status: 'skipped' }),
        window: { since: '2026-01-01', until: null },
      }),
    );
    expect(err).toBeInstanceOf(CredentialError);
    expect(err.message).toContain('M365 IMAP 认证失败');
    expect(err.message).not.toContain('TOKEN_ONE_SENTINEL');
    expect(err.message).not.toContain('TOKEN_TWO_SENTINEL');
    expect(msalMock.silentCalls).toHaveLength(2);
    expect(msalMock.silentCalls[1]!.forceRefresh).toBe(true);
  });
});

describe('mail_auth 设备码授权工具', () => {
  it('start 返回 user_code 与 verification_uri，输出不含任何 token 字段', async () => {
    const env = makeM365Env('m365-auth-start');
    const started = await callMailAuth(env.ctx, { action: 'start', account: 'm365-auth-start' });
    expect(started.isError).toBeUndefined();
    expect(started.json.account).toBe('m365-auth-start');
    expect(started.json.user_code).toBe('ABCD-EFGH');
    expect(started.json.verification_uri).toBe('https://microsoft.com/devicelogin');
    expect(typeof started.json.expires_on).toBe('string');
    expect(typeof started.json.message).toBe('string');
    expect(String(started.json.next_step)).toContain('mail_auth');
    expect(String(started.json.next_step)).toContain('action=poll');
    expect(tokenFieldNames(started.json)).toEqual([]);
    expect(started.text).not.toMatch(/access_token|refresh_token|id_token|accessToken|refreshToken|idToken/i);
    expect(started.text).not.toContain('device-code-secret');

    // 清理进行中的授权
    msalMock.deviceDeferred?.reject(new Error('test cleanup'));
    await pollDeviceCodeAuth('m365-auth-start', 100);
  });

  it('AA_UNATTENDED=1 时 mail_auth 被拒并写审计', async () => {
    const env = makeM365Env('m365-unattended');
    expect(isDeniedUnattendedTool('mail_auth')).toBe(true);
    const ctx = makeCtx({ ...env.env.env, AA_UNATTENDED: '1' });
    const tool = registerMailTools(ctx).find((item) => item.name === 'mail_auth');
    if (!tool) throw new Error('mail_auth 工具未注册');
    const result = await runTool(ctx, tool, { action: 'start', account: 'm365-unattended' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('无人值守');
    const auditPath = join(env.env.home, 'audit.log');
    expect(existsSync(auditPath)).toBe(true);
    const audit = readFileSync(auditPath, 'utf8');
    expect(audit).toContain('"action":"mail_auth"');
    expect(audit).toContain('"result":"denied"');
    expect(msalMock.deviceCalls).toHaveLength(0);
  });

  it('poll 超时返回 pending，授权完成后返回 authorized 且不泄露 token', async () => {
    const env = makeM365Env('m365-poll-ok');
    const started = await callMailAuth(env.ctx, { action: 'start', account: 'm365-poll-ok' });
    expect(started.isError).toBeUndefined();

    const pending = await callMailAuth(env.ctx, {
      action: 'poll',
      account: 'm365-poll-ok',
      waitSeconds: 0.05,
    });
    expect(pending.isError).toBeUndefined();
    expect(pending.json.status).toBe('pending');
    expect(tokenFieldNames(pending.json)).toEqual([]);
    expect(pending.text).not.toContain('FAKE_ACCESS_TOKEN_SENTINEL');

    if (!msalMock.deviceDeferred) throw new Error('设备码 Promise 未创建');
    msalMock.deviceDeferred.resolve({
      accessToken: 'FAKE_ACCESS_TOKEN_SENTINEL',
      idToken: 'ID_TOKEN_SENTINEL',
      refreshToken: 'REFRESH_TOKEN_SENTINEL',
    });
    const authorized = await callMailAuth(env.ctx, {
      action: 'poll',
      account: 'm365-poll-ok',
      waitSeconds: 1,
    });
    expect(authorized.isError).toBeUndefined();
    expect(authorized.json.status).toBe('authorized');
    expect(tokenFieldNames(authorized.json)).toEqual([]);
    for (const secret of [
      'FAKE_ACCESS_TOKEN_SENTINEL',
      'ID_TOKEN_SENTINEL',
      'REFRESH_TOKEN_SENTINEL',
      'CACHE_SECRET_SENTINEL',
    ]) {
      expect(authorized.text).not.toContain(secret);
    }
    const tokenPath = join(env.env.home, 'tokens', 'm365-poll-ok.json');
    expect(existsSync(tokenPath)).toBe(true);
    expect(readFileSync(tokenPath, 'utf8')).toContain('CACHE_SECRET_SENTINEL');
  });

  it('poll 失败状态映射：expired / declined / consent / policy / MFA / redirect / public_client_blocked / network_error / failed', async () => {
    const cases: Array<{ err: unknown; expected: string; contains?: string }> = [
      {
        err: Object.assign(new Error('user_code_expired'), { errorCode: 'user_code_expired' }),
        expected: 'expired',
      },
      {
        err: Object.assign(new Error('AADSTS65004: access_denied'), { errorCode: 'authorization_declined' }),
        expected: 'declined',
      },
      {
        err: Object.assign(new Error('AADSTS65001: The user or administrator has not consented'), {
          errorCode: 'consent_required',
        }),
        expected: 'consent_required',
      },
      {
        err: Object.assign(new Error('AADSTS90094: admin consent required'), { errorCode: 'access_denied' }),
        expected: 'admin_consent_required',
        contains: 'IT',
      },
      {
        err: Object.assign(new Error('AADSTS53003: Access has been blocked by Conditional Access policies'), {
          errorCode: 'access_denied',
        }),
        expected: 'blocked_by_policy',
        contains: '--loopback',
      },
      {
        err: new Error('AADSTS53002: application is not approved by policy'),
        expected: 'blocked_by_policy',
        contains: 'method=loopback',
      },
      {
        err: new Error('AADSTS50076: MFA is required'),
        expected: 'mfa_required',
        contains: 'MFA',
      },
      {
        err: new Error('AADSTS50011: redirect URI mismatch'),
        expected: 'redirect_mismatch',
        contains: '设备码',
      },
      {
        err: new Error('AADSTS7000218: The request body must contain client_assertion'),
        expected: 'public_client_blocked',
        contains: '--loopback',
      },
      {
        err: Object.assign(new Error('getaddrinfo ENOTFOUND login.microsoftonline.com'), {
          code: 'ENOTFOUND',
        }),
        expected: 'network_error',
        contains: 'proxy',
      },
      {
        err: Object.assign(new Error('unexpected: access_token=LEAK_SENTINEL_123456'), {
          errorCode: 'server_error',
        }),
        expected: 'failed',
      },
    ];
    for (const [index, testCase] of cases.entries()) {
      const id = `m365-poll-case-${index}`;
      const env = makeM365Env(id);
      const started = await callMailAuth(env.ctx, { action: 'start', account: id });
      expect(started.isError).toBeUndefined();
      if (!msalMock.deviceDeferred) throw new Error('设备码 Promise 未创建');
      msalMock.deviceDeferred.reject(testCase.err);
      const polled = await callMailAuth(env.ctx, { action: 'poll', account: id, waitSeconds: 1 });
      expect(polled.isError).toBeUndefined();
      expect(polled.json.status).toBe(testCase.expected);
      expect(tokenFieldNames(polled.json)).toEqual([]);
      if (testCase.contains) expect(polled.text).toContain(testCase.contains);
      if (testCase.expected === 'failed') {
        expect(polled.text).not.toContain('LEAK_SENTINEL_123456');
        expect(polled.text).not.toContain('refresh_failed');
      }
    }
  });

  it('设备码请求阶段失败：网络 / 租户禁设备码给出区分文案', async () => {
    const netEnv = makeM365Env('m365-start-net');
    msalMock.deviceError = Object.assign(new Error('getaddrinfo ENOTFOUND login.microsoftonline.com'), {
      code: 'ENOTFOUND',
    });
    const netResult = await callMailAuth(netEnv.ctx, { action: 'start', account: 'm365-start-net' });
    expect(netResult.isError).toBe(true);
    expect(netResult.text).toContain('网络或代理');
    expect(netResult.text).toContain('proxy');

    resetMocks();
    const blockedEnv = makeM365Env('m365-start-blocked');
    msalMock.deviceError = new Error('AADSTS7000218: tenant policy');
    const blockedResult = await callMailAuth(blockedEnv.ctx, {
      action: 'start',
      account: 'm365-start-blocked',
    });
    expect(blockedResult.isError).toBe(true);
    expect(blockedResult.text).toContain('设备码');
    expect(blockedResult.text).toContain('回环');
  });

  it('method=loopback 的 start 返回 auth_url（redirect_uri=http://127.0.0.1:<port> 与 code_challenge）且不含 token', async () => {
    const env = makeM365Env('m365-loopback');
    const started = await callMailAuth(env.ctx, {
      action: 'start',
      account: 'm365-loopback',
      method: 'loopback',
    });
    expect(started.isError).toBeUndefined();
    expect(started.json.account).toBe('m365-loopback');
    expect(started.json.method).toBe('loopback');
    const authUrlRaw = String(started.json.auth_url);
    expect(authUrlRaw).toMatch(/redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A\d+/);
    expect(authUrlRaw).toContain('code_challenge=');
    expect(String(started.json.next_step)).toContain('mail_auth');
    expect(String(started.json.next_step)).toContain('method=loopback');
    expect(tokenFieldNames(started.json)).toEqual([]);
    expect(started.text).not.toMatch(
      /code_verifier|access_token|refresh_token|id_token|accessToken|refreshToken|idToken/i,
    );
    expect(started.text).not.toContain('CACHE_SECRET_SENTINEL');

    const { authUrl, redirectUri, state } = parseLoopbackAuthUrl(started.json);
    expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(redirectUri.endsWith('/')).toBe(false);
    expect(authUrl.searchParams.get('client_id')).toBe(M365_DEFAULT_CLIENT_ID);
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('response_mode')).toBe('query');
    const challenge = authUrl.searchParams.get('code_challenge') ?? '';
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(state).toMatch(/^[A-Za-z0-9_-]{16,}$/);

    const request = msalMock.authCodeUrlCalls[0] as {
      scopes?: string[];
      redirectUri?: string;
      codeChallenge?: string;
      codeChallengeMethod?: string;
      state?: string;
      responseMode?: string;
    };
    expect(request.scopes).toEqual([...M365_DEFAULT_SCOPES]);
    expect(request.redirectUri).toBe(redirectUri);
    expect(request.codeChallenge).toBe(challenge);
    expect(request.codeChallengeMethod).toBe('S256');
    expect(request.state).toBe(state);
    expect(request.responseMode).toBe('query');

    const pending = await callMailAuth(env.ctx, {
      action: 'poll',
      account: 'm365-loopback',
      waitSeconds: 0.05,
    });
    expect(pending.json.status).toBe('pending');

    const callbackRes = await sendLoopbackCallback(redirectUri, {
      code: 'FAKE_AUTH_CODE_SENTINEL',
      state,
    });
    expect(callbackRes.status).toBe(200);
    expect(await callbackRes.text()).toContain('授权完成，可关闭此窗口');

    const authorized = await callMailAuth(env.ctx, {
      action: 'poll',
      account: 'm365-loopback',
      waitSeconds: 1,
    });
    expect(authorized.json.status).toBe('authorized');
    expect(tokenFieldNames(authorized.json)).toEqual([]);
    for (const secret of [
      'FAKE_AUTH_CODE_SENTINEL',
      'LOOPBACK_ACCESS_TOKEN_SENTINEL',
      'LOOPBACK_ID_TOKEN_SENTINEL',
      'LOOPBACK_REFRESH_TOKEN_SENTINEL',
      'CACHE_SECRET_SENTINEL',
    ]) {
      expect(authorized.text).not.toContain(secret);
    }
    expect(msalMock.codeCalls).toHaveLength(1);
    const codeRequest = msalMock.codeCalls[0] as {
      code?: string;
      scopes?: string[];
      redirectUri?: string;
      codeVerifier?: string;
    };
    expect(codeRequest.code).toBe('FAKE_AUTH_CODE_SENTINEL');
    expect(codeRequest.scopes).toEqual([...M365_DEFAULT_SCOPES]);
    expect(codeRequest.redirectUri).toBe(redirectUri);
    const verifier = codeRequest.codeVerifier ?? '';
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier.length).toBeLessThanOrEqual(128);
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(challenge);
    expect(existsSync(join(env.env.home, 'tokens', 'm365-loopback.json'))).toBe(true);

    // 回调拿到 code 后服务已关闭，且只接受一次回调
    await expect(
      fetch(`${redirectUri}/?code=SECOND_CODE&state=${encodeURIComponent(state)}`),
    ).rejects.toThrow();
    expect(msalMock.codeCalls).toHaveLength(1);
  });

  it('回环回调 state 不一致时被拒、不换令牌并关闭服务', async () => {
    const env = makeM365Env('m365-loopback-state');
    const started = await callMailAuth(env.ctx, {
      action: 'start',
      account: 'm365-loopback-state',
      method: 'loopback',
    });
    expect(started.isError).toBeUndefined();
    const { redirectUri, state } = parseLoopbackAuthUrl(started.json);

    const res = await sendLoopbackCallback(redirectUri, { code: 'SHOULD_NOT_EXCHANGE', state: 'wrong-state' });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('校验失败');
    const polled = await callMailAuth(env.ctx, {
      action: 'poll',
      account: 'm365-loopback-state',
      waitSeconds: 1,
    });
    expect(polled.json.status).toBe('failed');
    expect(String(polled.json.message)).toContain('state');
    expect(msalMock.codeCalls).toHaveLength(0);
    expect(existsSync(join(env.env.home, 'tokens', 'm365-loopback-state.json'))).toBe(false);
    await expect(
      fetch(`${redirectUri}/?code=AGAIN&state=${encodeURIComponent(state)}`),
    ).rejects.toThrow();
  });

  it('回环回调带 error=access_denied 时映射为 declined 且不换令牌', async () => {
    const env = makeM365Env('m365-loopback-denied');
    const started = await callMailAuth(env.ctx, {
      action: 'start',
      account: 'm365-loopback-denied',
      method: 'loopback',
    });
    expect(started.isError).toBeUndefined();
    const { redirectUri, state } = parseLoopbackAuthUrl(started.json);

    const res = await sendLoopbackCallback(redirectUri, {
      error: 'access_denied',
      error_description: 'The user cancelled',
      state,
    });
    expect(res.status).toBe(400);
    const polled = await callMailAuth(env.ctx, {
      action: 'poll',
      account: 'm365-loopback-denied',
      waitSeconds: 1,
    });
    expect(polled.json.status).toBe('declined');
    expect(msalMock.codeCalls).toHaveLength(0);
    expect(existsSync(join(env.env.home, 'tokens', 'm365-loopback-denied.json'))).toBe(false);
  });

  it('回环使用 oauth.redirectPort；换取令牌阶段错误码也正确映射（policy / redirect_mismatch）', async () => {
    const port = await freeLoopbackPort();
    const env = makeM365Env('m365-loopback-policy', { oauth: { redirectPort: port } });
    const started = await callMailAuth(env.ctx, {
      action: 'start',
      account: 'm365-loopback-policy',
      method: 'loopback',
    });
    expect(started.isError).toBeUndefined();
    const first = parseLoopbackAuthUrl(started.json);
    expect(new URL(first.redirectUri).port).toBe(String(port));

    msalMock.codeError = new Error('AADSTS53003: blocked by conditional access');
    const res = await sendLoopbackCallback(first.redirectUri, { code: 'POLICY_CODE', state: first.state });
    expect(res.status).toBe(200);
    const blocked = await callMailAuth(env.ctx, {
      action: 'poll',
      account: 'm365-loopback-policy',
      waitSeconds: 1,
    });
    expect(blocked.json.status).toBe('blocked_by_policy');
    expect(blocked.text).toContain('管理员');
    expect(blocked.text).not.toContain('method=loopback');

    resetMocks();
    const env2 = makeM365Env('m365-loopback-redirect');
    const started2 = await callMailAuth(env2.ctx, {
      action: 'start',
      account: 'm365-loopback-redirect',
      method: 'loopback',
    });
    expect(started2.isError).toBeUndefined();
    const second = parseLoopbackAuthUrl(started2.json);
    msalMock.codeError = new Error('AADSTS50011: redirect URI mismatch');
    const res2 = await sendLoopbackCallback(second.redirectUri, { code: 'REDIRECT_CODE', state: second.state });
    expect(res2.status).toBe(200);
    const mismatch = await callMailAuth(env2.ctx, {
      action: 'poll',
      account: 'm365-loopback-redirect',
      waitSeconds: 1,
    });
    expect(mismatch.json.status).toBe('redirect_mismatch');
    expect(mismatch.text).toContain('设备码');
    expect(mismatch.text).toContain('oauth.redirectHost');
  });

  it('oauth.redirectHost 生效：redirect_uri 与 auth_url 使用配置的主机', async () => {
    const env = makeM365Env('m365-loopback-host', { oauth: { redirectHost: 'localhost' } });
    const started = await callMailAuth(env.ctx, {
      action: 'start',
      account: 'm365-loopback-host',
      method: 'loopback',
    });
    expect(started.isError).toBeUndefined();
    const { redirectUri, state } = parseLoopbackAuthUrl(started.json);
    expect(redirectUri).toMatch(/^http:\/\/localhost:\d+$/);
    expect(String(started.json.auth_url)).toContain('redirect_uri=http%3A%2F%2Flocalhost%3A');
    const request = msalMock.authCodeUrlCalls[0] as { redirectUri?: string };
    expect(request.redirectUri).toBe(redirectUri);

    const res = await sendLoopbackCallback(redirectUri, { code: 'HOST_CODE', state });
    expect(res.status).toBe(200);
    const polled = await callMailAuth(env.ctx, {
      action: 'poll',
      account: 'm365-loopback-host',
      waitSeconds: 1,
    });
    expect(polled.json.status).toBe('authorized');
  });

  it('method 非法值给出明确错误', async () => {
    const env = makeM365Env('m365-bad-method');
    const result = await callMailAuth(env.ctx, {
      action: 'start',
      account: 'm365-bad-method',
      method: 'magic',
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('method');
  });

  it('非 m365 账号调用 mail_auth 给出明确错误', async () => {
    const env = makeMailTestEnv(() => [
      { id: 'imap-auth', provider: 'imap', address: 'u@qq.com', secretRef: { type: 'env', name: 'AA_X' } },
    ]);
    envs.push(env);
    const result = await callMailAuth(env.ctx, { action: 'start', account: 'imap-auth' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('m365');
  });
});

describe('m365 令牌获取错误区分', () => {
  it('未授权（缺 token 文件）/ 网络代理不通 / 续期失败 各自给不同文案，不误报 refresh_failed', async () => {
    const env = makeM365Env('m365-token-errors');
    const account = env.ctx.config.accounts[0]!;

    const missing = await captureError(acquireM365AccessToken(env.ctx, account));
    expect(missing).toBeInstanceOf(CredentialError);
    expect(missing.message).toContain('尚未授权');
    expect(missing.message).toContain('mail_auth');

    const tokenPath = writeM365Token(env, 'm365-token-errors');
    msalMock.accounts = [{ homeAccountId: 'acc' }];
    msalMock.silentError = Object.assign(new Error('getaddrinfo ENOTFOUND login.microsoftonline.com'), {
      code: 'ENOTFOUND',
    });
    const network = await captureError(acquireM365AccessToken(env.ctx, account));
    expect(network).toBeInstanceOf(MailNetworkError);
    expect(network.message).toMatch(/网络|代理/);
    expect(network.message).toContain('proxy');
    expect(network.message).not.toContain('refresh_failed');
    expect(existsSync(`${tokenPath}.refresh_failed`)).toBe(false);

    msalMock.silentError = Object.assign(new Error('AADSTS700082: refresh token expired'), {
      errorCode: 'invalid_grant',
    });
    const refresh = await captureError(acquireM365AccessToken(env.ctx, account));
    expect(refresh).toBeInstanceOf(RefreshFailedError);
    expect(refresh.message).toContain('refresh_failed');
    expect(existsSync(`${tokenPath}.refresh_failed`)).toBe(true);

    // 其它错误不归为 refresh_failed，且脱敏
    msalMock.silentError = Object.assign(new Error('unexpected: access_token=LEAK_TOKEN_SENTINEL'), {
      errorCode: 'server_error',
    });
    const other = await captureError(acquireM365AccessToken(env.ctx, account));
    expect(other.message).toContain('M365 令牌续期失败');
    expect(other.message).not.toContain('refresh_failed');
    expect(other.message).not.toContain('LEAK_TOKEN_SENTINEL');
  });

  it('status 对 m365 默认 tokens 文件给出健康状态且不回显文件内容', async () => {
    const env = makeM365Env('m365-status');
    const tool = registerStatusTools(env.ctx)[0]!;
    const missingRes = await tool.handler({});
    const missingJson = JSON.parse(missingRes.content[0]?.text ?? '{}') as {
      accounts: Array<{ tokenHealth: string; credentialRef: string }>;
    };
    expect(missingJson.accounts[0]?.tokenHealth).toBe('missing');
    expect(missingJson.accounts[0]?.credentialRef).toBe('file');

    writeM365Token(env, 'm365-status');
    const okRes = await tool.handler({});
    const okText = okRes.content[0]?.text ?? '';
    const okJson = JSON.parse(okText) as {
      accounts: Array<{ tokenHealth: string }>;
    };
    expect(okJson.accounts[0]?.tokenHealth).toBe('ok');
    expect(okText).not.toContain('AccessToken');
    expect(okText).not.toContain('"k"');
  });

  it('runAccountAuth 对 m365 默认走设备码授权（可注入 mock）', async () => {
    const env = makeM365Env('m365-cli-auth');
    let calls = 0;
    const tokenPath = join(env.env.home, 'tokens', 'm365-cli-auth.json');
    const result = await runAccountAuth(env.ctx, env.ctx.config.accounts[0]!, {
      device: true,
      isTTY: false,
      print: () => undefined,
      authorizeM365Device: async () => {
        calls += 1;
        return { tokenPath };
      },
    });
    expect(result).toEqual({ kind: 'm365', tokenPath });
    expect(calls).toBe(1);
  });

  it('runAccountAuth 对 m365 --loopback 走回环授权（可注入 mock）', async () => {
    const env = makeM365Env('m365-cli-loopback');
    let calls = 0;
    const tokenPath = join(env.env.home, 'tokens', 'm365-cli-loopback.json');
    const result = await runAccountAuth(env.ctx, env.ctx.config.accounts[0]!, {
      loopback: true,
      isTTY: false,
      print: () => undefined,
      authorizeM365Loopback: async () => {
        calls += 1;
        return { tokenPath };
      },
    });
    expect(result).toEqual({ kind: 'm365', tokenPath });
    expect(calls).toBe(1);
  });
});
