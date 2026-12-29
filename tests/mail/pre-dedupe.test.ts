// 下载前按远端消息 ID 判重：已归档的邮件不再请求原文；旧归档首轮补映射；删除归档后映射清理并可重新下载。
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { archiveRawMessage } from '../../src/mail/archive.js';
import { MailIndex } from '../../src/mail/index-db.js';
import { ProviderHttpError } from '../../src/mail/errors.js';
import { createGmailProvider, type GmailApi, type GmailRawMessage } from '../../src/mail/providers/gmail.js';
import { createImapProvider, type ImapApi, type ImapFetchedMessage } from '../../src/mail/providers/imap.js';
import { clearProviderOverrides, setProviderOverride } from '../../src/mail/providers/index.js';
import { registerMailTools } from '../../src/tools/mail.js';
import type { ToolCtx } from '../../src/tools/types.js';
import { makeMailTestEnv, makeSimpleMail, withArchiveMode, type MailTestEnv } from './fixtures.js';
import type { TestEnv } from '../core/helpers.js';

async function callTool(
  ctx: ToolCtx,
  name: string,
  args: Record<string, unknown>,
): Promise<{ json: Record<string, any>; isError?: boolean }> {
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
  return { json, isError: result.isError };
}

function imapAccount(env: TestEnv, id: string): Record<string, unknown> {
  return {
    id,
    provider: 'imap',
    address: '10001@qq.com',
    secretRef: { type: 'file', path: join(env.home, 'tokens', `${id}.auth`) },
    imap: { host: 'imap.qq.com', port: 993, secure: true, user: '10001@qq.com' },
    rateLimit: { minIntervalMs: 0, maxIntervalMs: 0, backoffBaseMs: 0, backoffMaxMs: 0, maxRetries: 0 },
  };
}

function gmailAccount(env: TestEnv, id: string): Record<string, unknown> {
  return {
    id,
    provider: 'gmail',
    address: 'me@example.com',
    secretRef: { type: 'file', path: join(env.home, 'tokens', `${id}.json`) },
    oauth: { clientId: 'dummy-client-id' },
  };
}

class CountGmailApi implements GmailApi {
  messages = new Map<string, Buffer>();
  getRawCalls: string[] = [];
  historyId = '100';
  expired = new Set<string>();

  getProfile(): Promise<{ historyId: string }> {
    return Promise.resolve({ historyId: this.historyId });
  }

  listHistory(startHistoryId: string): Promise<{ messageIds: string[]; lastHistoryId: string | null }> {
    if (this.expired.has(startHistoryId)) {
      return Promise.reject(new ProviderHttpError(404, 'Gmail history 已失效', 'NOT_FOUND'));
    }
    return Promise.resolve({ messageIds: [], lastHistoryId: this.historyId });
  }

  listMessageIds(): Promise<string[]> {
    return Promise.resolve([...this.messages.keys()]);
  }

  getRaw(id: string): Promise<GmailRawMessage> {
    this.getRawCalls.push(id);
    const raw = this.messages.get(id);
    if (!raw) return Promise.reject(new ProviderHttpError(404, 'not found', 'NOT_FOUND'));
    return Promise.resolve({ raw });
  }
}

class CountImapApi implements ImapApi {
  messages = new Map<number, Buffer>();
  uidvalidity = 7;
  uidnext = 10;
  fetchManyCalls = 0;
  fetchedBatches: number[][] = [];

  state(): Promise<{ uidvalidity: number; uidnext: number }> {
    return Promise.resolve({ uidvalidity: this.uidvalidity, uidnext: this.uidnext });
  }

  listUidsSince(afterUid: number | null): Promise<number[]> {
    const uids = [...this.messages.keys()]
      .filter((uid) => afterUid === null || uid >= afterUid)
      .sort((a, b) => a - b);
    return Promise.resolve(uids);
  }

  searchUids(): Promise<number[]> {
    return Promise.resolve([...this.messages.keys()].sort((a, b) => a - b));
  }

  fetchMany(uids: number[]): Promise<ImapFetchedMessage[]> {
    this.fetchManyCalls += 1;
    this.fetchedBatches.push([...uids]);
    const out: ImapFetchedMessage[] = [];
    for (const uid of uids) {
      const raw = this.messages.get(uid);
      if (raw) out.push({ uid, raw });
    }
    return Promise.resolve(out);
  }

  fetchRaw(uid: number): Promise<Buffer> {
    const raw = this.messages.get(uid);
    if (!raw) return Promise.reject(new Error('missing uid'));
    return Promise.resolve(raw);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

describe('下载前按远端消息 ID 判重', () => {
  const envs: MailTestEnv[] = [];
  afterEach(() => {
    clearProviderOverrides();
    for (const env of envs.splice(0)) env.cleanup();
  });

  function resetCursor(env: MailTestEnv, account: string, provider: 'imap' | 'gmail' | 'outlook'): void {
    const index = MailIndex.open(env.dbPath);
    try {
      index.setCursor(account, provider, null, new Date().toISOString(), 'ok');
    } finally {
      index.close();
    }
  }

  it('同一批 ID 第二次全量同步不再调用 getRaw / fetchMany', async () => {
    // IMAP：清空游标后重跑全量，下载前判重跳过，不再 fetchMany
    const imapEnv = makeMailTestEnv((testEnv) => [imapAccount(testEnv, 'imap-dedupe')]);
    envs.push(imapEnv);
    const imapApi = new CountImapApi();
    imapApi.messages.set(1, makeSimpleMail({ messageId: 'dedupe-1@example.com', subject: '判重一', text: '一' }));
    imapApi.messages.set(2, makeSimpleMail({ messageId: 'dedupe-2@example.com', subject: '判重二', text: '二' }));
    setProviderOverride('imap-dedupe', createImapProvider(imapApi));

    const firstImap = await callTool(imapEnv.ctx, 'mail_sync', {});
    expect(firstImap.json.added).toBe(2);
    expect(firstImap.json.preSkipped).toBe(0);
    expect(imapApi.fetchManyCalls).toBe(1);

    resetCursor(imapEnv, 'imap-dedupe', 'imap');
    const secondImap = await callTool(imapEnv.ctx, 'mail_sync', {});
    expect(secondImap.json.added).toBe(0);
    expect(secondImap.json.skipped).toBe(0);
    expect(secondImap.json.preSkipped).toBe(2);
    expect(secondImap.json.accounts[0].preSkipped).toBe(2);
    expect(imapApi.fetchManyCalls).toBe(1);

    // Gmail：游标失效回退全量，下载前判重跳过，不再 getRaw
    const gmailEnv = makeMailTestEnv((testEnv) => [gmailAccount(testEnv, 'gmail-dedupe')]);
    envs.push(gmailEnv);
    const gmailApi = new CountGmailApi();
    gmailApi.messages.set('g1', makeSimpleMail({ messageId: 'g-dedupe-1@example.com', subject: 'Gmail 一', text: '一' }));
    gmailApi.messages.set('g2', makeSimpleMail({ messageId: 'g-dedupe-2@example.com', subject: 'Gmail 二', text: '二' }));
    setProviderOverride('gmail-dedupe', createGmailProvider(gmailApi));

    const firstGmail = await callTool(gmailEnv.ctx, 'mail_sync', {});
    expect(firstGmail.json.added).toBe(2);
    expect(gmailApi.getRawCalls).toHaveLength(2);

    gmailApi.expired.add('100');
    gmailApi.historyId = '101';
    const secondGmail = await callTool(gmailEnv.ctx, 'mail_sync', {});
    expect(secondGmail.json.accounts[0].mode).toBe('full');
    expect(secondGmail.json.added).toBe(0);
    expect(secondGmail.json.skipped).toBe(0);
    expect(secondGmail.json.preSkipped).toBe(2);
    expect(gmailApi.getRawCalls).toHaveLength(2);
  });

  it('旧归档首轮补全远端映射，之后下载前跳过', async () => {
    const env = makeMailTestEnv((testEnv) => [imapAccount(testEnv, 'imap-legacy')]);
    envs.push(env);
    const raw = makeSimpleMail({ messageId: 'legacy-1@example.com', subject: '旧归档', text: '旧正文' });
    const index = MailIndex.open(env.dbPath);
    try {
      const archived = await archiveRawMessage({
        ctx: env.ctx,
        index,
        account: 'imap-legacy',
        provider: 'imap',
        providerId: 'uid:1',
        raw,
      });
      expect(archived.status).toBe('added');
      expect(index.hasRef('imap-legacy', '7:1')).toBe(false);
      expect(index.countRefsByAccount('imap-legacy')).toBe(0);
    } finally {
      index.close();
    }

    const api = new CountImapApi();
    api.messages.set(1, raw);
    setProviderOverride('imap-legacy', createImapProvider(api));

    const first = await callTool(env.ctx, 'mail_sync', {});
    expect(first.json.added).toBe(0);
    expect(first.json.skipped).toBe(1);
    expect(first.json.preSkipped).toBe(0);
    expect(api.fetchManyCalls).toBe(1);

    const afterFirst = MailIndex.open(env.dbPath);
    try {
      expect(afterFirst.hasRef('imap-legacy', '7:1')).toBe(true);
      expect(afterFirst.countRefsByAccount('imap-legacy')).toBe(1);
    } finally {
      afterFirst.close();
    }

    resetCursor(env, 'imap-legacy', 'imap');
    const second = await callTool(env.ctx, 'mail_sync', {});
    expect(second.json.added).toBe(0);
    expect(second.json.skipped).toBe(0);
    expect(second.json.preSkipped).toBe(1);
    expect(api.fetchManyCalls).toBe(1);
  });

  it('mail_delete 清理远端映射，再次全量会重新下载', async () => {
    const env = makeMailTestEnv((testEnv) => [imapAccount(testEnv, 'imap-delete')]);
    envs.push(env);
    const api = new CountImapApi();
    api.messages.set(1, makeSimpleMail({ messageId: 'del-1@example.com', subject: '待删一', text: '一' }));
    api.messages.set(2, makeSimpleMail({ messageId: 'del-2@example.com', subject: '待删二', text: '二' }));
    setProviderOverride('imap-delete', createImapProvider(api));

    const first = await callTool(env.ctx, 'mail_sync', {});
    expect(first.json.added).toBe(2);
    expect(api.fetchManyCalls).toBe(1);

    const removed = await callTool(env.ctx, 'mail_delete', { ids: ['del-1@example.com'] });
    expect(removed.isError).toBeUndefined();
    expect(removed.json.deleted).toBe(1);

    const afterDelete = MailIndex.open(env.dbPath);
    try {
      expect(afterDelete.hasRef('imap-delete', '7:1')).toBe(false);
      expect(afterDelete.hasRef('imap-delete', '7:2')).toBe(true);
      expect(afterDelete.countRefsByAccount('imap-delete')).toBe(1);
    } finally {
      afterDelete.close();
    }

    resetCursor(env, 'imap-delete', 'imap');
    const second = await callTool(env.ctx, 'mail_sync', {});
    expect(second.json.added).toBe(1);
    expect(second.json.preSkipped).toBe(1);
    expect(api.fetchManyCalls).toBe(2);
  });
});
