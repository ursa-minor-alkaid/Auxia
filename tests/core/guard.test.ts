import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAudit } from '../../src/core/audit.js';
import {
  createGuard,
  isDeniedUnattendedTool,
  redact,
} from '../../src/core/guard.js';
import { cleanupTempDir, makeTempDir } from './helpers.js';

describe('redact 统一脱敏', () => {
  const cases: Array<{ name: string; raw: string; secrets: string[] }> = [
    {
      name: 'Authorization 头 + Bearer',
      raw: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl',
      secrets: ['eyJhbGciOiJIUzI1NiJ9', 'c2lnbmF0dXJl'],
    },
    { name: 'Bearer 令牌', raw: 'Bearer dummyBearerValue1234567890', secrets: ['dummyBearerValue1234567890'] },
    { name: 'password= 赋值', raw: 'password=dummyPassValue123', secrets: ['dummyPassValue123'] },
    {
      name: 'refresh_token 带引号',
      raw: 'refresh_token: "dummy-refresh-value-123456"',
      secrets: ['dummy-refresh-value-123456'],
    },
    { name: 'api_key 赋值', raw: 'api_key = sk-dummy-key-000001', secrets: ['sk-dummy-key-000001'] },
    { name: 'client_secret', raw: 'client_secret=Q0kRk9PRUJBUg', secrets: ['Q0kRk9PRUJBUg'] },
    { name: '会话密钥中文键', raw: '会话密钥：dummy-session-value', secrets: ['dummy-session-value'] },
    { name: '授权码中文键 + 16 位串', raw: '授权码：abcd1234efgh5678', secrets: ['abcd1234efgh5678'] },
    { name: '独立 16 位字母数字串（QQ 授权码形态）', raw: 'abcd1234efgh5678', secrets: ['abcd1234efgh5678'] },
    {
      name: '长 hex 串',
      raw: '0123456789abcdef0123456789abcdef',
      secrets: ['0123456789abcdef0123456789abcdef'],
    },
    {
      name: '长 base64 串',
      raw: 'dGhpc0lzQUR1bW15QmFzZTY0U3RyaW5nVGhhdExvbmdFbm91Z2g=',
      secrets: ['dGhpc0lzQUR1bW15QmFzZTY0U3RyaW5nVGhhdExvbmdFbm91Z2g='],
    },
    {
      name: 'UUID',
      raw: '123e4567-e89b-12d3-a456-426614174000',
      secrets: ['123e4567-e89b-12d3-a456-426614174000'],
    },
    {
      name: 'URL 内嵌凭据',
      raw: 'https://alice:dummyPassValue123@example.com/path',
      secrets: ['alice', 'dummyPassValue123'],
    },
  ];

  for (const testCase of cases) {
    it(`遮盖 ${testCase.name}`, () => {
      const out = redact(testCase.raw);
      expect(out).toContain('[REDACTED]');
      for (const secret of testCase.secrets) {
        expect(out).not.toContain(secret);
      }
      expect(out).not.toContain('dummyPassValue123');
    });
  }

  it('不误伤普通中文提示与 Windows 归档路径', () => {
    const text = '账号 demo 尚未同步（未同步）';
    expect(redact(text)).toBe(text);
    const winPath = 'D:\\临时\\行政助手开发（临时）\\resources\\文档汇总\\mail';
    expect(redact(winPath)).toBe(winPath);
  });
});

describe('denyIfUnattended 无人值守本地拒绝', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) cleanupTempDir(dir);
  });

  function setup(env: NodeJS.ProcessEnv) {
    const dir = makeTempDir();
    dirs.push(dir);
    const logPath = join(dir, 'audit.log');
    const audit = createAudit(logPath);
    const guard = createGuard({ audit, env });
    return { audit, guard, logPath };
  }

  it('AA_UNATTENDED=1 时拒绝 browser_submit 并写一条审计；不再由行政助手拒绝 memory_commit', () => {
    const { guard, logPath } = setup({ AA_UNATTENDED: '1' });
    expect(isDeniedUnattendedTool('browser_submit')).toBe(true);
    expect(isDeniedUnattendedTool('memory_commit')).toBe(false);
    expect(isDeniedUnattendedTool('memory_handoff')).toBe(false);
    expect(() => guard.denyIfUnattended('browser_submit')).toThrow(/无人值守/);
    expect(() => guard.denyIfUnattended('memory_commit')).not.toThrow();
    expect(existsSync(logPath)).toBe(true);
    const lines = readFileSync(logPath, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(record.action).toBe('browser_submit');
    expect(record.result).toBe('denied');
    expect(typeof record.ts).toBe('string');
  });

  it('未来 login_* 与 browser_submit 同样被拒；status 不受影响', () => {
    const { guard, logPath } = setup({ AA_UNATTENDED: '1' });
    expect(isDeniedUnattendedTool('login_request')).toBe(true);
    expect(isDeniedUnattendedTool('login_confirm')).toBe(true);
    expect(isDeniedUnattendedTool('browser_submit')).toBe(true);
    expect(isDeniedUnattendedTool('status')).toBe(false);

    expect(() => guard.denyIfUnattended('login_request')).toThrow(/无人值守/);
    expect(() => guard.denyIfUnattended('browser_submit')).toThrow(/无人值守/);
    expect(() => guard.denyIfUnattended('status')).not.toThrow();
    expect(readFileSync(logPath, 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it('非无人值守时不抛错、不写审计', () => {
    const { guard, logPath } = setup({});
    expect(() => guard.denyIfUnattended('browser_submit')).not.toThrow();
    expect(existsSync(logPath)).toBe(false);
    const zero = setup({ AA_UNATTENDED: '0' }).guard;
    expect(() => zero.denyIfUnattended('browser_submit')).not.toThrow();
  });

  it('审计写入前脱敏且 sanitize 输出不带明文', () => {
    const { audit, guard, logPath } = setup({});
    audit.record({
      action: 'mail_export',
      target: 'demo',
      result: 'error',
      detail:
        'password=dummySecretValue123 Bearer dummyBearerToken1234567890 授权码：abcd1234efgh5678',
    });
    const content = readFileSync(logPath, 'utf8');
    expect(content).toContain('[REDACTED]');
    expect(content).not.toContain('dummySecretValue123');
    expect(content).not.toContain('dummyBearerToken1234567890');
    expect(content).not.toContain('abcd1234efgh5678');

    const sanitized = guard.sanitize({
      content: [{ type: 'text', text: 'token=dummyTokenValue123456' }],
      isError: true,
    });
    expect(sanitized.isError).toBe(true);
    expect(sanitized.content[0]?.text).not.toContain('dummyTokenValue123456');
  });

  it('OAuth 授权 URL 的公开参数保留原样；同形值出现在非白名单参数名下仍被遮盖', () => {
    const clientId = '9e5f94bc-e8a4-4e73-b8be-63364c29d753';
    const codeChallenge = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const state = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const url =
      `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=${clientId}` +
      `&code_challenge=${codeChallenge}&code_challenge_method=S256&response_type=code` +
      '&redirect_uri=http%3A%2F%2Flocalhost%3A53682&response_mode=query' +
      '&scope=https%3A%2F%2Foutlook.office.com%2FIMAP.AccessAsUser.All%20offline_access' +
      `&state=${state}`;
    // 授权链接必须能原样交给用户打开（UUID / base64url / 长 scope 值不得被遮）。
    expect(redact(url)).toBe(url);

    // 保护只按参数名生效：同形值挂在 token= 这类敏感键下仍然必须被遮盖。
    expect(redact(`https://example.invalid/cb?token=${state}`)).not.toContain(state);
    // 授权码不在白名单内，不得因本次保护而被放行。
    expect(redact(`https://example.invalid/cb?code=${state}`)).not.toContain(`code=${state}`);
  });
});
