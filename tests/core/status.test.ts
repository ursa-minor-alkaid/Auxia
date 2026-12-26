import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { registerStatusTools } from '../../src/tools/status.js';
import type { ToolCtx } from '../../src/tools/types.js';
import { makeCtx, makeTestEnv, writeJson } from './helpers.js';

interface MemoryMetrics {
  indexPath: string | null;
  exists: boolean;
  lines: number;
  bytes: number;
  entries: number;
  limits: { lines: number; bytes: number; entries: number };
  withinLimits: boolean;
  over: { lines: boolean; bytes: boolean; entries: boolean };
}

interface StatusSummary {
  configured: boolean;
  config: { path: string; error?: string };
  archive: { root: string; dirs: Record<string, boolean> } | null;
  createdDirs: string[];
  failedDirs: Array<{ path: string; error: string }>;
  disk: { freeBytes: number; totalBytes: number } | null;
  mailIndex: { path: string | null; exists: boolean };
  accounts: Array<{
    id: string;
    provider: string;
    credentialRef: string;
    tokenHealth: string;
    syncState: string;
    lastSyncAt: string | null;
    cursorPresent: boolean | null;
  }>;
  memory: { global: MemoryMetrics; project: MemoryMetrics };
  pendingIssues: string[];
}

async function callStatus(ctx: ToolCtx): Promise<{ text: string; summary: StatusSummary; isError?: boolean }> {
  const tool = registerStatusTools(ctx)[0];
  if (!tool) throw new Error('status 工具未注册');
  const result = await tool.handler({});
  const text = result.content[0]?.text ?? '';
  return { text, summary: JSON.parse(text) as StatusSummary, isError: result.isError };
}

describe('status 工具', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  it('返回短摘要、凭据健康状态字，且绝不回传 token 值', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const tokensDir = join(env.home, 'tokens');
    mkdirSync(tokensDir, { recursive: true });
    const okToken = join(tokensDir, 'ok.json');
    writeFileSync(okToken, JSON.stringify({ status: 'ok', accessToken: 'dummyAccessTokenValue123456' }), 'utf8');
    const failedToken = join(tokensDir, 'failed.json');
    writeFileSync(failedToken, JSON.stringify({ refresh_failed: true, refreshToken: 'dummyRefreshTokenValue123456' }), 'utf8');

    const envName = 'AA_TEST_MAIL_TOKEN';
    process.env[envName] = 'dummyEnvTokenValue123456';
    try {
      writeJson(env.configPath, {
        inboxProjectRoot: env.inbox,
        accounts: [
          { id: 'ok-acc', provider: 'gmail', secretRef: { type: 'file', path: okToken } },
          { id: 'missing-acc', provider: 'outlook', secretRef: { type: 'file', path: join(tokensDir, 'missing.json') } },
          { id: 'failed-acc', provider: 'imap', secretRef: { type: 'file', path: failedToken } },
          { id: 'env-acc', provider: 'gmail', secretRef: { type: 'env', name: envName } },
          { id: 'env-missing', provider: 'gmail', secretRef: { type: 'env', name: 'AA_TEST_ABSENT_TOKEN' } },
        ],
        wechat: { sourceDirs: [], layout: '4x' },
      });

      const ctx = makeCtx(env.env);
      const { text, summary, isError } = await callStatus(ctx);
      expect(isError).toBeUndefined();
      expect(summary.configured).toBe(true);
      expect(summary.archive?.root).toBe(join(env.inbox, 'resources', '文档汇总'));
      expect(summary.archive?.dirs).toMatchObject({
        mail: true,
        'wechat/raw': true,
        'wechat/derived': true,
        'wechat/derived/notes': true,
        memory: true,
      });
      expect(summary.disk).not.toBeNull();
      expect(summary.mailIndex.exists).toBe(false);

      const byId = new Map(summary.accounts.map((account) => [account.id, account]));
      expect(byId.get('ok-acc')?.tokenHealth).toBe('ok');
      expect(byId.get('missing-acc')?.tokenHealth).toBe('missing');
      expect(byId.get('failed-acc')?.tokenHealth).toBe('refresh_failed');
      expect(byId.get('env-acc')?.tokenHealth).toBe('ok');
      expect(byId.get('env-missing')?.tokenHealth).toBe('missing');
      expect(byId.get('ok-acc')?.credentialRef).toBe('file');
      expect(byId.get('env-acc')?.credentialRef).toBe('env');

      for (const account of summary.accounts) {
        expect(account.syncState).toBe('未同步');
        expect(account.cursorPresent).toBe(false);
        expect(account.lastSyncAt).toBeNull();
      }

      expect(summary.memory.global.exists).toBe(false);
      expect(summary.memory.project.exists).toBe(false);
      expect(summary.pendingIssues.join('\n')).toContain('未同步');
      expect(summary.pendingIssues.join('\n')).toContain('missing');
      expect(summary.pendingIssues.join('\n')).toContain('refresh_failed');

      expect(text).not.toContain('dummyAccessTokenValue123456');
      expect(text).not.toContain('dummyRefreshTokenValue123456');
      expect(text).not.toContain('dummyEnvTokenValue123456');
      expect(text).not.toContain('refreshToken');
      expect(text).not.toContain('accessToken');
    } finally {
      delete process.env[envName];
    }
  });

  it('计量全局与项目 INDEX.md 的行数 / 字节数 / 条目数并标注超限', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const ctx = makeCtx(env.env);
    await callStatus(ctx);

    const globalIndex = join(env.home, 'memory', 'INDEX.md');
    const overLimitContent = `${Array.from({ length: 201 }, (_, i) => `- [偏好] 条目 ${i + 1} — topics/t-${i + 1}.md`).join('\n')}\n`;
    writeFileSync(globalIndex, overLimitContent, 'utf8');
    const projectIndex = join(env.inbox, 'resources', '文档汇总', 'memory', 'INDEX.md');
    // 只有带 topics/ 或 sources/ 指针的标准索引行计入条目数；普通备注行不占条目配额
    writeFileSync(
      projectIndex,
      '- [偏好] 条目 A — topics/a.md\n- [联系人] 条目 B — topics/b.md\n- [办事 SOP] 条目 C — topics/c.md\n- 普通备注行（不计条目）\n',
      'utf8',
    );

    const { summary } = await callStatus(ctx);
    expect(summary.memory.global.exists).toBe(true);
    expect(summary.memory.global.lines).toBe(201);
    expect(summary.memory.global.entries).toBe(201);
    expect(summary.memory.global.bytes).toBeGreaterThan(0);
    expect(summary.memory.global.limits).toEqual({ lines: 200, bytes: 25600, entries: 100 });
    expect(summary.memory.global.over.lines).toBe(true);
    expect(summary.memory.global.over.entries).toBe(true);
    expect(summary.memory.global.withinLimits).toBe(false);

    expect(summary.memory.project.exists).toBe(true);
    expect(summary.memory.project.lines).toBe(4);
    expect(summary.memory.project.entries).toBe(3);
    expect(summary.memory.project.withinLimits).toBe(true);

    expect(summary.pendingIssues.join('\n')).toContain('超过上限');
  });

  it('IMAP 授权码：JSON authCode 为空视为 invalid，非空或纯文本视为 ok，空文件视为 invalid', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const tokensDir = join(env.home, 'tokens');
    mkdirSync(tokensDir, { recursive: true });
    const plain = join(tokensDir, 'imap-plain.auth');
    writeFileSync(plain, 'plain-auth-code-sentinel-value\n', 'utf8');
    const empty = join(tokensDir, 'imap-empty.auth');
    writeFileSync(empty, '  \n', 'utf8');
    const jsonEmpty = join(tokensDir, 'imap-json-empty.json');
    writeFileSync(jsonEmpty, JSON.stringify({ authCode: '' }), 'utf8');
    const jsonOk = join(tokensDir, 'imap-json-ok.json');
    writeFileSync(jsonOk, JSON.stringify({ authCode: 'json-auth-code-secret-sentinel' }), 'utf8');
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [
        { id: 'imap-plain', provider: 'imap', secretRef: { type: 'file', path: plain } },
        { id: 'imap-empty', provider: 'imap', secretRef: { type: 'file', path: empty } },
        { id: 'imap-json-empty', provider: 'imap', secretRef: { type: 'file', path: jsonEmpty } },
        { id: 'imap-json-ok', provider: 'imap', secretRef: { type: 'file', path: jsonOk } },
        { id: 'oauth-empty', provider: 'gmail', secretRef: { type: 'file', path: empty } },
      ],
      wechat: { sourceDirs: [], layout: '3x' },
    });
    const ctx = makeCtx(env.env);
    const { text, summary } = await callStatus(ctx);
    const byId = new Map(summary.accounts.map((account) => [account.id, account]));
    expect(byId.get('imap-plain')?.tokenHealth).toBe('ok');
    expect(byId.get('imap-empty')?.tokenHealth).toBe('invalid');
    expect(byId.get('imap-json-empty')?.tokenHealth).toBe('invalid');
    expect(byId.get('imap-json-ok')?.tokenHealth).toBe('ok');
    expect(byId.get('oauth-empty')?.tokenHealth).toBe('invalid');
    expect(text).not.toContain('plain-auth-code-sentinel-value');
    expect(text).not.toContain('json-auth-code-secret-sentinel');
  });

  it('未配置时给出中文提示而非崩溃', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    writeJson(env.configPath, { accounts: [], wechat: { sourceDirs: [], layout: '3x' } });
    const ctx = makeCtx(env.env);
    const { summary, isError } = await callStatus(ctx);
    expect(isError).toBeUndefined();
    expect(summary.configured).toBe(false);
    expect(summary.archive).toBeNull();
    expect(summary.accounts).toEqual([]);
    expect(summary.pendingIssues.join('\n')).toContain('inboxProjectRoot');
  });
});
