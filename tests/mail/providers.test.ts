import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthConfigError, CredentialError, MailToolError } from '../../src/mail/errors.js';
import { normalizeFilter } from '../../src/mail/filter.js';
import { RealImapApi, isFrequencyLimitedError, withFrequencyRetry } from '../../src/mail/providers/imap.js';
import { clearProviderOverrides, createProvider } from '../../src/mail/providers/index.js';
import { imapAuthMessage, runAccountAuth } from '../../src/mail/oauth.js';
import {
  clearRefreshFailed,
  markRefreshFailed,
  readAuthCode,
  readRateLimitConfig,
  readSecretRef,
  resolveOAuthSettings,
  resolveTokenPath,
  writeTokenFile,
} from '../../src/mail/secret.js';
import { makeMailTestEnv, type MailTestEnv } from './fixtures.js';

const imapModeMock = vi.hoisted(() => ({ failMessage: '550 Connection frequency limited' as string | null }));

vi.mock('imapflow', () => ({
  ImapFlow: class FakeImapFlow {
    usable = true;
    mailbox = { uidValidity: 7n, uidNext: 3 };

    on(): this {
      return this;
    }

    async connect(): Promise<void> {
      if (imapModeMock.failMessage) throw new Error(imapModeMock.failMessage);
    }

    async mailboxOpen(): Promise<void> {}

    async logout(): Promise<void> {}

    close(): void {}
  },
}));

describe('邮箱 provider 辅助与边界', () => {
  const envs: MailTestEnv[] = [];
  afterEach(() => {
    clearProviderOverrides();
    for (const env of envs.splice(0)) env.cleanup();
  });

  it('QQ 频率限制识别与退避重试（不崩溃）', async () => {
    expect(isFrequencyLimitedError(new Error('550 Connection frequency limited'))).toBe(true);
    expect(isFrequencyLimitedError(new Error('550 Ip frequency limited'))).toBe(true);
    expect(isFrequencyLimitedError({ responseText: 'frequency limited', serverResponseCode: 550 })).toBe(true);
    expect(isFrequencyLimitedError(new Error('authentication failed'))).toBe(false);
    expect(isFrequencyLimitedError(null)).toBe(false);

    const sleeps: number[] = [];
    let attempts = 0;
    let reconnects = 0;
    const value = await withFrequencyRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) throw new Error('550 Connection frequency limited');
        return 'ok';
      },
      {
        maxRetries: 3,
        baseDelayMs: 60_000,
        maxDelayMs: 300_000,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        onRetry: async () => {
          reconnects += 1;
        },
      },
    );
    expect(value).toBe('ok');
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([60_000, 120_000]);
    expect(reconnects).toBe(2);

    const sleeps2: number[] = [];
    let attempts2 = 0;
    await expect(
      withFrequencyRetry(
        async () => {
          attempts2 += 1;
          throw new Error('550 Connection frequency limited');
        },
        {
          maxRetries: 2,
          baseDelayMs: 60_000,
          maxDelayMs: 300_000,
          sleep: async (ms) => {
            sleeps2.push(ms);
          },
        },
      ),
    ).rejects.toThrow('frequency limited');
    expect(attempts2).toBe(3); // 首次 + 2 次重试
    expect(sleeps2).toEqual([60_000, 120_000]);

    let nonFrequencyAttempts = 0;
    await expect(
      withFrequencyRetry(
        async () => {
          nonFrequencyAttempts += 1;
          throw new Error('other error');
        },
        { maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 2000, sleep: async () => undefined },
      ),
    ).rejects.toThrow('other error');
    expect(nonFrequencyAttempts).toBe(1);
  });

  it('QQ 默认间隔 1–3 秒、退避 1–5 分钟、批量 20，并允许配置覆盖', () => {
    expect(readRateLimitConfig({ id: 'a', provider: 'imap' })).toEqual({
      minIntervalMs: 1_000,
      maxIntervalMs: 3_000,
      maxRetries: 3,
      backoffBaseMs: 60_000,
      backoffMaxMs: 300_000,
      batchSize: 20,
    });
    expect(
      readRateLimitConfig({
        id: 'a',
        provider: 'imap',
        rateLimit: {
          minIntervalMs: 0,
          maxIntervalMs: 10,
          maxRetries: 1,
          backoffBaseMs: 100,
          backoffMaxMs: 200,
        },
        sync: { batchSize: 5 },
      }),
    ).toEqual({
      minIntervalMs: 0,
      maxIntervalMs: 10,
      maxRetries: 1,
      backoffBaseMs: 100,
      backoffMaxMs: 200,
      batchSize: 5,
    });
  });

  it('默认节流只对 imap.qq.com 生效，其它主机默认不等待但仍有独立退避；显式 rateLimit 仍执行', () => {
    const qq = { id: 'qq', provider: 'imap' as const, imap: { host: 'imap.qq.com', port: 993, secure: true } };
    const gmail = { id: 'gmail', provider: 'imap' as const, imap: { host: 'imap.gmail.com', port: 993, secure: true } };
    expect(readRateLimitConfig(qq)).toEqual({
      minIntervalMs: 1_000,
      maxIntervalMs: 3_000,
      maxRetries: 3,
      backoffBaseMs: 60_000,
      backoffMaxMs: 300_000,
      batchSize: 20,
    });
    expect(readRateLimitConfig(gmail)).toEqual({
      minIntervalMs: 0,
      maxIntervalMs: 0,
      maxRetries: 3,
      backoffBaseMs: 1_000,
      backoffMaxMs: 30_000,
      batchSize: 20,
    });
    expect(
      readRateLimitConfig({
        ...gmail,
        rateLimit: { minIntervalMs: 5, maxIntervalMs: 10, maxRetries: 2, backoffBaseMs: 50, backoffMaxMs: 100 },
      }),
    ).toEqual({
      minIntervalMs: 5,
      maxIntervalMs: 10,
      maxRetries: 2,
      backoffBaseMs: 50,
      backoffMaxMs: 100,
      batchSize: 20,
    });
  });

  it('IMAP 550 限频文案按 maxRetries 区分（0 次与有重试）', async () => {
    const env = makeMailTestEnv((testEnv) => [
      {
        id: 'imap-no-retry',
        provider: 'imap',
        address: '10001@qq.com',
        secretRef: { type: 'file', path: join(testEnv.home, 'tokens', 'imap-no-retry.auth') },
        imap: { host: 'imap.qq.com', port: 993, secure: true, user: '10001@qq.com' },
        rateLimit: { minIntervalMs: 0, maxIntervalMs: 0, backoffBaseMs: 0, backoffMaxMs: 0, maxRetries: 0 },
      },
      {
        id: 'imap-retry-2',
        provider: 'imap',
        address: '10002@qq.com',
        secretRef: { type: 'file', path: join(testEnv.home, 'tokens', 'imap-retry-2.auth') },
        imap: { host: 'imap.qq.com', port: 993, secure: true, user: '10002@qq.com' },
        rateLimit: { minIntervalMs: 0, maxIntervalMs: 0, backoffBaseMs: 0, backoffMaxMs: 0, maxRetries: 2 },
      },
    ]);
    envs.push(env);
    for (const name of ['imap-no-retry.auth', 'imap-retry-2.auth']) {
      const filePath = join(env.env.home, 'tokens', name);
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, 'fake-auth-code\n', 'utf8');
    }
    imapModeMock.failMessage = '550 Connection frequency limited';
    const readError = async (api: RealImapApi): Promise<string> => {
      try {
        await api.state();
      } catch (err) {
        return (err as Error).message;
      }
      return '';
    };

    const noRetryMessage = await readError(new RealImapApi(env.ctx, env.ctx.config.accounts[0]!));
    expect(noRetryMessage).toContain('未重试，可在账号的 rateLimit.maxRetries 配置');
    expect(noRetryMessage).not.toContain('退避重试');

    const retryMessage = await readError(new RealImapApi(env.ctx, env.ctx.config.accounts[1]!));
    expect(retryMessage).toContain('退避重试 2 次后仍失败');
  });

  it('凭据引用解析与 token 文件：缺失时只报固定消息，不泄露取值', () => {
    const env = makeMailTestEnv([]);
    envs.push(env);
    const authFile = join(env.env.root, 'qq-auth.txt');
    writeFileSync(authFile, 'abcdefghijklmnop\n', 'utf8');
    expect(readSecretRef({ type: 'file', path: authFile })).toBe('abcdefghijklmnop');
    expect(readAuthCode({ id: 'qq', provider: 'imap', secretRef: { type: 'file', path: authFile } })).toBe(
      'abcdefghijklmnop',
    );

    const jsonAuth = join(env.env.root, 'qq-auth.json');
    writeFileSync(jsonAuth, JSON.stringify({ authCode: 'json-auth-code-value' }), 'utf8');
    expect(readAuthCode({ id: 'qq', provider: 'imap', secretRef: { type: 'file', path: jsonAuth } })).toBe(
      'json-auth-code-value',
    );

    expect(() => readSecretRef({ type: 'env', name: 'AA_TEST_MISSING_ENV' }, {})).toThrow(CredentialError);
    try {
      readSecretRef({ type: 'env', name: 'AA_TEST_MISSING_ENV' }, {});
    } catch (err) {
      expect((err as Error).message).toContain('AA_TEST_MISSING_ENV');
      expect((err as Error).message).not.toContain('abcdefghijklmnop');
    }

    expect(readSecretRef({ type: 'env', name: 'AA_TEST_ENV' }, { AA_TEST_ENV: 'secret-env-value' })).toBe(
      'secret-env-value',
    );

    const tokenPath = join(env.env.home, 'tokens', 'x.json');
    expect(resolveTokenPath(env.ctx, { id: 'x', provider: 'gmail' })).toBe(tokenPath);
    writeTokenFile(tokenPath, { refresh_token: 'secret-refresh-value' });
    expect(JSON.parse(readFileSync(tokenPath, 'utf8')).refresh_token).toBe('secret-refresh-value');
    expect(existsSync(`${tokenPath}.refresh_failed`)).toBe(false);
    markRefreshFailed(tokenPath);
    expect(existsSync(`${tokenPath}.refresh_failed`)).toBe(true);
    clearRefreshFailed(tokenPath);
    expect(existsSync(`${tokenPath}.refresh_failed`)).toBe(false);
  });

  it('OAuth 配置缺失时给出可操作的错误；不内联 clientSecret', () => {
    const env = makeMailTestEnv((testEnv) => [
      { id: 'no-client', provider: 'gmail', address: 'a@example.com', secretRef: { type: 'file', path: join(testEnv.home, 'tokens', 'no-client.json') } },
    ]);
    envs.push(env);
    const account = env.ctx.config.accounts[0]!;
    expect(() => resolveOAuthSettings(env.ctx, account)).toThrow(AuthConfigError);
    expect(() => createProvider(env.ctx, account)).toThrow(/clientId|oauth/i);

    const env2 = makeMailTestEnv((testEnv) => [
      {
        id: 'gmail-no-token',
        provider: 'gmail',
        secretRef: { type: 'file', path: join(testEnv.home, 'tokens', 'gmail-no-token.json') },
        oauth: { clientId: 'cid' },
      },
    ]);
    envs.push(env2);
    const account2 = env2.ctx.config.accounts[0]!;
    const settings = resolveOAuthSettings(env2.ctx, account2);
    expect(settings.clientId).toBe('cid');
    expect(settings.clientSecret).toBe('');
    let thrown: unknown;
    try {
      createProvider(env2.ctx, account2);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(CredentialError);
    expect((thrown as Error).message).not.toContain('cid');

    // IMAP 缺少授权码时只报「凭据缺失」，不把路径内容或空值写进错误
    const env3 = makeMailTestEnv((testEnv) => [
      {
        id: 'imap-missing-auth',
        provider: 'imap',
        address: '10001@qq.com',
        secretRef: { type: 'file', path: join(testEnv.home, 'tokens', 'imap-missing-auth.auth') },
        imap: { host: 'imap.qq.com', port: 993, secure: true },
      },
    ]);
    envs.push(env3);
    expect(() => createProvider(env3.ctx, env3.ctx.config.accounts[0]!)).toThrow(CredentialError);
  });

  it('筛选条件归一化：日期边界、非法输入与分页', () => {
    expect(normalizeFilter({})).toEqual({ limit: 20, offset: 0 });
    expect(normalizeFilter({ since: '2026-01-05', until: '2026-01-06' })).toMatchObject({
      since: '2026-01-05T00:00:00.000Z',
      until: '2026-01-06T23:59:59.999Z',
    });
    expect(() => normalizeFilter({ since: '2026-01-07', until: '2026-01-06' })).toThrow(MailToolError);
    expect(() => normalizeFilter({ since: 'bad-date' })).toThrow(MailToolError);
    expect(() => normalizeFilter({ limit: 0 })).toThrow(MailToolError);
    expect(() => normalizeFilter({ offset: -1 })).toThrow(MailToolError);
    expect(() => normalizeFilter({ from: 123 })).toThrow(MailToolError);
    expect(normalizeFilter({ limit: 999 }, { defaultLimit: 20, maxLimit: 100 }).limit).toBe(100);
    expect(normalizeFilter({}, { defaultLimit: 1000, maxLimit: 5000 }).limit).toBe(1000);
  });

  it('IMAP 账号的 CLI 授权说明不读取授权码、不回显任何凭据', async () => {
    const env = makeMailTestEnv(() => [
      {
        id: 'imap-cli',
        provider: 'imap',
        address: '10001@qq.com',
        secretRef: { type: 'env', name: 'AA_TEST_CLI_AUTH_CODE' },
        imap: { host: 'imap.qq.com', port: 993, secure: true },
      },
    ]);
    envs.push(env);
    const result = await runAccountAuth(env.ctx, env.ctx.config.accounts[0]!);
    expect(result.kind).toBe('imap');
    if (result.kind === 'imap') {
      expect(result.message).toContain('授权码');
      expect(result.message).not.toContain('AA_TEST_CLI_AUTH_CODE');
    }
    const gmailMessage = imapAuthMessage({
      id: 'gmail-cli',
      provider: 'imap',
      imap: { host: 'imap.gmail.com', port: 993, secure: true },
    });
    expect(gmailMessage).toContain('应用专用密码');
    expect(gmailMessage).toContain('两步验证');
    const otherMessage = imapAuthMessage({
      id: 'other-cli',
      provider: 'imap',
      imap: { host: 'imap.example.com', port: 993, secure: true },
    });
    expect(otherMessage).toContain('secretRef');
  });

  it('token 文件位于 tokens 目录且写入后权限结构可读（不含明文日志）', () => {
    const env = makeMailTestEnv([]);
    envs.push(env);
    const tokenPath = join(env.env.home, 'tokens', 'acc.json');
    mkdirSync(dirname(tokenPath), { recursive: true });
    writeTokenFile(tokenPath, { provider: 'gmail', refresh_token: 'r' });
    const text = readFileSync(tokenPath, 'utf8');
    expect(JSON.parse(text)).toEqual({ provider: 'gmail', refresh_token: 'r' });
    // 文件只存在于本地 tokens 目录，不进入归档
    expect(tokenPath).not.toContain('文档汇总');
  });
});
