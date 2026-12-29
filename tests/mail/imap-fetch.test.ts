// IMAP 批量拉取、请求间隔与 550 退避参数：mock imapflow，统计 fetch 调用次数与退避时长。
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createImapProvider, ImapFetchInterruptedError, RealImapApi } from '../../src/mail/providers/imap.js';
import { clearProviderOverrides, setProviderOverride } from '../../src/mail/providers/index.js';
import { registerMailTools } from '../../src/tools/mail.js';
import { makeMailTestEnv, makeSimpleMail, type MailTestEnv } from './fixtures.js';

const imapMock = vi.hoisted(() => ({
  fetchCalls: [] as Array<{ range: string; query: Record<string, unknown>; options?: unknown }>,
  searchCalls: [] as Array<Record<string, unknown>>,
  fetchOneCalls: [] as Array<{ range: string; query: Record<string, unknown>; options?: unknown }>,
  closeCalls: 0,
  failFrequency: false,
  hangAfterUid: undefined as number | undefined,
  messages: new Map<
    number,
    { source: Buffer; internalDate?: Date; envelope?: unknown; bodyStructure?: unknown; size?: number }
  >(),
}));

vi.mock('imapflow', () => ({
  ImapFlow: class FakeImapFlow {
    usable = true;
    mailbox = { uidValidity: 7n, uidNext: 100 };
    private pendingReject: ((err: Error) => void) | null = null;

    on(): this {
      return this;
    }

    async connect(): Promise<void> {}

    async mailboxOpen(): Promise<void> {}

    async logout(): Promise<void> {}

    close(): void {
      imapMock.closeCalls += 1;
      const reject = this.pendingReject;
      this.pendingReject = null;
      reject?.(new Error('connection closed'));
    }

    async search(query: Record<string, unknown>): Promise<number[]> {
      imapMock.searchCalls.push(query);
      return [...imapMock.messages.keys()].sort((a, b) => a - b);
    }

    async fetchOne(range: string, query: Record<string, unknown>, options?: unknown) {
      imapMock.fetchOneCalls.push({ range, query, options });
      const uid = Number(range);
      const item = imapMock.messages.get(uid);
      if (!item) return false;
      let source = item.source;
      const sourceQuery = query.source;
      if (sourceQuery && typeof sourceQuery === 'object') {
        const { start, maxLength } = sourceQuery as { start?: number; maxLength?: number };
        const from = start ?? 0;
        source = item.source.subarray(from, maxLength !== undefined ? from + maxLength : undefined);
      }
      return { uid, source, size: item.source.length, internalDate: item.internalDate };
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
        if (imapMock.hangAfterUid !== undefined && uid > imapMock.hangAfterUid) {
          await new Promise<void>((_, reject) => {
            this.pendingReject = reject;
          });
          return;
        }
        const item = imapMock.messages.get(uid);
        if (item) {
          yield {
            uid,
            source: item.source,
            internalDate: item.internalDate,
            envelope: item.envelope,
            bodyStructure: item.bodyStructure,
            size: item.size ?? item.source.length,
          };
        }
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
    imapMock.fetchOneCalls = [];
    imapMock.closeCalls = 0;
    imapMock.failFrequency = false;
    imapMock.hangAfterUid = undefined;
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
    const res = await tool.handler({ mode: 'archive' });
    const json = JSON.parse(res.content[0]?.text ?? '{}') as { added: number; failed: number };
    expect(json.added).toBe(7);
    expect(json.failed).toBe(0);
    const fetchManyCalls = imapMock.fetchCalls.filter((call) => call.query.source === true);
    expect(fetchManyCalls).toHaveLength(3); // ceil(7 / 3)，远少于 7 封邮件
    expect(fetchManyCalls.map((call) => call.range)).toEqual(['1,2,3', '4,5,6', '7']);
  });

  it('fetchRange 用 BODY[] 分段参数取回片段、总大小与服务器收到时间', async () => {
    const env = makeMailTestEnv((testEnv) => [
      accountConfig(testEnv, { rateLimit: { minIntervalMs: 0, maxIntervalMs: 0, maxRetries: 0 } }),
    ]);
    envs.push(env);
    const authPath = join(env.env.home, 'tokens', 'imap-batch.auth');
    mkdirSync(dirname(authPath), { recursive: true });
    writeFileSync(authPath, 'fake-auth-code\n', 'utf8');
    const raw = makeSimpleMail({ messageId: 'range-1@example.com', subject: '分段', text: '0123456789' });
    imapMock.messages.set(9, { source: raw, internalDate: new Date('2026-01-06T00:00:00.000Z') });

    const api = new RealImapApi(env.ctx, env.ctx.config.accounts[0]!);
    const chunk = await api.fetchRange(9, 10, 8);
    expect(chunk.uid).toBe(9);
    expect(chunk.data).toEqual(raw.subarray(10, 18));
    expect(chunk.totalSize).toBe(raw.length);
    expect(chunk.internalDate).toBe('2026-01-06T00:00:00.000Z');
    expect(imapMock.fetchOneCalls).toEqual([
      {
        range: '9',
        query: { uid: true, internalDate: true, size: true, source: { start: 10, maxLength: 8 } },
        options: { uid: true },
      },
    ]);

    const missing = await api.fetchRange(404, 0, 8);
    expect(missing).toEqual({ uid: 404, missing: true });
    await api.close();
  });

  it('fetchMany 超时会中断连接并保留已取回的邮件；取消信号同样中止', async () => {
    const env = makeMailTestEnv((testEnv) => [
      accountConfig(testEnv, {
        rateLimit: { minIntervalMs: 0, maxIntervalMs: 0, maxRetries: 0 },
        sync: { batchSize: 5 },
      }),
    ]);
    envs.push(env);
    const authPath = join(env.env.home, 'tokens', 'imap-batch.auth');
    mkdirSync(dirname(authPath), { recursive: true });
    writeFileSync(authPath, 'fake-auth-code\n', 'utf8');
    imapMock.messages.set(1, {
      source: makeSimpleMail({ messageId: 'timeout-1@example.com', subject: '一', text: '一' }),
    });
    imapMock.messages.set(2, {
      source: makeSimpleMail({ messageId: 'timeout-2@example.com', subject: '二', text: '二' }),
    });
    imapMock.hangAfterUid = 1;

    const api = new RealImapApi(env.ctx, env.ctx.config.accounts[0]!);
    const err = await api.fetchMany([1, 2], { timeoutMs: 30 }).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ImapFetchInterruptedError);
    const interrupted = err as ImapFetchInterruptedError;
    expect(interrupted.reason).toBe('timeout');
    expect(interrupted.fetched.map((item) => item.uid)).toEqual([1]);
    expect(interrupted.fetched[0]!.raw.equals(imapMock.messages.get(1)!.source)).toBe(true);
    expect(imapMock.closeCalls).toBe(1);

    const controller = new AbortController();
    controller.abort();
    const aborted = await api.fetchMany([2], { signal: controller.signal }).catch((error: unknown) => error);
    expect(aborted).toBeInstanceOf(ImapFetchInterruptedError);
    expect((aborted as ImapFetchInterruptedError).reason).toBe('aborted');
    expect((aborted as ImapFetchInterruptedError).fetched).toEqual([]);
  });

  it('IMAP 元数据检索（mail_sync 默认 search）：请求 envelope/bodyStructure 不取 source，客户端按 from/subject 过滤', async () => {
    const env = makeMailTestEnv((testEnv) => [
      accountConfig(testEnv, { rateLimit: { minIntervalMs: 0, maxIntervalMs: 0, maxRetries: 0 } }),
    ]);
    envs.push(env);
    const authPath = join(env.env.home, 'tokens', 'imap-batch.auth');
    mkdirSync(dirname(authPath), { recursive: true });
    writeFileSync(authPath, 'fake-auth-code\n', 'utf8');
    imapMock.messages.set(1, {
      source: makeSimpleMail({ messageId: 'meta-1@example.com', subject: '季度报告', text: '正文' }),
      internalDate: new Date('2026-01-05T00:00:00.000Z'),
      envelope: {
        subject: '季度报告',
        from: [{ name: '财务部', address: 'fin@example.com' }],
        to: [{ name: '我', address: 'me@example.com' }],
      },
      bodyStructure: { disposition: 'inline', childNodes: [] },
    });
    imapMock.messages.set(2, {
      source: makeSimpleMail({ messageId: 'meta-2@example.com', subject: '会议通知', text: '正文' }),
      internalDate: new Date('2026-01-06T00:00:00.000Z'),
      envelope: {
        subject: '会议通知',
        from: [{ name: '张先生', address: 'zhang@example.com' }],
        to: [{ name: '我', address: 'me@example.com' }],
      },
      bodyStructure: { disposition: 'mixed', childNodes: [{ disposition: 'attachment' }] },
    });
    setProviderOverride(
      'imap-batch',
      createImapProvider(new RealImapApi(env.ctx, env.ctx.config.accounts[0]!)),
    );

    const tool = registerMailTools(env.ctx).find((item) => item.name === 'mail_sync')!;
    const res = await tool.handler({ subject: '报告', from: '财务', limit: 10 });
    expect(res.isError).toBeUndefined();
    const json = JSON.parse(res.content[0]?.text ?? '{}') as {
      mode: string;
      returned: number;
      entries: Array<Record<string, unknown>>;
    };
    expect(json.mode).toBe('search');
    expect(json.returned).toBe(1);
    expect(json.entries[0]).toMatchObject({
      account: 'imap-batch',
      provider: 'imap',
      remoteId: '7:1',
      date: '2026-01-05T00:00:00.000Z',
      from: '财务部 <fin@example.com>',
      to: '我 <me@example.com>',
      subject: '季度报告',
      hasAttachments: false,
      archived: false,
    });
    // 元数据请求不传 source（不下载原文），且查询条件走 SEARCH
    const metadataCall = imapMock.fetchCalls.find((call) => call.query.envelope === true)!;
    expect(metadataCall.query).toEqual({
      uid: true,
      envelope: true,
      bodyStructure: true,
      internalDate: true,
      size: true,
    });
    expect(metadataCall.query).not.toHaveProperty('source');
    expect(imapMock.searchCalls.at(-1)).toMatchObject({ subject: '报告', from: '财务' });
    // search 模式零副作用：不创建归档目录 / index.db
    expect(existsSync(env.dbPath)).toBe(false);
    expect(existsSync(env.mailRoot)).toBe(false);
  });
});
