// 分批续传、取消、进度与预算：maxMessages / 20 秒预算、进度落盘、restart、多账号未处理标记、status 展示。
import { extname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MailIndex } from '../../src/mail/index-db.js';
import { ProviderHttpError } from '../../src/mail/errors.js';
import {
  createGmailProvider,
  type GmailApi,
  type GmailHistoryPageOptions,
  type GmailHistoryResult,
  type GmailListOptions,
  type GmailMessageListPage,
  type GmailRawMessage,
} from '../../src/mail/providers/gmail.js';
import { createImapProvider, type ImapApi, type ImapFetchedMessage } from '../../src/mail/providers/imap.js';
import { createOutlookProvider, type OutlookApi, type OutlookDeltaPage } from '../../src/mail/providers/outlook.js';
import { clearProviderOverrides, setProviderOverride } from '../../src/mail/providers/index.js';
import { PARTIAL_SYNC_HINT, SYNC_TIME_BUDGET_MS } from '../../src/mail/sync.js';
import { registerMailTools } from '../../src/tools/mail.js';
import { registerStatusTools } from '../../src/tools/status.js';
import type { ToolCtx, ToolReq } from '../../src/tools/types.js';
import { listFiles, makeMailTestEnv, makeSimpleMail, withArchiveMode, type MailTestEnv } from './fixtures.js';

async function callTool(
  ctx: ToolCtx,
  name: string,
  args: Record<string, unknown>,
  req?: ToolReq,
): Promise<{ text: string; json: Record<string, any>; isError?: boolean }> {
  const tool = registerMailTools(ctx).find((item) => item.name === name);
  if (!tool) throw new Error(`工具未注册：${name}`);
  const result = await tool.handler(name === 'mail_sync' ? withArchiveMode(args) : args, req);
  const text = result.content[0]?.text ?? '';
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text) as Record<string, any>;
  } catch {
    json = {};
  }
  return { text, json, isError: result.isError };
}

async function readStatus(ctx: ToolCtx): Promise<{ accounts: Array<Record<string, any>>; pendingIssues: string[] }> {
  const tool = registerStatusTools(ctx)[0]!;
  const result = await tool.handler({});
  return JSON.parse(result.content[0]?.text ?? '{}') as {
    accounts: Array<Record<string, any>>;
    pendingIssues: string[];
  };
}

function gmailAccount(env: { home: string }, id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    provider: 'gmail',
    address: 'me@example.com',
    secretRef: { type: 'file', path: join(env.home, 'tokens', `${id}.json`) },
    oauth: { clientId: 'dummy-client-id' },
    ...extra,
  };
}

function imapAccount(env: { home: string }, id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    provider: 'imap',
    address: '10001@qq.com',
    secretRef: { type: 'file', path: join(env.home, 'tokens', `${id}.auth`) },
    imap: { host: 'imap.qq.com', port: 993, secure: true, user: '10001@qq.com' },
    rateLimit: { minIntervalMs: 0, maxIntervalMs: 0, backoffBaseMs: 0, backoffMaxMs: 0, maxRetries: 0 },
    ...extra,
  };
}

class PagedGmailApi implements GmailApi {
  messages = new Map<string, Buffer>();
  pages: Array<{ token?: string; ids: string[]; next?: string }> = [];
  historyIds: string[] = [];
  getRawCalls: string[] = [];
  listPageCalls: GmailListOptions[] = [];
  historyPageCalls: GmailHistoryPageOptions[] = [];
  onGetRaw?: (id: string) => void;

  getProfile(): Promise<{ historyId: string }> {
    return Promise.resolve({ historyId: '100' });
  }

  listHistory(startHistoryId: string): Promise<GmailHistoryResult> {
    this.historyPageCalls.push({ startHistoryId });
    return Promise.resolve({ messageIds: [...this.historyIds], lastHistoryId: '101' });
  }

  listMessageIds(): Promise<string[]> {
    return Promise.resolve([...this.messages.keys()]);
  }

  listMessageIdsPage(options: GmailListOptions): Promise<GmailMessageListPage> {
    this.listPageCalls.push(options);
    if (this.pages.length === 0) return Promise.resolve({ ids: [] });
    const page = this.pages.find((item) => (options.pageToken ?? undefined) === item.token);
    if (!page) return Promise.resolve({ ids: [] });
    return Promise.resolve({ ids: [...page.ids], ...(page.next ? { nextPageToken: page.next } : {}) });
  }

  getRaw(id: string): Promise<GmailRawMessage> {
    this.getRawCalls.push(id);
    this.onGetRaw?.(id);
    const raw = this.messages.get(id);
    if (!raw) return Promise.reject(new ProviderHttpError(404, 'not found', 'NOT_FOUND'));
    return Promise.resolve({ raw });
  }
}

function makeGmailEnv(ids: string[], accountId = 'gmail-batch'): { env: MailTestEnv; api: PagedGmailApi } {
  const env = makeMailTestEnv((testEnv) => [gmailAccount(testEnv, accountId)]);
  const api = new PagedGmailApi();
  for (const id of ids) {
    api.messages.set(id, makeSimpleMail({ messageId: `${id}@example.com`, subject: `邮件 ${id}`, text: id }));
  }
  api.pages = [{ ids: [...ids] }];
  setProviderOverride(accountId, createGmailProvider(api));
  return { env, api };
}

function mailIndex(env: MailTestEnv): MailIndex {
  return MailIndex.open(env.dbPath);
}

class BatchOutlookApi implements OutlookApi {
  messages = new Map<string, Buffer>();
  getRawCalls: string[] = [];
  pages = new Map<string, OutlookDeltaPage>();
  initPage: OutlookDeltaPage = { messageIds: [], deltaLink: 'delta-init' };

  getDelta(request: { deltaLink?: string; nextLink?: string }): Promise<OutlookDeltaPage> {
    if (request.nextLink) {
      return Promise.resolve(this.pages.get(request.nextLink) ?? { messageIds: [], deltaLink: 'delta-empty' });
    }
    if (request.deltaLink) {
      return Promise.resolve({ messageIds: [], deltaLink: request.deltaLink });
    }
    return Promise.resolve(this.initPage);
  }

  getRaw(id: string): Promise<Buffer> {
    this.getRawCalls.push(id);
    return Promise.resolve(this.messages.get(id)!);
  }
}

class BatchImapApi implements ImapApi {
  messages = new Map<number, Buffer>();
  uidvalidity = 7;
  uidnext = 6;
  fetchCalls: number[][] = [];

  state(): Promise<{ uidvalidity: number; uidnext: number }> {
    return Promise.resolve({ uidvalidity: this.uidvalidity, uidnext: this.uidnext });
  }

  listUidsSince(afterUid: number | null): Promise<number[]> {
    return Promise.resolve(
      [...this.messages.keys()].filter((uid) => afterUid === null || uid >= afterUid).sort((a, b) => a - b),
    );
  }

  searchUids(): Promise<number[]> {
    return Promise.resolve([...this.messages.keys()].sort((a, b) => a - b));
  }

  fetchMany(uids: number[]): Promise<ImapFetchedMessage[]> {
    this.fetchCalls.push([...uids]);
    return Promise.resolve(
      uids
        .filter((uid) => this.messages.has(uid))
        .map((uid) => ({ uid, raw: this.messages.get(uid)! })),
    );
  }

  fetchRaw(uid: number): Promise<Buffer> {
    return Promise.resolve(this.messages.get(uid)!);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

describe('mail_sync 分批续传、取消与进度', () => {
  const envs: MailTestEnv[] = [];
  afterEach(() => {
    clearProviderOverrides();
    vi.restoreAllMocks();
    for (const env of envs.splice(0)) env.cleanup();
  });

  it('预算用尽返回未完成且不写游标；续传不重复已处理 ID；完成后清进度；status 显示未完成', async () => {
    const { env, api } = makeGmailEnv(['m1', 'm2', 'm3', 'm4', 'm5'], 'gmail-resume');
    envs.push(env);

    const first = await callTool(env.ctx, 'mail_sync', { maxMessages: 2 });
    expect(first.isError).toBeUndefined();
    expect(first.json.hasMore).toBe(true);
    expect(first.json.hint).toContain(PARTIAL_SYNC_HINT);
    expect(first.json.accounts[0]).toMatchObject({
      mode: 'full',
      completed: false,
      processed: 2,
      remaining: 3,
      incomplete_reason: 'budget',
    });
    expect(first.json.added).toBe(2);
    expect(api.getRawCalls).toEqual(['m1', 'm2']);

    const index = mailIndex(env);
    try {
      const cursor = index.getCursor('gmail-resume');
      expect(cursor?.cursor).toBeNull();
      expect(cursor?.lastResult).toBe('partial');
      const progress = index.getProgress('gmail-resume');
      expect(progress).toMatchObject({ mode: 'full', processed: 2, startCursor: null });
      expect(progress?.state.pendingIds).toEqual(['m3', 'm4', 'm5']);
    } finally {
      index.close();
    }

    const statusPartial = await readStatus(env.ctx);
    expect(statusPartial.accounts[0]?.incompleteSync).toMatchObject({ mode: 'full', processed: 2 });
    expect(typeof statusPartial.accounts[0]?.incompleteSync?.startedAt).toBe('string');
    expect(statusPartial.pendingIssues.join('\n')).toContain('有未完成的同步');

    const second = await callTool(env.ctx, 'mail_sync', { maxMessages: 2 });
    expect(second.json.hasMore).toBe(true);
    expect(second.json.accounts[0]).toMatchObject({ completed: false, processed: 2, remaining: 1 });
    expect(second.json.added).toBe(2);
    expect(api.getRawCalls).toEqual(['m1', 'm2', 'm3', 'm4']);
    const index2 = mailIndex(env);
    try {
      expect(index2.getProgress('gmail-resume')?.processed).toBe(4);
      expect(index2.getProgress('gmail-resume')?.state.pendingIds).toEqual(['m5']);
      expect(index2.getCursor('gmail-resume')?.cursor).toBeNull();
    } finally {
      index2.close();
    }

    const third = await callTool(env.ctx, 'mail_sync', { maxMessages: 2 });
    expect(third.json.hasMore).toBe(false);
    expect(third.json.hint).toBeUndefined();
    expect(third.json.accounts[0]).toMatchObject({ completed: true, processed: 1, remaining: 0 });
    expect(third.json.added).toBe(1);
    expect(new Set(api.getRawCalls)).toEqual(new Set(['m1', 'm2', 'm3', 'm4', 'm5']));
    expect(api.getRawCalls).toHaveLength(5);
    expect(listFiles(env.mailRoot).filter((file) => extname(file) === '.md')).toHaveLength(5);

    const index3 = mailIndex(env);
    try {
      expect(index3.getProgress('gmail-resume')).toBeNull();
      expect(index3.getCursor('gmail-resume')?.cursor).toEqual({ historyId: '100' });
      expect(index3.getCursor('gmail-resume')?.lastResult).toBe('ok');
    } finally {
      index3.close();
    }
    const statusDone = await readStatus(env.ctx);
    expect(statusDone.accounts[0]?.incompleteSync).toBeNull();
  });

  it('分页列举：页令牌与剩余 ID 落盘，跨调用继续下一页与剩余 ID', async () => {
    const { env, api } = makeGmailEnv(['p1', 'p2', 'p3', 'p4', 'p5'], 'gmail-paged');
    envs.push(env);
    api.pages = [
      { ids: ['p1', 'p2', 'p3'], next: 'page-2' },
      { token: 'page-2', ids: ['p4', 'p5'] },
    ];

    const first = await callTool(env.ctx, 'mail_sync', { maxMessages: 4 });
    expect(first.json.accounts[0]).toMatchObject({ completed: false, processed: 4, remaining: 1 });
    expect(api.getRawCalls).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(api.listPageCalls.map((call) => call.pageToken)).toEqual([undefined, 'page-2']);
    const index = mailIndex(env);
    try {
      const progress = index.getProgress('gmail-paged');
      expect(progress?.state.pendingIds).toEqual(['p5']);
      expect(progress?.state.listingDone).toBe(true);
    } finally {
      index.close();
    }

    const second = await callTool(env.ctx, 'mail_sync', { maxMessages: 2 });
    expect(second.json.accounts[0]).toMatchObject({ completed: true, processed: 1, remaining: 0 });
    expect(api.getRawCalls).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
    expect(second.json.hasMore).toBe(false);
  });

  it('AbortSignal 取消时保留进度并正常返回；再次调用继续且不重复', async () => {
    const { env, api } = makeGmailEnv(['c1', 'c2', 'c3'], 'gmail-cancel');
    envs.push(env);
    const controller = new AbortController();
    api.onGetRaw = () => controller.abort();

    const cancelled = await callTool(env.ctx, 'mail_sync', { maxMessages: 10 }, { signal: controller.signal });
    expect(cancelled.isError).toBeUndefined();
    expect(cancelled.json.accounts[0]).toMatchObject({
      completed: false,
      processed: 1,
      remaining: 2,
      incomplete_reason: 'cancelled',
    });
    expect(cancelled.json.hasMore).toBe(true);
    expect(api.getRawCalls).toEqual(['c1']);

    const index = mailIndex(env);
    try {
      expect(index.getCursor('gmail-cancel')?.cursor).toBeNull();
      expect(index.getCursor('gmail-cancel')?.lastResult).toBe('partial');
      expect(index.getProgress('gmail-cancel')).toMatchObject({ processed: 1 });
      expect(index.getProgress('gmail-cancel')?.state.pendingIds).toEqual(['c2', 'c3']);
    } finally {
      index.close();
    }

    api.onGetRaw = undefined;
    const resumed = await callTool(env.ctx, 'mail_sync', { maxMessages: 10 });
    expect(resumed.json.accounts[0]).toMatchObject({ completed: true, processed: 2, remaining: 0 });
    expect(resumed.json.failed).toBe(0);
    expect(api.getRawCalls).toEqual(['c1', 'c2', 'c3']);
    expect(resumed.json.hasMore).toBe(false);
    const index2 = mailIndex(env);
    try {
      expect(index2.getProgress('gmail-cancel')).toBeNull();
      expect(index2.getCursor('gmail-cancel')?.cursor).toEqual({ historyId: '100' });
      expect(index2.getCursor('gmail-cancel')?.lastResult).toBe('ok');
    } finally {
      index2.close();
    }
  });

  it('restart 丢弃未完成进度重新开始；起始游标不一致时也丢弃进度并重新从头列举', async () => {
    const { env, api } = makeGmailEnv(['r1', 'r2', 'r3', 'r4', 'r5'], 'gmail-restart');
    envs.push(env);
    const first = await callTool(env.ctx, 'mail_sync', { maxMessages: 2 });
    expect(first.json.accounts[0]).toMatchObject({ completed: false, processed: 2 });
    expect(api.getRawCalls).toEqual(['r1', 'r2']);

    const restarted = await callTool(env.ctx, 'mail_sync', { restart: true, maxMessages: 2 });
    expect(restarted.json.accounts[0]).toMatchObject({ completed: false, processed: 2, remaining: 3 });
    // 丢弃旧进度后从 r1 重新开始：r1/r2 已归档在下载前跳过，而非从旧进度处下载 r3/r4
    expect(restarted.json.added).toBe(0);
    expect(restarted.json.preSkipped).toBe(2);
    expect(api.getRawCalls).toEqual(['r1', 'r2']);
    const index = mailIndex(env);
    try {
      const progress = index.getProgress('gmail-restart');
      expect(progress?.state.pendingIds).toEqual(['r3', 'r4', 'r5']);
      expect(progress?.processed).toBe(2);
      // 模拟库内游标被别处改动：起始游标不一致 → 丢弃旧进度重新列举增量
      index.setCursor('gmail-restart', 'gmail', { historyId: '555' }, new Date().toISOString(), 'ok');
    } finally {
      index.close();
    }
    api.historyIds = ['inc-1'];
    api.messages.set('inc-1', makeSimpleMail({ messageId: 'inc-1@example.com', subject: '增量一', text: '一' }));
    api.getRawCalls = [];
    const afterMismatch = await callTool(env.ctx, 'mail_sync', { maxMessages: 10 });
    expect(afterMismatch.json.accounts[0]).toMatchObject({ mode: 'incremental', completed: true });
    expect(api.getRawCalls).toEqual(['inc-1']);
    const index2 = mailIndex(env);
    try {
      expect(index2.getProgress('gmail-restart')).toBeNull();
      expect(index2.getCursor('gmail-restart')?.cursor).toEqual({ historyId: '555' });
    } finally {
      index2.close();
    }
  });

  it('整次调用 20 秒预算用尽：当前账号标未完成，后续账号标未处理，且不触碰其进度', async () => {
    const env = makeMailTestEnv((testEnv) => [
      gmailAccount(testEnv, 'gmail-first'),
      gmailAccount(testEnv, 'gmail-second'),
    ]);
    envs.push(env);
    const apiFirst = new PagedGmailApi();
    apiFirst.messages.set('a1', makeSimpleMail({ messageId: 'a1@example.com', subject: 'A1', text: '1' }));
    apiFirst.messages.set('a2', makeSimpleMail({ messageId: 'a2@example.com', subject: 'A2', text: '2' }));
    apiFirst.pages = [{ ids: ['a1', 'a2'] }];
    const apiSecond = new PagedGmailApi();
    apiSecond.messages.set('b1', makeSimpleMail({ messageId: 'b1@example.com', subject: 'B1', text: '1' }));
    apiSecond.pages = [{ ids: ['b1'] }];
    setProviderOverride('gmail-first', createGmailProvider(apiFirst));
    setProviderOverride('gmail-second', createGmailProvider(apiSecond));

    let fakeNow = 1_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    apiFirst.onGetRaw = () => {
      fakeNow += SYNC_TIME_BUDGET_MS + 1;
    };
    const result = await callTool(env.ctx, 'mail_sync', { maxMessages: 200 });
    expect(result.isError).toBeUndefined();
    expect(result.json.hasMore).toBe(true);
    expect(result.json.accounts[0]).toMatchObject({
      mode: 'full',
      completed: false,
      processed: 1,
      remaining: 1,
      incomplete_reason: 'budget',
    });
    expect(result.json.accounts[1]).toMatchObject({
      account: 'gmail-second',
      mode: 'not_processed',
      completed: false,
      processed: 0,
      incomplete_reason: 'not_processed',
    });
    expect(apiSecond.getRawCalls).toEqual([]);
    const index = mailIndex(env);
    try {
      expect(index.getProgress('gmail-first')?.state.pendingIds).toEqual(['a2']);
      expect(index.getProgress('gmail-second')).toBeNull();
      expect(index.getCursor('gmail-first')?.cursor).toBeNull();
    } finally {
      index.close();
    }
  });

  it('maxMessages / restart 非法入参给中文错误', async () => {
    const { env } = makeGmailEnv(['x1'], 'gmail-invalid');
    envs.push(env);
    const badMax = await callTool(env.ctx, 'mail_sync', { maxMessages: 0 });
    expect(badMax.isError).toBe(true);
    expect(badMax.text).toContain('maxMessages');
    const tooMany = await callTool(env.ctx, 'mail_sync', { maxMessages: 5001 });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.text).toContain('maxMessages');
    const badRestart = await callTool(env.ctx, 'mail_sync', { restart: 'yes' });
    expect(badRestart.isError).toBe(true);
    expect(badRestart.text).toContain('restart');
  });

  it('Outlook 分批续传：落盘 nextLink、剩余 ID 与收到时间，续传完成写 deltaLink', async () => {
    const env = makeMailTestEnv((testEnv) => [
      {
        id: 'outlook-batch',
        provider: 'outlook',
        address: 'me@outlook.com',
        secretRef: { type: 'file', path: join(testEnv.home, 'tokens', 'outlook-batch.json') },
        oauth: { clientId: 'dummy-client-id' },
      },
    ]);
    envs.push(env);
    const api = new BatchOutlookApi();
    for (const id of ['o1', 'o2', 'o3']) {
      api.messages.set(id, makeSimpleMail({ messageId: `outlook-${id}@example.com`, subject: id, text: id }));
    }
    api.initPage = {
      messageIds: ['o1'],
      receivedDateTime: { o1: '2026-01-05T00:00:00Z' },
      nextLink: 'next-2',
    };
    api.pages.set('next-2', {
      messageIds: ['o2', 'o3'],
      receivedDateTime: { o2: '2026-01-06T00:00:00Z', o3: '2026-01-07T00:00:00Z' },
      deltaLink: 'delta-end',
    });
    setProviderOverride('outlook-batch', createOutlookProvider(api));

    const first = await callTool(env.ctx, 'mail_sync', { maxMessages: 1, lookbackDays: 0 });
    expect(first.json.accounts[0]).toMatchObject({ completed: false, processed: 1, remaining: null });
    expect(api.getRawCalls).toEqual(['o1']);
    const index = mailIndex(env);
    try {
      const progress = index.getProgress('outlook-batch');
      expect(progress?.state.nextLink).toBe('next-2');
      expect(progress?.state.listingDone).toBe(false);
      expect(progress?.state.pending).toEqual([]);
    } finally {
      index.close();
    }

    const second = await callTool(env.ctx, 'mail_sync', { maxMessages: 1, lookbackDays: 0 });
    expect(second.json.accounts[0]).toMatchObject({ completed: false, processed: 1, remaining: 1 });
    expect(api.getRawCalls).toEqual(['o1', 'o2']);
    const index2 = mailIndex(env);
    try {
      const progress = index2.getProgress('outlook-batch');
      expect(progress?.state.listingDone).toBe(true);
      expect(progress?.state.nextLink).toBeUndefined();
      expect(progress?.state.newDelta).toBe('delta-end');
      expect(progress?.state.pending).toEqual([{ id: 'o3', receivedDateTime: '2026-01-07T00:00:00Z' }]);
    } finally {
      index2.close();
    }

    const third = await callTool(env.ctx, 'mail_sync', { maxMessages: 5, lookbackDays: 0 });
    expect(third.json.accounts[0]).toMatchObject({ completed: true, processed: 1, remaining: 0 });
    expect(api.getRawCalls).toEqual(['o1', 'o2', 'o3']);
    const index3 = mailIndex(env);
    try {
      expect(index3.getProgress('outlook-batch')).toBeNull();
      expect(index3.getCursor('outlook-batch')?.cursor).toEqual({ deltaLink: 'delta-end' });
      expect(index3.getCursor('outlook-batch')?.lastResult).toBe('ok');
    } finally {
      index3.close();
    }
  });

  it('IMAP 分批续传：预算中断后保留剩余 UID，续传不重复，完成后清进度', async () => {
    const env = makeMailTestEnv((testEnv) => [
      imapAccount(testEnv, 'imap-batch', { sync: { batchSize: 2 } }),
    ]);
    envs.push(env);
    const api = new BatchImapApi();
    for (let uid = 1; uid <= 5; uid += 1) {
      api.messages.set(uid, makeSimpleMail({ messageId: `imap-batch-${uid}@example.com`, subject: `IMAP ${uid}`, text: `${uid}` }));
    }
    setProviderOverride('imap-batch', createImapProvider(api));

    const first = await callTool(env.ctx, 'mail_sync', { maxMessages: 2 });
    expect(first.json.accounts[0]).toMatchObject({ completed: false, processed: 2, remaining: 3 });
    expect(api.fetchCalls).toEqual([[1, 2]]);
    const index = mailIndex(env);
    try {
      expect(index.getCursor('imap-batch')?.cursor).toBeNull();
      expect(index.getCursor('imap-batch')?.lastResult).toBe('partial');
      expect(index.getProgress('imap-batch')?.state.pendingUids).toEqual([3, 4, 5]);
    } finally {
      index.close();
    }

    const second = await callTool(env.ctx, 'mail_sync', { maxMessages: 2 });
    expect(second.json.accounts[0]).toMatchObject({ completed: false, processed: 2, remaining: 1 });
    expect(api.fetchCalls).toEqual([[1, 2], [3, 4]]);

    const third = await callTool(env.ctx, 'mail_sync', { maxMessages: 2 });
    expect(third.json.accounts[0]).toMatchObject({ completed: true, processed: 1, remaining: 0 });
    expect(api.fetchCalls).toEqual([[1, 2], [3, 4], [5]]);
    expect(third.json.hasMore).toBe(false);
    const index2 = mailIndex(env);
    try {
      expect(index2.getProgress('imap-batch')).toBeNull();
      expect(index2.getCursor('imap-batch')?.cursor).toEqual({ uidvalidity: 7, uidnext: 6 });
    } finally {
      index2.close();
    }
  });
});
