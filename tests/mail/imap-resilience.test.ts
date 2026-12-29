// 大邮件取信容错：批量取信超时保留已取回邮件、慢邮件按块分段续传、偏移与分段文件跨调用保存。
import { existsSync, readdirSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MailIndex } from '../../src/mail/index-db.js';
import {
  IMAP_BATCH_FETCH_TIMEOUT_MS,
  IMAP_PARTIAL_CHUNK_BYTES,
  ImapFetchInterruptedError,
  createImapProvider,
  type ImapApi,
  type ImapFetchOptions,
  type ImapFetchedChunk,
  type ImapFetchedMessage,
} from '../../src/mail/providers/imap.js';
import { clearProviderOverrides, setProviderOverride } from '../../src/mail/providers/index.js';
import { SYNC_TIME_BUDGET_MS } from '../../src/mail/sync.js';
import { registerMailTools } from '../../src/tools/mail.js';
import type { ToolCtx } from '../../src/tools/types.js';
import { listFiles, makeMailTestEnv, makeSimpleMail, withArchiveMode, type MailTestEnv } from './fixtures.js';

async function callTool(
  ctx: ToolCtx,
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; json: Record<string, any>; isError?: boolean }> {
  const tool = registerMailTools(ctx).find((item) => item.name === name);
  if (!tool) throw new Error(`工具未注册：${name}`);
  const result = await tool.handler(name === 'mail_sync' ? withArchiveMode(args) : args);
  const text = result.content[0]?.text ?? '';
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text) as Record<string, any>;
  } catch {
    json = {};
  }
  return { text, json, isError: result.isError };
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

interface StoredMessage {
  raw: Buffer;
  internalDate?: string;
}

class StreamingImapApi implements ImapApi {
  messages = new Map<number, StoredMessage>();
  uidvalidity = 7;
  uidnext = 1;
  fetchCalls: number[][] = [];
  rangeCalls: Array<{ uid: number; offset: number; maxLength: number; timeoutMs?: number }> = [];
  /** 下一次批量取信模拟超时：只完整返回批内前 prefix 封，并消耗 elapsedMs 时间 */
  timeoutPlan: { prefix: number; elapsedMs: number } | null = null;
  /** 每次分段请求的模拟耗时；超过剩余预算时按超时中断 */
  chunkDurationMs = 0;
  onElapsed?: (ms: number) => void;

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
    if (this.timeoutPlan) {
      const plan = this.timeoutPlan;
      this.timeoutPlan = null;
      this.onElapsed?.(plan.elapsedMs);
      const fetched: ImapFetchedMessage[] = [];
      for (const uid of uids.slice(0, plan.prefix)) {
        const entry = this.messages.get(uid);
        if (entry) {
          fetched.push({
            uid,
            raw: entry.raw,
            ...(entry.internalDate !== undefined ? { internalDate: entry.internalDate } : {}),
          });
        }
      }
      return Promise.reject(new ImapFetchInterruptedError('timeout', fetched));
    }
    return Promise.resolve(
      uids
        .filter((uid) => this.messages.has(uid))
        .map((uid) => {
          const entry = this.messages.get(uid)!;
          return {
            uid,
            raw: entry.raw,
            ...(entry.internalDate !== undefined ? { internalDate: entry.internalDate } : {}),
          };
        }),
    );
  }

  fetchRange(uid: number, offset: number, maxLength: number, options?: ImapFetchOptions): Promise<ImapFetchedChunk> {
    this.rangeCalls.push({
      uid,
      offset,
      maxLength,
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    const entry = this.messages.get(uid);
    if (!entry) return Promise.resolve({ uid, missing: true });
    const timeoutMs = options?.timeoutMs;
    if (this.chunkDurationMs > 0) {
      if (timeoutMs !== undefined && this.chunkDurationMs > timeoutMs) {
        this.onElapsed?.(timeoutMs);
        return Promise.reject(new ImapFetchInterruptedError('timeout'));
      }
      this.onElapsed?.(this.chunkDurationMs);
    }
    const data = entry.raw.subarray(offset, offset + maxLength);
    return Promise.resolve({
      uid,
      data: Buffer.from(data),
      totalSize: entry.raw.length,
      ...(entry.internalDate !== undefined ? { internalDate: entry.internalDate } : {}),
    });
  }

  fetchRaw(uid: number): Promise<Buffer> {
    const entry = this.messages.get(uid);
    return entry ? Promise.resolve(entry.raw) : Promise.reject(new Error('not found'));
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

describe('IMAP 大邮件取信容错', () => {
  const envs: MailTestEnv[] = [];
  afterEach(() => {
    clearProviderOverrides();
    vi.restoreAllMocks();
    for (const env of envs.splice(0)) env.cleanup();
  });

  it('批量取信超时后慢邮件按 64KB 分段续传，跨调用保留偏移并最终归档', async () => {
    const env = makeMailTestEnv((testEnv) => [imapAccount(testEnv, 'imap-slow', { sync: { batchSize: 20 } })]);
    envs.push(env);
    let fakeNow = 1_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const api = new StreamingImapApi();
    const bigRaw = makeSimpleMail({
      messageId: 'slow-1@example.com',
      subject: '大邮件',
      text: 'x'.repeat(140 * 1024),
      bodyTransfer: '8bit',
    });
    api.messages.set(1, { raw: bigRaw, internalDate: '2026-01-05T00:00:00.000Z' });
    api.messages.set(2, {
      raw: makeSimpleMail({ messageId: 'small-2@example.com', subject: '小邮件', text: 'ok' }),
    });
    api.uidnext = 3;
    api.timeoutPlan = { prefix: 0, elapsedMs: IMAP_BATCH_FETCH_TIMEOUT_MS };
    api.chunkDurationMs = 12_000;
    api.onElapsed = (ms) => {
      fakeNow += ms;
    };
    setProviderOverride('imap-slow', createImapProvider(api));

    // 调用 1：批量取信 10 秒超时，剩余 10 秒不够完成一块 12 秒的分段请求 → 记下分段状态，不再把整批放回后重试
    const first = await callTool(env.ctx, 'mail_sync', { maxMessages: 200 });
    expect(first.isError).toBeUndefined();
    expect(first.json.hasMore).toBe(true);
    expect(first.json.accounts[0]).toMatchObject({
      mode: 'full',
      completed: false,
      processed: 0,
      remaining: 2,
      failed: 0,
      added: 0,
      partial: { uid: 1, received_bytes: 0, total_bytes: null },
    });
    expect(first.json.accounts[0].incomplete_reason).toBe('budget');
    expect(api.fetchCalls).toEqual([[1, 2]]);
    expect(api.rangeCalls.map((call) => call.offset)).toEqual([0]);
    const index1 = MailIndex.open(env.dbPath);
    try {
      expect(index1.getCursor('imap-slow')?.cursor).toBeNull();
      expect(index1.getCursor('imap-slow')?.lastResult).toBe('partial');
      const progress = index1.getProgress('imap-slow');
      expect(progress?.state.pendingUids).toEqual([1, 2]);
      expect(progress?.state.partial).toEqual({ uid: 1, offset: 0 });
    } finally {
      index1.close();
    }

    // 调用 2：从偏移 0 分段，完成 1 块（64KB）后第 2 块超时中断；偏移与分段文件保留
    const partialDir = join(env.env.home, 'mail-partial');
    const partialFile = join(partialDir, 'imap-slow-7-1.part');
    const second = await callTool(env.ctx, 'mail_sync', { maxMessages: 200 });
    expect(second.json.accounts[0]).toMatchObject({
      completed: false,
      processed: 0,
      remaining: 2,
      failed: 0,
      partial: { uid: 1, received_bytes: IMAP_PARTIAL_CHUNK_BYTES, total_bytes: bigRaw.length },
    });
    expect(existsSync(partialFile)).toBe(true);
    expect(statSync(partialFile).size).toBe(IMAP_PARTIAL_CHUNK_BYTES);
    const index2 = MailIndex.open(env.dbPath);
    try {
      expect(index2.getProgress('imap-slow')?.state.partial).toEqual({
        uid: 1,
        offset: IMAP_PARTIAL_CHUNK_BYTES,
        totalSize: bigRaw.length,
        internalDate: '2026-01-05T00:00:00.000Z',
      });
    } finally {
      index2.close();
    }

    // 调用 3：从 64KB 续传到 128KB，不重复请求 offset 0
    const third = await callTool(env.ctx, 'mail_sync', { maxMessages: 200 });
    expect(third.json.accounts[0]).toMatchObject({
      completed: false,
      processed: 0,
      remaining: 2,
      partial: { uid: 1, received_bytes: 2 * IMAP_PARTIAL_CHUNK_BYTES, total_bytes: bigRaw.length },
    });
    expect(statSync(partialFile).size).toBe(2 * IMAP_PARTIAL_CHUNK_BYTES);
    expect(api.rangeCalls.filter((call) => call.offset === 0)).toHaveLength(2); // 调用 1 的超时尝试 + 调用 2 的首次成功请求

    // 调用 4：取完剩余的尾块 → 组装并归档 UID 1 → 同一次调用内批量取回并归档 UID 2 → 完成
    const fourth = await callTool(env.ctx, 'mail_sync', { maxMessages: 200 });
    expect(fourth.isError).toBeUndefined();
    expect(fourth.json.accounts[0]).toMatchObject({
      mode: 'full',
      completed: true,
      processed: 2,
      added: 2,
      failed: 0,
      remaining: 0,
    });
    expect(fourth.json.hasMore).toBe(false);
    expect(fourth.json.hint).toBeUndefined();
    expect(api.fetchCalls).toEqual([[1, 2], [2]]);
    expect(api.rangeCalls.every((call) => call.maxLength === IMAP_PARTIAL_CHUNK_BYTES)).toBe(true);
    expect(api.rangeCalls.every((call) => call.timeoutMs !== undefined)).toBe(true);
    expect(existsSync(partialFile)).toBe(false);
    expect(existsSync(partialDir) ? readdirSync(partialDir) : []).toEqual([]);
    expect(listFiles(env.mailRoot).filter((file) => extname(file) === '.md')).toHaveLength(2);
    const index3 = MailIndex.open(env.dbPath);
    try {
      expect(index3.getProgress('imap-slow')).toBeNull();
      expect(index3.getCursor('imap-slow')?.cursor).toEqual({ uidvalidity: 7, uidnext: 3 });
      expect(index3.getCursor('imap-slow')?.lastResult).toBe('ok');
    } finally {
      index3.close();
    }
  });

  it('批量取信超时时已完整取回的邮件即使超出时间预算也照常归档，剩余慢邮件转为分段续传', async () => {
    const env = makeMailTestEnv((testEnv) => [imapAccount(testEnv, 'imap-partial-fetched')]);
    envs.push(env);
    let fakeNow = 2_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const api = new StreamingImapApi();
    const raw1 = makeSimpleMail({ messageId: 'fetched-1@example.com', subject: '已取回', text: 'one' });
    const raw2 = makeSimpleMail({ messageId: 'slow-2@example.com', subject: '慢', text: 'two' });
    api.messages.set(1, { raw: raw1 });
    api.messages.set(2, { raw: raw2 });
    api.uidnext = 3;
    // 批量取信直到整次预算耗尽才超时，只完整取回了 UID 1
    api.timeoutPlan = { prefix: 1, elapsedMs: SYNC_TIME_BUDGET_MS + 1 };
    api.onElapsed = (ms) => {
      fakeNow += ms;
    };
    setProviderOverride('imap-partial-fetched', createImapProvider(api));

    const first = await callTool(env.ctx, 'mail_sync', { maxMessages: 200 });
    expect(first.isError).toBeUndefined();
    expect(first.json.accounts[0]).toMatchObject({
      completed: false,
      processed: 1,
      added: 1,
      remaining: 1,
      failed: 0,
      partial: { uid: 2, received_bytes: 0, total_bytes: null },
    });
    expect(listFiles(env.mailRoot).filter((file) => extname(file) === '.md')).toHaveLength(1);
    const index = MailIndex.open(env.dbPath);
    try {
      expect(index.getProgress('imap-partial-fetched')?.state.pendingUids).toEqual([2]);
      expect(index.getProgress('imap-partial-fetched')?.processed).toBe(1);
      expect(index.getProgress('imap-partial-fetched')?.state.partial).toEqual({ uid: 2, offset: 0 });
    } finally {
      index.close();
    }

    const second = await callTool(env.ctx, 'mail_sync', { maxMessages: 200 });
    expect(second.isError).toBeUndefined();
    expect(second.json.accounts[0]).toMatchObject({
      completed: true,
      processed: 1,
      added: 1,
      remaining: 0,
      failed: 0,
    });
    expect(second.json.hasMore).toBe(false);
    expect(listFiles(env.mailRoot).filter((file) => extname(file) === '.md')).toHaveLength(2);
    const index2 = MailIndex.open(env.dbPath);
    try {
      expect(index2.getProgress('imap-partial-fetched')).toBeNull();
      expect(index2.getCursor('imap-partial-fetched')?.cursor).toEqual({ uidvalidity: 7, uidnext: 3 });
      expect(index2.getCursor('imap-partial-fetched')?.lastResult).toBe('ok');
    } finally {
      index2.close();
    }
  });
});
