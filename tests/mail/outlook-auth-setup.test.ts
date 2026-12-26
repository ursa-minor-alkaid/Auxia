// Outlook 首次授权引导与常见报错提示：交互输入 / --client-id / 非终端 / 报错映射 / 打码 / README 文案同步。
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthConfigError } from '../../src/mail/errors.js';
import { runAccountAuth } from '../../src/mail/oauth.js';
import {
  OUTLOOK_REGISTRATION_STEPS,
  extractAuthErrorText,
  formatOutlookAuthError,
  normalizeOutlookClientId,
  promptOutlookClientId,
  redactOAuthErrorParams,
  renderOutlookRegistrationSteps,
} from '../../src/mail/outlook-setup.js';
import { writeMsalCacheWithClientId } from '../../src/mail/providers/outlook.js';
import { resolveOAuthSettings, writeTokenFile } from '../../src/mail/secret.js';
import { makeMailTestEnv, type MailTestEnv } from './fixtures.js';

const GUID = '11111111-2222-3333-4444-555555555555';

/** 模拟交互终端：每次打印“直接回车退出”提示时，按顺序喂入下一条回答。 */
function scriptedPrompt(answers: string[]): {
  input: PassThrough;
  output: PassThrough;
  text(): string;
} {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  let index = 0;
  output.on('data', (chunk: Buffer | string) => {
    const piece = String(chunk);
    text += piece;
    if (piece.includes('请粘贴「应用程序(客户端) ID」') && index < answers.length) {
      const answer = answers[index]!;
      index += 1;
      input.write(`${answer}\n`);
    }
  });
  return { input, output, text: () => text };
}

function makeOutlookCliEnv(existingToken?: Record<string, unknown>): MailTestEnv & { tokenPath: string } {
  const env = makeMailTestEnv((testEnv) => [
    {
      id: 'outlook-cli',
      provider: 'outlook',
      address: 'someone@outlook.com',
      secretRef: { type: 'file', path: join(testEnv.home, 'tokens', 'outlook-cli.json') },
    },
  ]);
  const tokenPath = join(env.env.home, 'tokens', 'outlook-cli.json');
  if (existingToken) {
    mkdirSync(dirname(tokenPath), { recursive: true });
    writeTokenFile(tokenPath, existingToken);
  }
  return { ...env, tokenPath };
}

describe('Outlook 授权引导与错误提示', () => {
  const envs: MailTestEnv[] = [];
  afterEach(() => {
    for (const env of envs.splice(0)) env.cleanup();
  });

  it('无 clientId + 交互输入合法 GUID：保存 client_id（合并已有字段）并继续授权', async () => {
    const env = makeOutlookCliEnv({ keep_field: 'keep-value' });
    envs.push(env);
    const account = env.ctx.config.accounts[0]!;
    const prints: string[] = [];
    const prompt = scriptedPrompt([GUID]);
    let savedBeforeAuth = '';
    let authCalls = 0;
    const result = await runAccountAuth(env.ctx, account, {
      isTTY: true,
      input: prompt.input,
      output: prompt.output,
      print: (text) => prints.push(text),
      authorizeOutlook: async () => {
        authCalls += 1;
        savedBeforeAuth = JSON.parse(readFileSync(env.tokenPath, 'utf8')).client_id;
        return { tokenPath: env.tokenPath };
      },
    });
    expect(result).toEqual({ kind: 'outlook', tokenPath: env.tokenPath });
    expect(authCalls).toBe(1);
    expect(savedBeforeAuth).toBe(GUID);
    const saved = JSON.parse(readFileSync(env.tokenPath, 'utf8')) as Record<string, unknown>;
    expect(saved.client_id).toBe(GUID);
    expect(saved.keep_field).toBe('keep-value');
    expect(prompt.text()).toContain('请粘贴「应用程序(客户端) ID」');
    const printed = prints.join('\n');
    expect(printed).toContain('entra.microsoft.com');
    expect(printed).toContain('已保存客户端 ID');
    expect(printed).not.toContain(GUID);
  });

  it('输入不合法时重新提示直到合法；不合法后直接回车则取消且不授权', async () => {
    const env = makeOutlookCliEnv();
    envs.push(env);
    const account = env.ctx.config.accounts[0]!;

    const retryPrompt = scriptedPrompt(['not-a-guid', GUID]);
    let calls = 0;
    const retried = await runAccountAuth(env.ctx, account, {
      isTTY: true,
      input: retryPrompt.input,
      output: retryPrompt.output,
      print: () => undefined,
      authorizeOutlook: async () => {
        calls += 1;
        return { tokenPath: env.tokenPath };
      },
    });
    expect(retried.kind).toBe('outlook');
    expect(calls).toBe(1);
    expect(retryPrompt.text()).toContain('格式不对');
    expect(JSON.parse(readFileSync(env.tokenPath, 'utf8')).client_id).toBe(GUID);

    const env2 = makeOutlookCliEnv();
    envs.push(env2);
    const cancelPrompt = scriptedPrompt(['still-bad', '']);
    const prints: string[] = [];
    let cancelledCalls = 0;
    const cancelled = await runAccountAuth(env2.ctx, env2.ctx.config.accounts[0]!, {
      isTTY: true,
      input: cancelPrompt.input,
      output: cancelPrompt.output,
      print: (text) => prints.push(text),
      authorizeOutlook: async () => {
        cancelledCalls += 1;
        return { tokenPath: env2.tokenPath };
      },
    });
    expect(cancelled.kind).toBe('cancelled');
    expect(cancelledCalls).toBe(0);
    expect(existsSync(env2.tokenPath)).toBe(false);
    expect(prints.join('\n')).toContain('已取消授权');
  });

  it('非交互终端只打印指引并给出明确错误，不等待输入', async () => {
    const env = makeOutlookCliEnv();
    envs.push(env);
    const prints: string[] = [];
    let calls = 0;
    const fakeInput = new PassThrough();
    const fakeOutput = new PassThrough();
    let thrown: unknown;
    try {
      await runAccountAuth(env.ctx, env.ctx.config.accounts[0]!, {
        isTTY: false,
        input: fakeInput,
        output: fakeOutput,
        print: (text) => prints.push(text),
        authorizeOutlook: async () => {
          calls += 1;
          return { tokenPath: env.tokenPath };
        },
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(AuthConfigError);
    expect((thrown as Error).message).toContain('--client-id');
    expect((thrown as Error).message).toContain('oauth.clientId');
    expect(calls).toBe(0);
    expect(existsSync(env.tokenPath)).toBe(false);
    const printed = prints.join('\n');
    expect(printed).toContain('entra.microsoft.com');
    expect(printed).toContain('允许公共客户端流');
    expect(fakeOutput.listenerCount('data')).toBe(0);
  });

  it('--client-id 参数校验 GUID 后保存并继续授权（无需终端）', async () => {
    const env = makeOutlookCliEnv();
    envs.push(env);
    const account = env.ctx.config.accounts[0]!;
    let calls = 0;
    const result = await runAccountAuth(env.ctx, account, {
      clientIdFlag: `  ${GUID}  `,
      isTTY: false,
      print: () => undefined,
      authorizeOutlook: async () => {
        calls += 1;
        return { tokenPath: env.tokenPath };
      },
    });
    expect(result.kind).toBe('outlook');
    expect(calls).toBe(1);
    expect(JSON.parse(readFileSync(env.tokenPath, 'utf8')).client_id).toBe(GUID);

    const env2 = makeOutlookCliEnv();
    envs.push(env2);
    const prints: string[] = [];
    let badCalls = 0;
    let thrown: unknown;
    try {
      await runAccountAuth(env2.ctx, env2.ctx.config.accounts[0]!, {
        clientIdFlag: 'not-a-guid',
        isTTY: false,
        print: (text) => prints.push(text),
        authorizeOutlook: async () => {
          badCalls += 1;
          return { tokenPath: env2.tokenPath };
        },
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(AuthConfigError);
    expect((thrown as Error).message).toContain('--client-id');
    expect(badCalls).toBe(0);
    expect(existsSync(env2.tokenPath)).toBe(false);
    expect(prints.join('\n')).toContain('entra.microsoft.com');
    expect(normalizeOutlookClientId('x')).toBeNull();
    expect(normalizeOutlookClientId(` ${GUID.toUpperCase()} `)).toBe(GUID.toUpperCase());
  });

  it('账号配置已有 oauth.clientId 时直接授权，不提示、不写 client_id', async () => {
    const env = makeMailTestEnv((testEnv) => [
      {
        id: 'outlook-configured',
        provider: 'outlook',
        secretRef: { type: 'file', path: join(testEnv.home, 'tokens', 'outlook-configured.json') },
        oauth: { clientId: GUID },
      },
    ]);
    envs.push(env);
    const prints: string[] = [];
    let calls = 0;
    const result = await runAccountAuth(env.ctx, env.ctx.config.accounts[0]!, {
      isTTY: false,
      print: (text) => prints.push(text),
      authorizeOutlook: async () => {
        calls += 1;
        return { tokenPath: join(env.env.home, 'tokens', 'outlook-configured.json') };
      },
    });
    expect(result.kind).toBe('outlook');
    expect(calls).toBe(1);
    expect(prints).toEqual([]);
  });

  it('--client-id 与配置的 oauth.clientId 不一致时：本次授权使用 --client-id 并提示同步配置', async () => {
    const other = '22222222-3333-4444-5555-666666666666';
    const env = makeMailTestEnv((testEnv) => [
      {
        id: 'outlook-flag-override',
        provider: 'outlook',
        address: 'someone@outlook.com',
        secretRef: { type: 'file', path: join(testEnv.home, 'tokens', 'outlook-flag-override.json') },
        oauth: { clientId: other },
      },
    ]);
    envs.push(env);
    const tokenPath = join(env.env.home, 'tokens', 'outlook-flag-override.json');
    const prints: string[] = [];
    let seenClientId = '';
    let seenOauthClientId = '';
    const result = await runAccountAuth(env.ctx, env.ctx.config.accounts[0]!, {
      clientIdFlag: GUID,
      isTTY: false,
      print: (text) => prints.push(text),
      authorizeOutlook: async (ctx, account) => {
        seenClientId = resolveOAuthSettings(ctx, account).clientId;
        seenOauthClientId = String((account as { oauth?: { clientId?: string } }).oauth?.clientId ?? '');
        return { tokenPath };
      },
    });
    expect(result).toEqual({ kind: 'outlook', tokenPath });
    expect(seenClientId).toBe(GUID);
    expect(seenOauthClientId).toBe(GUID);
    expect(JSON.parse(readFileSync(tokenPath, 'utf8')).client_id).toBe(GUID);
    expect(prints.join('\n')).toContain(
      '配置里的 oauth.clientId 与 --client-id 不一致，本次使用 --client-id，建议同步修改配置',
    );

    const envSame = makeMailTestEnv((testEnv) => [
      {
        id: 'outlook-flag-same',
        provider: 'outlook',
        address: 'someone@outlook.com',
        secretRef: { type: 'file', path: join(testEnv.home, 'tokens', 'outlook-flag-same.json') },
        oauth: { clientId: GUID },
      },
    ]);
    envs.push(envSame);
    const samePrints: string[] = [];
    const same = await runAccountAuth(envSame.ctx, envSame.ctx.config.accounts[0]!, {
      clientIdFlag: GUID,
      isTTY: false,
      print: (text) => samePrints.push(text),
      authorizeOutlook: async () => ({ tokenPath: join(envSame.env.home, 'tokens', 'outlook-flag-same.json') }),
    });
    expect(same.kind).toBe('outlook');
    expect(samePrints.join('\n')).not.toContain('不一致');
  });

  it('交互提问在输入流结束或收到 SIGINT 时立即按取消返回', async () => {
    const listenersBefore = process.listenerCount('SIGINT');
    const inputEnded = new PassThrough();
    const outputEnded = new PassThrough();
    const pendingEnded = promptOutlookClientId({ input: inputEnded, output: outputEnded });
    inputEnded.end();
    await expect(pendingEnded).resolves.toEqual({ kind: 'cancelled' });

    const inputSigint = new PassThrough();
    const outputSigint = new PassThrough();
    const pendingSigint = promptOutlookClientId({ input: inputSigint, output: outputSigint });
    process.emit('SIGINT');
    await expect(pendingSigint).resolves.toEqual({ kind: 'cancelled' });
    inputSigint.destroy();
    outputSigint.destroy();
    expect(process.listenerCount('SIGINT')).toBe(listenersBefore);
  });

  it('常见错误码与模式映射到正确的「→ 怎么办」提示', () => {
    const cases: Array<[string, string]> = [
      ['invalid_client: AADSTS7000218: The request body must contain client_assertion', '公共客户端流'],
      ['AADSTS700016: Application with identifier was not found', '客户端 ID'],
      ['AADSTS650053: The app requested an invalid scope', 'Mail.Read'],
      ['invalid_scope: scope not granted', 'Mail.Read'],
      ['AADSTS53003: Access has been blocked by Conditional Access policies', '管理员'],
      ['access_denied: tenant policy', '管理员'],
      ['AADSTS65001: The user or administrator has not consented to use the application', '学校 / 公司账号'],
      ['consent_required', '学校 / 公司账号'],
      ['AADSTS90094: 管理员未同意，需要管理员批准', '联系管理员'],
      ['interaction_required: please sign in', '重新运行授权命令'],
      ['login_required', '重新运行授权命令'],
      ['user_cancelled: user cancelled authentication', '重新运行授权命令'],
      ['AADSTS65004: access_denied user declined', '重新运行授权命令'],
      ['the browser window was closed before completing sign-in', '重新运行授权命令'],
      ['授权超时（10 分钟），请重试', '重新运行授权命令'],
      ['getaddrinfo ENOTFOUND login.microsoftonline.com', 'proxy'],
      ['connect ECONNREFUSED 127.0.0.1:7890', 'proxy'],
      ['connect ETIMEDOUT login.microsoftonline.com:443', 'proxy'],
      ['read ECONNRESET', 'proxy'],
    ];
    for (const [raw, keyword] of cases) {
      const formatted = formatOutlookAuthError(raw);
      expect(formatted).toContain(raw);
      expect(formatted).toContain('→ 怎么办');
      expect(formatted).toContain(keyword);
    }
    const networkHint = formatOutlookAuthError('getaddrinfo ENOTFOUND login.microsoftonline.com');
    expect(networkHint).toContain('login.microsoftonline.com');
    expect(networkHint).toContain('系统代理');

    const unknown = 'unexpected_error: something went wrong';
    expect(formatOutlookAuthError(unknown)).toBe(unknown);
  });

  it('错误文本里的授权码 / 令牌查询参数值被打码；MSAL errorCode 会被提取', () => {
    const raw =
      'GET https://login.microsoftonline.com/common/oauth2/v2.0/authorize?code=CODE_SECRET_123&access_token=ACCESS_SECRET_456&refresh_token=REFRESH_SECRET_789&id_token=ID_SECRET_000&state=keep-me#code=FRAG_SECRET_999';
    const safe = formatOutlookAuthError(raw);
    for (const secret of ['CODE_SECRET_123', 'ACCESS_SECRET_456', 'REFRESH_SECRET_789', 'ID_SECRET_000', 'FRAG_SECRET_999']) {
      expect(safe).not.toContain(secret);
    }
    expect(safe).toContain('code=[REDACTED]');
    expect(safe).toContain('access_token=[REDACTED]');
    expect(safe).toContain('refresh_token=[REDACTED]');
    expect(safe).toContain('id_token=[REDACTED]');
    expect(safe).toContain('state=keep-me');
    expect(redactOAuthErrorParams('?code=a&keep=b')).toBe('?code=[REDACTED]&keep=b');
    // 不带 URL 前缀的裸键也要打码；error_code / errorCode 这类错误码不受影响
    expect(redactOAuthErrorParams('oauth error code=SECRETCODE123 done')).toBe('oauth error code=[REDACTED] done');
    expect(redactOAuthErrorParams('access_token=BARE_TOKEN_1;refresh_token=BARE_TOKEN_2')).toBe(
      'access_token=[REDACTED];refresh_token=[REDACTED]',
    );
    expect(redactOAuthErrorParams('error_code=invalid_grant&errorCode=invalid_client&error=access_denied')).toBe(
      'error_code=invalid_grant&errorCode=invalid_client&error=access_denied',
    );
    expect(redactOAuthErrorParams('error_code=invalid_grant&errorCode=invalid_client&status_code=403')).toBe(
      'error_code=invalid_grant&errorCode=invalid_client&status_code=403',
    );
    expect(formatOutlookAuthError('authorization failed code=BARE_CODE_42')).not.toContain('BARE_CODE_42');

    // JSON（单双引号）与冒号形式
    const jsonRedacted = redactOAuthErrorParams(
      `{"code":"JSON_SECRET_1",'access_token':'JSON_SECRET_2',"error_code":"KEEP_CODE","errorCode":"KEEP_CODE_2","status_code":403}`,
    );
    for (const secret of ['JSON_SECRET_1', 'JSON_SECRET_2']) expect(jsonRedacted).not.toContain(secret);
    expect(jsonRedacted).toContain('"code":"[REDACTED]"');
    expect(jsonRedacted).toContain("'access_token':'[REDACTED]'");
    expect(jsonRedacted).toContain('"error_code":"KEEP_CODE"');
    expect(jsonRedacted).toContain('"errorCode":"KEEP_CODE_2"');
    expect(jsonRedacted).toContain('"status_code":403');

    const colonRedacted = redactOAuthErrorParams(
      'authorization failed code: COLON_SECRET_1, access_token: COLON_SECRET_2; error_code: KEEP_COLON',
    );
    expect(colonRedacted).not.toContain('COLON_SECRET_1');
    expect(colonRedacted).not.toContain('COLON_SECRET_2');
    expect(colonRedacted).toContain('code: [REDACTED]');
    expect(colonRedacted).toContain('access_token: [REDACTED]');
    expect(colonRedacted).toContain('error_code: KEEP_COLON');

    // URL 编码形式
    const encodedRedacted = redactOAuthErrorParams('GET /callback?code%3DENC_SECRET_1%26state%3Dkeep%26access_token%3DENC_SECRET_2');
    expect(encodedRedacted).not.toContain('ENC_SECRET_1');
    expect(encodedRedacted).not.toContain('ENC_SECRET_2');
    expect(encodedRedacted).toContain('code%3D[REDACTED]');
    expect(encodedRedacted).toContain('state%3Dkeep');

    const msalError = Object.assign(new Error('AADSTS7000218: missing client_assertion'), {
      errorCode: 'invalid_client',
    });
    const text = extractAuthErrorText(msalError);
    expect(text).toContain('invalid_client');
    expect(text).toContain('AADSTS7000218');
    expect(formatOutlookAuthError(text)).toContain('公共客户端流');
  });

  it('注册步骤与 README 共用同一份文案', () => {
    const readme = readFileSync(join(process.cwd(), 'docs/README.zh-CN.md'), 'utf8');
    expect(OUTLOOK_REGISTRATION_STEPS).toHaveLength(6);
    for (const step of OUTLOOK_REGISTRATION_STEPS) {
      expect(readme).toContain(step);
    }
    const rendered = renderOutlookRegistrationSteps();
    expect(rendered).toContain('entra.microsoft.com');
    expect(rendered).toContain('http://localhost');
    expect(rendered).toContain('Mail.Read');
  });

  it('MSAL 缓存写回时保留同文件里的 client_id', () => {
    const env = makeOutlookCliEnv();
    envs.push(env);
    writeMsalCacheWithClientId(
      env.tokenPath,
      JSON.stringify({ AccessToken: { key: 'value' }, RefreshToken: {} }),
    );
    const saved = JSON.parse(readFileSync(env.tokenPath, 'utf8')) as Record<string, unknown>;
    expect(saved.AccessToken).toEqual({ key: 'value' });

    writeTokenFile(env.tokenPath, { client_id: GUID });
    writeMsalCacheWithClientId(env.tokenPath, JSON.stringify({ AccessToken: { a: 1 } }));
    const merged = JSON.parse(readFileSync(env.tokenPath, 'utf8')) as Record<string, unknown>;
    expect(merged.client_id).toBe(GUID);
    expect(merged.AccessToken).toEqual({ a: 1 });
  });
});
