// IMAP 批量拉取、请求间隔与 550 退避参数：mock imapflow，统计 fetch 调用次数与退避时长。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createImapProvider, RealImapApi } from '../../src/mail/providers/imap.js';
import { clearProviderOverrides, setProviderOverride } from '../../src/mail/providers/index.js';
import { registerMailTools } from '../../src/tools/mail.js';
import { makeMailTestEnv, makeSimpleMail, type MailTestEnv } from './fixtures.js';

const imapMock = vi.hoisted(() => ({
  fetchCalls: [] as Array<{ range: string; query: Record<string, unknown>; options?: unknown }>,
  searchCalls: [] as Array<Record<string, unknown>>,
  failFrequency: false,
  messages: new Map<number, { source: Buffer; internalDate?: Date }>(),
}));

vi.mock('imapflow', () => ({
  ImapFlow: class FakeImapFlow {
    usable = true;
    mailbox = { uidValidity: 7n, uidNext: 100 };

    on(): this {
      return this;
    }

    async connect(): Promise<void> {}

    async mailboxOpen(): Promise<void> {}

    async logout(): Promise<void> {}

    close(): void {}

    async search(query: Record<string, unknown>): Promise<number[]> {
      imapMock.searchCalls.push(query);
      return [...imapMock.messages.keys()].sort((a, b) => a - b);
    }

    async *fetch(range: string, query: Record<string, unknown>, options?: unknown) {
      imapMock.fetchCalls.push({ range, query, options });
      if (imapMock.failFrequency) throw new Error('550 Connection frequency limited');
      const uids = range.includes('*')
        ? [...imapMock.messages.keys()].sort((a, b) => a - b)
        : range
            .split(',')
            .map((part) => Number(part))
            .filter((uid) => Number.isFinite(uid));
      for (const uid of uids) {
        const item = imapMock.messages.get(uid);
        if (item) yield { uid, source: item.source, internalDate: item.internalDate };
      }
    }
  },
}));

function accountConfig(env: TestEnvLike, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'imap-batch',
    provider: 'imap',
    address: '10001@qq.com',
    secretRef: { type: 'file', path: join(env.home, 'tokens', 'imap-batch.auth') },
    imap: { host: 'imap.qq.com', port: 993, secure: true, user: '10001@qq.com' },
    ...extra,
  };
}

interface TestEnvLike {
  home: string;
}

describe('IMAP 批量拉取与限速', () => {
  const envs: MailTestEnv[] = [];
  afterEach(() => {
    clearProviderOverrides();
    imapMock.fetchCalls = [];
    imapMock.searchCalls = [];
    imapMock.failFrequency = false;
    imapMock.messages.clear();
    for (const env of envs.splice(0)) env.cleanup();
  });

  it('fetchMany 按 batchSize 分块，一次 fetch 取一批原文与服务器收到时间', async () => {
    const env = makeMailTestEnv((testEnv) => [
      accountConfig(testEnv, {
        rateLimit: { minIntervalMs: 0, maxIntervalMs: 0, maxRetries: 0 },
        sync: { batchSize: 2 },
      }),
    ]);
    envs.push(env);
    const authPath = join(env.env.home, 'tokens', 'imap-batch.auth');
    mkdirSync(dirname(authPath), { recursive: true });
    writeFileSync(authPath, 'fake-auth-code\n', 'utf8');
    for (const uid of [1, 2, 3, 4, 5]) {
      imapMock.messages.set(uid, {
        source: makeSimpleMail({ messageId: `batch-${uid}@example.com`, subject: `批次 ${uid}`, text: '正文' }),
        internalDate: new Date('2026-01-05T00:00:00.000Z'),
      });
    }

    const api = new RealImapApi(env.ctx, env.ctx.config.accounts[0]!);
    const fetched = await api.fetchMany([1, 2, 3, 4, 5]);
    expect(fetched.map((item) => item.uid)).toEqual([1, 2, 3, 4, 5]);
    expect(fetched.every((item) => Buffer.isBuffer(item.raw))).toBe(true);
    expect(fetched.every((item) => item.internalDate === '2026-01-05T00:00:00.000Z')).toBe(true);

    expect(imapMock.fetchCalls).toHaveLength(3);
    expect(imapMock.fetchCalls.map((call) => call.range)).toEqual(['1,2', '3,4', '5']);
    for (const call of imapMock.fetchCalls) {
      expect(call.query).toEqual({ uid: true, source: true, internalDate: true });
      expect(call.options).toEqual({ uid: true });
    }

    // fetchRaw 内部走 fetchMany
    imapMock.fetchCalls = [];
    const raw = await api.fetchRaw(3);
    expect(raw.length).toBeGreaterThan(0);
    expect(imapMock.fetchCalls.map((call) => call.range)).toEqual(['3']);
    await api.close();
  });

  it('550 限频退避使用 backoffBaseMs / backoffMaxMs，而不是请求间隔', async () => {
    const env = makeMailTestEnv((testEnv) => [
      accountConfig(testEnv, {
        rateLimit: {
          minIntervalMs: 7,
          maxIntervalMs: 7,
          backoffBaseMs: 500,
          backoffMaxMs: 700,
          maxRetries: 2,
        },
      }),
    ]);
    envs.push(env);
    const authPath = join(env.env.home, 'tokens', 'imap-batch.auth');
    mkdirSync(dirname(authPath), { recursive: true });
    writeFileSync(authPath, 'fake-auth-code\n', 'utf8');
    imapMock.failFrequency = true;

    const api = new RealImapApi(env.ctx, env.ctx.config.accounts[0]!);
    const sleeps: number[] = [];
    (api as unknown as { sleep: (ms: number) => Promise<void> }).sleep = async (ms: number) => {
      sleeps.push(ms);
    };

    await expect(api.fetchMany([1])).rejects.toThrow(/频率限制/);
    expect(imapMock.fetchCalls).toHaveLength(3); // 首次 + 2 次重试
    // 退避取自 backoffBaseMs / backoffMaxMs（500、700）；7 是每次请求前的节流间隔，不充当退避
    expect(sleeps.filter((ms) => ms !== 7)).toEqual([500, 700]);
    await api.close();
  });

  it('批量同步时 IMAP fetch 请求数明显少于邮件数', async () => {
    const env = makeMailTestEnv((testEnv) => [
      accountConfig(testEnv, {
        rateLimit: { minIntervalMs: 0, maxIntervalMs: 0, backoffBaseMs: 0, backoffMaxMs: 0, maxRetries: 0 },
        sync: { batchSize: 3 },
      }),
    ]);
    envs.push(env);
    const authPath = join(env.env.home, 'tokens', 'imap-batch.auth');
    mkdirSync(dirname(authPath), { recursive: true });
    writeFileSync(authPath, 'fake-auth-code\n', 'utf8');
    for (let uid = 1; uid <= 7; uid += 1) {
      imapMock.messages.set(uid, {
        source: makeSimpleMail({ messageId: `sync-batch-${uid}@example.com`, subject: `同步 ${uid}`, text: '正文' }),
      });
    }
    setProviderOverride('imap-batch', createImapProvider(new RealImapApi(env.ctx, env.ctx.config.accounts[0]!)));

    const tool = registerMailTools(env.ctx).find((item) => item.name === 'mail_sync')!;
    const res = await tool.handler({});
    const json = JSON.parse(res.content[0]?.text ?? '{}') as { added: number; failed: number };
    expect(json.added).toBe(7);
    expect(json.failed).toBe(0);
    const fetchManyCalls = imapMock.fetchCalls.filter((call) => call.query.source === true);
    expect(fetchManyCalls).toHaveLength(3); // ceil(7 / 3)，远少于 7 封邮件
    expect(fetchManyCalls.map((call) => call.range)).toEqual(['1,2,3', '4,5,6', '7']);
  });
});
