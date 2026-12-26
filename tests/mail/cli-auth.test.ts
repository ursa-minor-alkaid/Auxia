// CLI 授权入口形态验证：IMAP 只给授权码指引、不读取/不回显凭据；缺账号参数给出用法。
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { makeMailTestEnv, type MailTestEnv } from './fixtures.js';

const execFileAsync = promisify(execFile);

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<CliResult> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--import', 'tsx', 'src/cli/auth.ts', ...args],
      { cwd: process.cwd(), env, timeout: 20_000 },
    );
    return { code: 0, stdout, stderr };
  } catch (err) {
    const error = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

describe('src/cli/auth.ts 授权 CLI', () => {
  const envs: MailTestEnv[] = [];
  afterEach(() => {
    for (const env of envs.splice(0)) env.cleanup();
  });

  it('IMAP 账号输出授权码指引，不回显环境变量凭据', async () => {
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
    const sentinel = 'CLI_AUTH_CODE_SENTINEL_9876543210';
    const result = await runCli(['imap-cli'], {
      ...process.env,
      AA_CONFIG: env.env.configPath,
      AA_HOME: env.env.home,
      AA_TEST_CLI_AUTH_CODE: sentinel,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('授权码');
    expect(result.stdout).not.toContain(sentinel);
    expect(result.stderr).not.toContain(sentinel);
  });

  it('Gmail 主机打印应用专用密码说明，不回显凭据', async () => {
    const env = makeMailTestEnv(() => [
      {
        id: 'gmail-cli',
        provider: 'imap',
        address: 'someone@gmail.com',
        secretRef: { type: 'env', name: 'AA_TEST_GMAIL_APP_PASSWORD' },
        imap: { host: 'imap.gmail.com', port: 993, secure: true },
      },
    ]);
    envs.push(env);
    const sentinel = 'GMAIL_APP_PASSWORD_SENTINEL_1234567890';
    const result = await runCli(['gmail-cli'], {
      ...process.env,
      AA_CONFIG: env.env.configPath,
      AA_HOME: env.env.home,
      AA_TEST_GMAIL_APP_PASSWORD: sentinel,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('应用专用密码');
    expect(result.stdout).toContain('两步验证');
    expect(result.stdout).not.toContain(sentinel);
    expect(result.stderr).not.toContain(sentinel);
  });

  it('缺少账号参数或账号不存在时非零退出并给出中文提示', async () => {
    const env = makeMailTestEnv([]);
    envs.push(env);
    const noArg = await runCli([], { ...process.env, AA_CONFIG: env.env.configPath, AA_HOME: env.env.home });
    expect(noArg.code).not.toBe(0);
    expect(noArg.stderr).toContain('用法');

    const missing = await runCli(['nope'], { ...process.env, AA_CONFIG: env.env.configPath, AA_HOME: env.env.home });
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain('未找到账号');
  });

  it('Outlook 缺客户端 ID 且非交互终端：打印注册步骤并报错，不阻塞等待输入', async () => {
    const env = makeMailTestEnv((testEnv) => [
      {
        id: 'outlook-cli',
        provider: 'outlook',
        address: 'someone@outlook.com',
        secretRef: { type: 'file', path: join(testEnv.home, 'tokens', 'outlook-cli.json') },
      },
    ]);
    envs.push(env);
    const result = await runCli(['outlook-cli'], {
      ...process.env,
      AA_CONFIG: env.env.configPath,
      AA_HOME: env.env.home,
    });
    expect(result.code).not.toBe(0);
    expect(result.stdout).toContain('entra.microsoft.com');
    expect(result.stdout).toContain('允许公共客户端流');
    expect(result.stderr).toContain('--client-id');
    expect(result.stderr).not.toContain('授权完成');
  });

  it('Outlook --client-id 不是合法 GUID 时打印步骤并以中文错误退出', async () => {
    const env = makeMailTestEnv((testEnv) => [
      {
        id: 'outlook-cli',
        provider: 'outlook',
        address: 'someone@outlook.com',
        secretRef: { type: 'file', path: join(testEnv.home, 'tokens', 'outlook-cli.json') },
      },
    ]);
    envs.push(env);
    const result = await runCli(['outlook-cli', '--client-id', 'not-a-guid'], {
      ...process.env,
      AA_CONFIG: env.env.configPath,
      AA_HOME: env.env.home,
    });
    expect(result.code).not.toBe(0);
    expect(result.stdout).toContain('entra.microsoft.com');
    expect(result.stderr).toContain('--client-id');
  });
});
