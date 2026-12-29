import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TestEnv } from '../core/helpers.js';
import { registerMailTools } from '../../src/tools/mail.js';
import { registerStatusTools } from '../../src/tools/status.js';
import type { ToolCtx } from '../../src/tools/types.js';
import { RefreshFailedError, ProviderHttpError } from '../../src/mail/errors.js';
import { createGmailProvider, type GmailApi, type GmailRawMessage } from '../../src/mail/providers/gmail.js';
import { createOutlookProvider, type OutlookApi, type OutlookDeltaPage } from '../../src/mail/providers/outlook.js';
import { createImapProvider, type ImapApi, type ImapFetchedMessage } from '../../src/mail/providers/imap.js';
import { clearProviderOverrides, setProviderOverride } from '../../src/mail/providers/index.js';
import {
  FakeMailProvider,
  listFiles,
  makeMailTestEnv,
  makeSimpleMail,
  withArchiveMode,
  type MailTestEnv,
} from './fixtures.js';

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

function gmailAccount(env: TestEnv, id = 'gmail-acc'): Record<string, unknown> {
  return {
    id,
    provider: 'gmail',
    address: 'me@example.com',
    secretRef: { type: 'file', path: join(env.home, 'tokens', `${id}.json`) },
    oauth: { clientId: 'dummy-client-id' },
  };
}

function outlookAccount(env: TestEnv, id = 'outlook-acc'): Record<string, unknown> {
  return {
    id,
    provider: 'outlook',
    address: 'me@outlook.com',
    secretRef: { type: 'file', path: join(env.home, 'tokens', `${id}.json`) },
    oauth: { clientId: 'dummy-client-id' },
  };
}

function imapAccount(env: TestEnv, id = 'imap-acc'): Record<string, unknown> {
  return {
    id,
    provider: 'imap',
    address: '10001@qq.com',
    secretRef: { type: 'file', path: join(env.home, 'tokens', `${id}.auth`) },
    imap: { host: 'imap.qq.com', port: 993, secure: true, user: '10001@qq.com' },
  };
}

class FakeGmailApi implements GmailApi {
  messages = new Map<string, Buffer>();
  historyId = '100';
  expired = new Set<string>();
  historyAdded: string[] = [];
  labelAddedIds: string[] = [];
  historyStarts: string[] = [];
  calls = 0;

  getProfile(): Promise<{ historyId: string }> {
    this.calls += 1;
    return Promise.resolve({ historyId: this.historyId });
  }

  listHistory(startHistoryId: string): Promise<{ messageIds: string[]; lastHistoryId: string | null }> {
    this.calls += 1;
    this.historyStarts.push(startHistoryId);
    if (this.expired.has(startHistoryId)) {
      return Promise.reject(new ProviderHttpError(404, 'Gmail history 已失效', 'NOT_FOUND'));
    }
    return Promise.resolve({
      messageIds: [...this.historyAdded, ...this.labelAddedIds],
      lastHistoryId: this.historyId,
    });
  }

  listMessageIds(): Promise<string[]> {
    this.calls += 1;
    return Promise.resolve([...this.messages.keys()]);
  }

  getRaw(id: string): Promise<GmailRawMessage> {
    this.calls += 1;
    const raw = this.messages.get(id);
    if (!raw) return Promise.reject(new ProviderHttpError(404, 'not found', 'NOT_FOUND'));
    return Promise.resolve({ raw });
  }
}

class FakeOutlookApi implements OutlookApi {
  messages = new Map<string, Buffer>();
  fullDeltaLink = 'delta-1';
  incrementalDeltaLink = 'delta-1';
  added: string[] = [];
  expired = new Set<string>();
  pageNext: OutlookDeltaPage | null = null;
  fullError: Error | null = null;
  extraFullIds: string[] = [];

  getDelta(request: { deltaLink?: string; nextLink?: string }): Promise<OutlookDeltaPage> {
    if (request.nextLink) {
      const page = this.pageNext ?? { messageIds: [], deltaLink: this.fullDeltaLink };
      this.pageNext = null;
      return Promise.resolve(page);
    }
    if (request.deltaLink) {
      if (this.expired.has(request.deltaLink)) {
        return Promise.reject(new ProviderHttpError(410, 'Graph delta 已失效（HTTP 410）', 'syncStateNotFound'));
      }
      return Promise.resolve({ messageIds: [...this.added], deltaLink: this.incrementalDeltaLink });
    }
    if (this.fullError) return Promise.reject(this.fullError);
    return Promise.resolve({
      messageIds: [...this.messages.keys(), ...this.extraFullIds],
      deltaLink: this.fullDeltaLink,
    });
  }

  getRaw(id: string): Promise<Buffer> {
    const raw = this.messages.get(id);
    if (!raw) return Promise.reject(new ProviderHttpError(404, 'not found', 'NOT_FOUND'));
    return Promise.resolve(raw);
  }
}

class FakeImapApi implements ImapApi {
  messages = new Map<number, Buffer>();
  uidvalidity = 7;
  uidnext = 3;
  closed = false;
  listCalls = 0;
  fetchManyCalls = 0;
  fetchedBatches: number[][] = [];

  state(): Promise<{ uidvalidity: number; uidnext: number }> {
    return Promise.resolve({ uidvalidity: this.uidvalidity, uidnext: this.uidnext });
  }

  listUidsSince(afterUid: number | null): Promise<number[]> {
    this.listCalls += 1;
    const uids = [...this.messages.keys()]
      .filter((uid) => afterUid === null || uid >= afterUid)
      .sort((a, b) => a - b);
    return Promise.resolve(uids);
  }

  searchUids(): Promise<number[]> {
    this.listCalls += 1;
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
    this.closed = true;
    return Promise.resolve();
  }
}

describe('mail_sync 同步、游标与告警', () => {
  const envs: MailTestEnv[] = [];
  afterEach(() => {
    clearProviderOverrides();
    for (const env of envs.splice(0)) env.cleanup();
  });

  it('首次全量归档；重跑新增 0 跳过 N；新增一封仅拉取该封；可重复执行', async () => {
    const env = makeMailTestEnv((testEnv) => [gmailAccount(testEnv)]);
    envs.push(env);
    const raw1 = makeSimpleMail({ messageId: 'sync-001@example.com', subject: '第一封邮件', text: '第一封正文内容' });
    const raw2 = makeSimpleMail({
      messageId: 'sync-002@example.com',
      subject: '第二封带附件',
      text: '第二封正文内容',
      attachments: [{ filename: '证明.txt', content: '附件数据', filenameStyle: 'rfc2047-utf8' }],
    });
    const provider = new FakeMailProvider('gmail', [
      { providerId: 'g1', raw: raw1 },
      { providerId: 'g2', raw: raw2 },
    ]);
    setProviderOverride('gmail-acc', provider);

    const first = await callTool(env.ctx, 'mail_sync', {});
    expect(first.isError).toBeUndefined();
    expect(first.json.added).toBe(2);
    expect(first.json.skipped).toBe(0);
    expect(first.json.failed).toBe(0);
    expect(first.json.untrusted_notice).toContain('不可信');
    expect(first.json.accounts[0].mode).toBe('full');

    const mdFiles = listFiles(env.mailRoot).filter((file) => extname(file) === '.md');
    expect(mdFiles).toHaveLength(2);
    expect(mdFiles.some((file) => file.includes(join('gmail-acc', '2026-01', 'sync-001@example.com.md')))).toBe(true);
    expect(
      existsSync(join(env.mailRoot, 'gmail-acc', '2026-01', 'att', 'sync-002@example.com', '证明.txt')),
    ).toBe(true);

    const second = await callTool(env.ctx, 'mail_sync', {});
    expect(second.isError).toBeUndefined();
    expect(second.json.added).toBe(0);
    expect(second.json.skipped).toBe(2);
    expect(second.json.failed).toBe(0);
    expect(second.json.accounts[0].mode).toBe('incremental');
    expect(listFiles(env.mailRoot).filter((file) => extname(file) === '.md')).toHaveLength(2);

    provider.pending.push({
      providerId: 'g3',
      raw: makeSimpleMail({ messageId: 'sync-003@example.com', subject: '新增邮件', text: '新增正文' }),
    });
    const third = await callTool(env.ctx, 'mail_sync', {});
    expect(third.json.added).toBe(1);
    expect(third.json.skipped).toBe(0);
    expect(provider.state.fetchCalls).toBe(3);
    expect(listFiles(env.mailRoot).filter((file) => extname(file) === '.md')).toHaveLength(3);

    const audit = readFileSync(join(env.env.home, 'audit.log'), 'utf8');
    expect(audit).toContain('"action":"mail_archive"');
    expect(audit).toContain('"action":"mail_sync"');
    expect(audit).not.toContain('第一封正文内容');
    expect(audit).not.toContain('附件数据');
  });

  it('指定账号与不存在账号；多账号默认全部同步', async () => {
    const env = makeMailTestEnv((testEnv) => [gmailAccount(testEnv, 'acc-a'), outlookAccount(testEnv, 'acc-b')]);
    envs.push(env);
    const providerA = new FakeMailProvider('gmail', [
      { providerId: 'a1', raw: makeSimpleMail({ messageId: 'multi-a@example.com', subject: 'A 邮件', text: 'A' }) },
    ]);
    const providerB = new FakeMailProvider('outlook', [
      { providerId: 'b1', raw: makeSimpleMail({ messageId: 'multi-b@example.com', subject: 'B 邮件', text: 'B' }) },
    ]);
    setProviderOverride('acc-a', providerA);
    setProviderOverride('acc-b', providerB);

    const onlyA = await callTool(env.ctx, 'mail_sync', { account: 'acc-a' });
    expect(onlyA.json.accounts).toHaveLength(1);
    expect(onlyA.json.added).toBe(1);
    expect(providerB.state.syncCalls).toBe(0);

    const all = await callTool(env.ctx, 'mail_sync', {});
    expect(all.json.accounts).toHaveLength(2);
    expect(all.json.added).toBe(1); // acc-a 无新增 + acc-b 首同步 1 封
    expect(all.json.skipped).toBe(1); // acc-a 已存在计数
    expect(providerB.state.syncCalls).toBe(1);

    const missing = await callTool(env.ctx, 'mail_sync', { account: 'nope' });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('账号不存在');
  });

  it('Gmail historyId 404 回退全量且不重复；增量只拉新增', async () => {
    const env = makeMailTestEnv((testEnv) => [gmailAccount(testEnv, 'gmail-cursor')]);
    envs.push(env);
    const api = new FakeGmailApi();
    api.messages.set('g1', makeSimpleMail({ messageId: 'g-1@example.com', subject: 'Gmail 一', text: '一' }));
    api.messages.set('g2', makeSimpleMail({ messageId: 'g-2@example.com', subject: 'Gmail 二', text: '二' }));
    setProviderOverride('gmail-cursor', createGmailProvider(api));

    const first = await callTool(env.ctx, 'mail_sync', {});
    expect(first.json.added).toBe(2);
    expect(first.json.accounts[0].mode).toBe('full');

    const second = await callTool(env.ctx, 'mail_sync', {});
    expect(second.json.added).toBe(0);
    expect(second.json.skipped).toBe(2);
    expect(second.json.accounts[0].mode).toBe('incremental');

    api.expired.add('100');
    api.historyId = '102';
    const fallback = await callTool(env.ctx, 'mail_sync', {});
    expect(fallback.json.accounts[0].cursor_reset).toBe(true);
    expect(fallback.json.accounts[0].reset_reason).toBe('history_expired');
    expect(fallback.json.accounts[0].mode).toBe('full');
    expect(fallback.json.added).toBe(0);
    expect(fallback.json.skipped).toBe(0);
    expect(fallback.json.preSkipped).toBe(2);
    expect(fallback.json.failed).toBe(0);
    expect(listFiles(env.mailRoot).filter((file) => extname(file) === '.md')).toHaveLength(2);

    api.messages.set('g3', makeSimpleMail({ messageId: 'g-3@example.com', subject: 'Gmail 三', text: '三' }));
    api.historyAdded = ['g3'];
    api.historyId = '103';
    const incremental = await callTool(env.ctx, 'mail_sync', {});
    expect(incremental.json.added).toBe(1);
    expect(incremental.json.accounts[0].mode).toBe('incremental');
    expect(listFiles(env.mailRoot).filter((file) => extname(file) === '.md')).toHaveLength(3);
  });

  it('Graph delta 410 / syncStateNotFound 回退全量且不重复；支持 nextLink 分页', async () => {
    const env = makeMailTestEnv((testEnv) => [outlookAccount(testEnv, 'outlook-cursor')]);
    envs.push(env);
    const api = new FakeOutlookApi();
    api.messages.set('o1', makeSimpleMail({ messageId: 'o-1@example.com', subject: 'Outlook 一', text: '一' }));
    api.messages.set('o2', makeSimpleMail({ messageId: 'o-2@example.com', subject: 'Outlook 二', text: '二' }));
    setProviderOverride('outlook-cursor', createOutlookProvider(api));

    const first = await callTool(env.ctx, 'mail_sync', {});
    expect(first.json.added).toBe(2);
    expect(first.json.accounts[0].mode).toBe('full');

    api.expired.add('delta-1');
    api.fullDeltaLink = 'delta-2';
    const fallback = await callTool(env.ctx, 'mail_sync', {});
    expect(fallback.json.accounts[0].cursor_reset).toBe(true);
    expect(fallback.json.accounts[0].reset_reason).toBe('delta_expired');
    expect(fallback.json.added).toBe(0);
    expect(fallback.json.skipped).toBe(0);
    expect(fallback.json.preSkipped).toBe(2);
    expect(listFiles(env.mailRoot).filter((file) => extname(file) === '.md')).toHaveLength(2);

    api.messages.set('o3', makeSimpleMail({ messageId: 'o-3@example.com', subject: 'Outlook 三', text: '三' }));
    api.added = ['o3'];
    api.incrementalDeltaLink = 'delta-3';
    const incremental = await callTool(env.ctx, 'mail_sync', {});
    expect(incremental.json.added).toBe(1);
    expect(incremental.json.accounts[0].mode).toBe('incremental');

    // 再模拟 410：全量 3 封全部已存在，新增 0、下载前判重跳过 3
    api.expired.add('delta-3');
    api.fullDeltaLink = 'delta-4';
    const fallback2 = await callTool(env.ctx, 'mail_sync', {});
    expect(fallback2.json.added).toBe(0);
    expect(fallback2.json.skipped).toBe(0);
    expect(fallback2.json.preSkipped).toBe(3);
    expect(fallback2.json.failed).toBe(0);
    expect(listFiles(env.mailRoot).filter((file) => extname(file) === '.md')).toHaveLength(3);

    // nextLink 分页：清空后重新全量，第一页 1 封 + nextLink，第二页 2 封 + deltaLink
    const api2 = new FakeOutlookApi();
    api2.messages.set('p1', makeSimpleMail({ messageId: 'p-1@example.com', subject: '分页一', text: '一' }));
    api2.messages.set('p2', makeSimpleMail({ messageId: 'p-2@example.com', subject: '分页二', text: '二' }));
    const pagedEnv = makeMailTestEnv((testEnv) => [outlookAccount(testEnv, 'outlook-paged')]);
    envs.push(pagedEnv);
    setProviderOverride('outlook-paged', {
      provider: 'outlook',
      sync: async (input) =>
        createOutlookProvider({
          getDelta: async (request) => {
            if (request.nextLink) return { messageIds: ['p2'], deltaLink: 'delta-paged' };
            if (request.deltaLink) return { messageIds: [], deltaLink: request.deltaLink };
            return { messageIds: ['p1'], nextLink: 'next-page-1' };
          },
          getRaw: (id) => Promise.resolve(api2.messages.get(id)!),
        }).sync(input),
    });
    const paged = await callTool(pagedEnv.ctx, 'mail_sync', {});
    expect(paged.json.added).toBe(2);
    expect(paged.json.failed).toBe(0);
  });

  it('IMAP UIDVALIDITY 变化回退全量且不重复；UIDNEXT 增量只拉新增', async () => {
    const env = makeMailTestEnv((testEnv) => [imapAccount(testEnv, 'imap-cursor')]);
    envs.push(env);
    const api = new FakeImapApi();
    api.messages.set(1, makeSimpleMail({ messageId: 'imap-1@example.com', subject: 'IMAP 一', text: '一' }));
    api.messages.set(2, makeSimpleMail({ messageId: 'imap-2@example.com', subject: 'IMAP 二', text: '二' }));
    setProviderOverride('imap-cursor', createImapProvider(api));

    const first = await callTool(env.ctx, 'mail_sync', {});
    expect(first.json.added).toBe(2);
    expect(first.json.accounts[0].mode).toBe('full');
    expect(api.closed).toBe(true);

    api.closed = false;
    const second = await callTool(env.ctx, 'mail_sync', {});
    expect(second.json.added).toBe(0);
    expect(second.json.skipped).toBe(2);
    expect(second.json.accounts[0].mode).toBe('incremental');
    expect(api.listCalls).toBe(1); // 第二次无新增不请求 UID 列表

    api.messages.set(3, makeSimpleMail({ messageId: 'imap-3@example.com', subject: 'IMAP 三', text: '三' }));
    api.uidnext = 4;
    const incremental = await callTool(env.ctx, 'mail_sync', {});
    expect(incremental.json.added).toBe(1);
    expect(incremental.json.accounts[0].mode).toBe('incremental');
    expect(api.listCalls).toBe(2);

    // UIDVALIDITY 变化：服务端邮箱重建，UID 1..3 指向同一批邮件，新增 UID 4
    api.uidvalidity = 8;
    api.uidnext = 5;
    api.messages.set(4, makeSimpleMail({ messageId: 'imap-4@example.com', subject: 'IMAP 四', text: '四' }));
    const fallback = await callTool(env.ctx, 'mail_sync', {});
    expect(fallback.json.accounts[0].cursor_reset).toBe(true);
    expect(fallback.json.accounts[0].reset_reason).toBe('uidvalidity_changed');
    expect(fallback.json.accounts[0].mode).toBe('full');
    expect(fallback.json.added).toBe(1);
    expect(fallback.json.skipped).toBe(3);
    expect(fallback.json.failed).toBe(0);
    expect(listFiles(env.mailRoot).filter((file) => extname(file) === '.md')).toHaveLength(4);
  });

  it('Gmail 增量：labelAdded 的邮件也会下载；空结果用 profile 推进游标且不倒退', async () => {
    const env = makeMailTestEnv((testEnv) => [gmailAccount(testEnv, 'gmail-label')]);
    envs.push(env);
    const api = new FakeGmailApi();
    api.messages.set('g1', makeSimpleMail({ messageId: 'g-1@example.com', subject: 'Gmail 一', text: '一' }));
    setProviderOverride('gmail-label', createGmailProvider(api));

    const first = await callTool(env.ctx, 'mail_sync', {});
    expect(first.json.added).toBe(1);
    expect(first.json.accounts[0].mode).toBe('full');

    // 从归档 / 垃圾箱移回收件箱：只有 labelAdded 记录消息 id
    api.messages.set('g2', makeSimpleMail({ messageId: 'g-2@example.com', subject: '移回收件箱', text: '二' }));
    api.labelAddedIds = ['g2'];
    api.historyId = '101';
    const moved = await callTool(env.ctx, 'mail_sync', {});
    expect(moved.json.added).toBe(1);
    expect(moved.json.accounts[0].mode).toBe('incremental');
    expect(api.historyStarts.at(-1)).toBe('100');
    expect(listFiles(env.mailRoot).filter((file) => extname(file) === '.md')).toHaveLength(2);

    // 空增量：游标推进到 profile.historyId
    api.labelAddedIds = [];
    api.historyId = '150';
    const empty = await callTool(env.ctx, 'mail_sync', {});
    expect(empty.json.added).toBe(0);
    expect(empty.json.accounts[0].mode).toBe('incremental');
    expect(api.historyStarts.at(-1)).toBe('101');

    // 下一次增量从推进后的 150 开始；即使服务端返回更小值也不倒退
    api.messages.set('g3', makeSimpleMail({ messageId: 'g-3@example.com', subject: '低游标', text: '三' }));
    api.historyAdded = ['g3'];
    api.historyId = '120';
    const low = await callTool(env.ctx, 'mail_sync', {});
    expect(low.json.added).toBe(1);
    expect(api.historyStarts.at(-1)).toBe('150');

    api.historyAdded = [];
    api.historyId = '160';
    const afterLow = await callTool(env.ctx, 'mail_sync', {});
    expect(api.historyStarts.at(-1)).toBe('150');
    expect(afterLow.json.accounts[0].mode).toBe('incremental');
  });

  it('旧的全邮箱 deltaLink 回退全量失败时不残留旧游标', async () => {
    const env = makeMailTestEnv((testEnv) => [outlookAccount(testEnv, 'outlook-legacy-fail')]);
    envs.push(env);
    const api = new FakeOutlookApi();
    api.messages.set('o1', makeSimpleMail({ messageId: 'o-1@example.com', subject: 'Outlook 一', text: '一' }));
    api.fullDeltaLink = 'https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=legacy';
    setProviderOverride('outlook-legacy-fail', createOutlookProvider(api));

    const readStatus = async (): Promise<{ accounts: Array<{ cursorPresent: boolean | null }> }> => {
      const statusTool = registerStatusTools(env.ctx)[0]!;
      const res = await statusTool.handler({});
      return JSON.parse(res.content[0]?.text ?? '{}') as { accounts: Array<{ cursorPresent: boolean | null }> };
    };

    const first = await callTool(env.ctx, 'mail_sync', {});
    expect(first.json.added).toBe(1);
    expect((await readStatus()).accounts[0]?.cursorPresent).toBe(true);

    api.fullError = new Error('Graph 网络失败');
    const failed = await callTool(env.ctx, 'mail_sync', {});
    expect(failed.isError).toBe(true);
    expect(failed.json.accounts[0].mode).toBe('failed');
    expect((await readStatus()).accounts[0]?.cursorPresent).toBe(false);

    // 清掉旧游标后下一轮走收件箱全量，而不是继续拿旧 deltaLink 增量
    api.fullError = null;
    api.fullDeltaLink = 'delta-valid';
    const next = await callTool(env.ctx, 'mail_sync', {});
    expect(next.json.accounts[0].mode).toBe('full');
    expect(next.json.added).toBe(0);
    expect(next.json.skipped).toBe(0);
    expect(next.json.preSkipped).toBe(1);
    expect((await readStatus()).accounts[0]?.cursorPresent).toBe(true);

    // 回退全量中途单封失败（partial）同样不残留旧全邮箱游标
    const env2 = makeMailTestEnv((testEnv) => [outlookAccount(testEnv, 'outlook-legacy-partial')]);
    envs.push(env2);
    const api2 = new FakeOutlookApi();
    api2.messages.set('p1', makeSimpleMail({ messageId: 'p-1@example.com', subject: 'Outlook P1', text: '一' }));
    api2.fullDeltaLink = 'https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=legacy2';
    setProviderOverride('outlook-legacy-partial', createOutlookProvider(api2));
    const first2 = await callTool(env2.ctx, 'mail_sync', {});
    expect(first2.json.added).toBe(1);

    api2.extraFullIds = ['missing-id'];
    const readStatus2 = async (): Promise<{ accounts: Array<{ cursorPresent: boolean | null }> }> => {
      const statusTool = registerStatusTools(env2.ctx)[0]!;
      const res = await statusTool.handler({});
      return JSON.parse(res.content[0]?.text ?? '{}') as { accounts: Array<{ cursorPresent: boolean | null }> };
    };
    expect((await readStatus2()).accounts[0]?.cursorPresent).toBe(true);
    const partial = await callTool(env2.ctx, 'mail_sync', {});
    expect(partial.json.failed).toBe(1);
    expect(partial.json.accounts[0].error).toContain('游标未推进');
    expect((await readStatus2()).accounts[0]?.cursorPresent).toBe(false);
  });

  it('token 续期失败写 refresh_failed 标记，mail_sync 显式报错，status() 告警，且不回显凭据', async () => {
    const env = makeMailTestEnv((testEnv) => [gmailAccount(testEnv, 'gmail-failed')]);
    envs.push(env);
    const tokenPath = join(env.env.home, 'tokens', 'gmail-failed.json');
    const sentinel = 'REFRESH_SENTINEL_VALUE_1234567890';
    mkdirSync(dirname(tokenPath), { recursive: true });
    writeFileSync(tokenPath, JSON.stringify({ refresh_token: sentinel, access_token: sentinel }), 'utf8');
    const provider = new FakeMailProvider('gmail', []);
    provider.throwOnSync = new RefreshFailedError();
    setProviderOverride('gmail-failed', provider);

    const result = await callTool(env.ctx, 'mail_sync', {});
    expect(result.isError).toBe(true);
    expect(result.json.failed).toBe(1);
    expect(result.json.accounts[0].error).toContain('refresh_failed');
    expect(result.text).not.toContain(sentinel);
    expect(existsSync(`${tokenPath}.refresh_failed`)).toBe(true);

    const statusTool = registerStatusTools(env.ctx)[0]!;
    const statusRes = await statusTool.handler({});
    const statusText = statusRes.content[0]?.text ?? '';
    expect(statusText).toContain('refresh_failed');
    expect(statusText).not.toContain(sentinel);
    const statusJson = JSON.parse(statusText) as { accounts: Array<{ tokenHealth: string }>; pendingIssues: string[] };
    expect(statusJson.accounts[0]!.tokenHealth).toBe('refresh_failed');
    expect(statusJson.pendingIssues.join('\n')).toContain('refresh_failed');

    const audit = readFileSync(join(env.env.home, 'audit.log'), 'utf8');
    expect(audit).toContain('refresh_failed');
    expect(audit).not.toContain(sentinel);
  });

  it('provider 抛出的错误信息经脱敏，不泄露 token 值', async () => {
    const env = makeMailTestEnv((testEnv) => [gmailAccount(testEnv, 'gmail-err')]);
    envs.push(env);
    const provider = new FakeMailProvider('gmail', []);
    provider.throwOnSync = new Error('同步失败 accessToken=SUPERSECRET_ACCESS_VALUE_9876543210');
    setProviderOverride('gmail-err', provider);

    const result = await callTool(env.ctx, 'mail_sync', {});
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain('SUPERSECRET_ACCESS_VALUE_9876543210');
    const audit = readFileSync(join(env.env.home, 'audit.log'), 'utf8');
    expect(audit).not.toContain('SUPERSECRET_ACCESS_VALUE_9876543210');
  });

  it('部分邮件失败时游标保持旧值并在结果中显式提示', async () => {
    const env = makeMailTestEnv((testEnv) => [gmailAccount(testEnv, 'gmail-partial')]);
    envs.push(env);
    const api = new FakeGmailApi();
    api.messages.set('ok1', makeSimpleMail({ messageId: 'ok-1@example.com', subject: '正常', text: '正常' }));
    setProviderOverride('gmail-partial', createGmailProvider(api));
    const first = await callTool(env.ctx, 'mail_sync', {});
    expect(first.json.added).toBe(1);

    // 新增一封在 fetch 阶段返回 404（视为单封失败），整体不应推进游标
    api.historyAdded = ['missing-id'];
    api.historyId = '200';
    const partial = await callTool(env.ctx, 'mail_sync', {});
    expect(partial.json.failed).toBe(1);
    expect(partial.json.accounts[0].error).toContain('游标未推进');
    expect(partial.json.accounts[0].mode).toBe('incremental');
  });
});
