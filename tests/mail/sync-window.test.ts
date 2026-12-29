// 时间范围：参数 / 账号配置 / 默认 105 天的优先级与校验；三家全量分支过滤，增量分支不受窗口限制。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MailAccountConfig } from '../../src/core/config.js';
import { MailIndex } from '../../src/mail/index-db.js';
import { HttpGmailApi, createGmailProvider, type GmailApi, type GmailListOptions, type GmailRawMessage } from '../../src/mail/providers/gmail.js';
import { RealImapApi, createImapProvider, type ImapApi, type ImapFetchedMessage } from '../../src/mail/providers/imap.js';
import { createOutlookProvider, type OutlookApi, type OutlookDeltaPage } from '../../src/mail/providers/outlook.js';
import { clearProviderOverrides, setProviderOverride } from '../../src/mail/providers/index.js';
import { registerMailTools } from '../../src/tools/mail.js';
import type { ToolCtx } from '../../src/tools/types.js';
import { parseSyncWindowInput, resolveSyncWindow, subtractDays } from '../../src/mail/window.js';
import { makeMailTestEnv, makeSimpleMail, withArchiveMode, type MailTestEnv } from './fixtures.js';

const imapMock = vi.hoisted(() => ({
  searchQueries: [] as Array<{ query: Record<string, unknown>; options: unknown }>,
}));

vi.mock('imapflow', () => ({
  ImapFlow: class FakeImapFlow {
    usable = true;
    mailbox = { uidValidity: 7n, uidNext: 10 };

    on(): this {
      return this;
    }

    async connect(): Promise<void> {}

    async mailboxOpen(): Promise<void> {}

    async logout(): Promise<void> {}

    close(): void {}

    async search(query: Record<string, unknown>, options: unknown): Promise<number[]> {
      imapMock.searchQueries.push({ query, options });
      return [3, 1, 2, 1];
    }
  },
}));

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

function outlookAccount(env: { home: string }, id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    provider: 'outlook',
    address: 'me@outlook.com',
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

function writeTokenFile(home: string, name: string, content = 'fake-auth-code\n'): void {
  const file = join(home, 'tokens', name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf8');
}

class WindowGmailApi implements GmailApi {
  messages = new Map<string, Buffer>();
  listOptions: GmailListOptions[] = [];
  historyStarts: string[] = [];

  getProfile(): Promise<{ historyId: string }> {
    return Promise.resolve({ historyId: '100' });
  }

  listHistory(startHistoryId: string): Promise<{ messageIds: string[]; lastHistoryId: string | null }> {
    this.historyStarts.push(startHistoryId);
    return Promise.resolve({ messageIds: [], lastHistoryId: '100' });
  }

  listMessageIds(options: GmailListOptions = {}): Promise<string[]> {
    this.listOptions.push(options);
    return Promise.resolve([...this.messages.keys()]);
  }

  getRaw(id: string): Promise<GmailRawMessage> {
    return Promise.resolve({ raw: this.messages.get(id)! });
  }
}

class WindowImapApi implements ImapApi {
  messages = new Map<number, Buffer>();
  uidvalidity = 7;
  uidnext = 2;
  listCalls: Array<number | null> = [];
  searchCalls: Array<{ since: string | null; until: string | null }> = [];

  state(): Promise<{ uidvalidity: number; uidnext: number }> {
    return Promise.resolve({ uidvalidity: this.uidvalidity, uidnext: this.uidnext });
  }

  listUidsSince(afterUid: number | null): Promise<number[]> {
    this.listCalls.push(afterUid);
    return Promise.resolve(
      [...this.messages.keys()].filter((uid) => afterUid === null || uid >= afterUid).sort((a, b) => a - b),
    );
  }

  searchUids(range: { since: string | null; until: string | null }): Promise<number[]> {
    this.searchCalls.push(range);
    return Promise.resolve([...this.messages.keys()].sort((a, b) => a - b));
  }

  fetchMany(uids: number[]): Promise<ImapFetchedMessage[]> {
    const out: ImapFetchedMessage[] = [];
    for (const uid of uids) {
      const raw = this.messages.get(uid);
      if (raw) out.push({ uid, raw });
    }
    return Promise.resolve(out);
  }

  fetchRaw(uid: number): Promise<Buffer> {
    return Promise.resolve(this.messages.get(uid)!);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

class WindowOutlookApi implements OutlookApi {
  messages = new Map<string, Buffer>();
  getRawCalls: string[] = [];
  fullPage: OutlookDeltaPage = { messageIds: [], deltaLink: 'd-full' };
  incrementalPage: OutlookDeltaPage | null = null;

  getDelta(request: { deltaLink?: string; nextLink?: string }): Promise<OutlookDeltaPage> {
    if (request.deltaLink) {
      return Promise.resolve(this.incrementalPage ?? { messageIds: [], deltaLink: request.deltaLink });
    }
    return Promise.resolve(this.fullPage);
  }

  getRaw(id: string): Promise<Buffer> {
    this.getRawCalls.push(id);
    return Promise.resolve(this.messages.get(id)!);
  }
}

describe('同步时间窗口解析与校验', () => {
  const now = new Date('2026-12-26T10:00:00.000Z');

  it('默认 105 天；调用参数 > 账号配置；since 优先于 lookbackDays；lookbackDays 0 不设下界', () => {
    const plain = { id: 'a', provider: 'gmail' } as MailAccountConfig;
    expect(resolveSyncWindow(plain, {}, now)).toEqual({
      since: '2026-09-12',
      until: null,
      lookback_days: 105,
      source: 'default',
      until_source: null,
    });
    expect(subtractDays('2026-12-26', 105)).toBe('2026-09-12');

    const configured = {
      id: 'a',
      provider: 'gmail',
      sync: { lookbackDays: 10, until: '2026-12-25' },
    } as MailAccountConfig;
    expect(resolveSyncWindow(configured, {}, now)).toEqual({
      since: '2026-12-16',
      until: '2026-12-25',
      lookback_days: 10,
      source: 'config',
      until_source: 'config',
    });

    // 调用 lookbackDays 覆盖账号配置的 since
    const configSince = { id: 'a', provider: 'gmail', sync: { since: '2026-01-01' } } as MailAccountConfig;
    expect(resolveSyncWindow(configSince, {}, now)).toMatchObject({ since: '2026-01-01', source: 'config' });
    expect(resolveSyncWindow(configSince, { lookbackDays: 30 }, now)).toMatchObject({
      since: '2026-11-26',
      lookback_days: 30,
      source: 'call',
    });

    // 调用 since 覆盖账号配置的 since / lookbackDays，且 since 与 lookbackDays 同时给出时 since 优先
    expect(resolveSyncWindow(configured, { since: '2026-02-02', lookbackDays: 3 }, now)).toMatchObject({
      since: '2026-02-02',
      lookback_days: null,
      source: 'call',
      until: '2026-12-25',
      until_source: 'config',
    });
    // 调用 until 覆盖配置
    expect(resolveSyncWindow(configured, { until: '2026-12-24' }, now)).toMatchObject({
      until: '2026-12-24',
      until_source: 'call',
    });

    // lookbackDays 0：不设下界
    expect(resolveSyncWindow(plain, { lookbackDays: 0 }, now)).toEqual({
      since: null,
      until: null,
      lookback_days: 0,
      source: 'call',
      until_source: null,
    });
    const configZero = { id: 'a', provider: 'gmail', sync: { lookbackDays: 0 } } as MailAccountConfig;
    expect(resolveSyncWindow(configZero, {}, now)).toMatchObject({
      since: null,
      lookback_days: 0,
      source: 'config',
    });
  });

  it('非法日期 / lookbackDays / 颠倒区间给出中文错误', () => {
    expect(() => parseSyncWindowInput({ since: '2026-02-30' })).toThrow(/since.*合法日期/);
    expect(() => parseSyncWindowInput({ until: '2026/12/20' })).toThrow(/until.*合法日期/);
    expect(() => parseSyncWindowInput({ since: 20261226 })).toThrow(/since/);
    expect(() => parseSyncWindowInput({ lookbackDays: -1 })).toThrow(/lookbackDays.*大于等于 0 的整数/);
    expect(() => parseSyncWindowInput({ lookbackDays: 1.5 })).toThrow(/lookbackDays/);
    expect(() => parseSyncWindowInput({ lookbackDays: '10' })).toThrow(/lookbackDays/);
    expect(() => parseSyncWindowInput({ since: '2026-12-21', until: '2026-12-20' })).toThrow(/since 不能晚于 until/);
    expect(parseSyncWindowInput({})).toEqual({});
  });
});

describe('mail_sync 时间窗口（三家过滤与返回）', () => {
  const envs: MailTestEnv[] = [];
  afterEach(() => {
    clearProviderOverrides();
    vi.unstubAllGlobals();
    imapMock.searchQueries = [];
    for (const env of envs.splice(0)) env.cleanup();
  });

  it('mail_sync 返回每个账号生效窗口与来源；非法参数给中文错误且不触发同步', async () => {
    const env = makeMailTestEnv((testEnv) => [
      gmailAccount(testEnv, 'gmail-win', { sync: { lookbackDays: 10 } }),
    ]);
    envs.push(env);
    const api = new WindowGmailApi();
    api.messages.set('g1', makeSimpleMail({ messageId: 'win-1@example.com', subject: '窗口一', text: '一' }));
    setProviderOverride('gmail-win', createGmailProvider(api));

    const first = await callTool(env.ctx, 'mail_sync', { since: '2026-09-11', until: '2026-12-20' });
    expect(first.isError).toBeUndefined();
    expect(first.json.accounts[0].window).toEqual({
      since: '2026-09-11',
      until: '2026-12-20',
      lookback_days: null,
      source: 'call',
      until_source: 'call',
    });
    expect(api.listOptions[0]).toEqual({ since: '2026-09-11', until: '2026-12-20' });

    const badSince = await callTool(env.ctx, 'mail_sync', { since: '2026-13-01' });
    expect(badSince.isError).toBe(true);
    expect(badSince.text).toContain('since');
    expect(badSince.text).toContain('YYYY-MM-DD');

    const badDays = await callTool(env.ctx, 'mail_sync', { lookbackDays: -2 });
    expect(badDays.isError).toBe(true);
    expect(badDays.text).toContain('lookbackDays');

    const badRange = await callTool(env.ctx, 'mail_sync', { since: '2026-12-21', until: '2026-12-20' });
    expect(badRange.isError).toBe(true);
    expect(badRange.text).toContain('since 不能晚于 until');
  });

  it('配置来源与调用覆盖：summary 标注 call / config / default', async () => {
    const env = makeMailTestEnv((testEnv) => [
      gmailAccount(testEnv, 'gmail-config', { sync: { since: '2026-03-01', until: '2026-12-31' } }),
      gmailAccount(testEnv, 'gmail-default'),
    ]);
    envs.push(env);
    const apiA = new WindowGmailApi();
    const apiB = new WindowGmailApi();
    setProviderOverride('gmail-config', createGmailProvider(apiA));
    setProviderOverride('gmail-default', createGmailProvider(apiB));

    const fromConfig = await callTool(env.ctx, 'mail_sync', {});
    expect(fromConfig.json.accounts[0].window).toMatchObject({
      since: '2026-03-01',
      until: '2026-12-31',
      source: 'config',
      until_source: 'config',
    });
    expect(fromConfig.json.accounts[1].window).toMatchObject({
      source: 'default',
      lookback_days: 105,
      until: null,
      until_source: null,
    });
    expect(fromConfig.json.accounts[1].window.since).toBe(
      subtractDays(new Date().toISOString().slice(0, 10), 105),
    );
    expect(apiA.listOptions[0]).toEqual({ since: '2026-03-01', until: '2026-12-31' });

    const fromCall = await callTool(env.ctx, 'mail_sync', { lookbackDays: 5, until: '2026-12-30' });
    expect(fromCall.json.accounts[0].window).toMatchObject({
      lookback_days: 5,
      source: 'call',
      until: '2026-12-30',
      until_source: 'call',
    });
    expect(fromCall.json.accounts[1].window).toMatchObject({
      lookback_days: 5,
      source: 'call',
      until: '2026-12-30',
      until_source: 'call',
    });
  });

  it('Gmail：全量 URL 带 q=after:/before: 且只列 INBOX；增量不带 q；lookbackDays 0 无 q；默认 105 天', async () => {
    const makeGmailEnv = (id: string): MailTestEnv => {
      const env = makeMailTestEnv((testEnv) => [gmailAccount(testEnv, id)]);
      envs.push(env);
      writeTokenFile(
        env.env.home,
        `${id}.json`,
        JSON.stringify({
          provider: 'gmail',
          access_token: 'fake-access-token',
          refresh_token: 'fake-refresh-token',
          expiry_date: Date.now() + 24 * 3600 * 1000,
          token_type: 'Bearer',
        }),
      );
      return env;
    };
    const stubGmailFetch = (urls: URL[]): void => {
      vi.stubGlobal('fetch', async (input: string | URL) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        urls.push(url);
        if (url.pathname.endsWith('/messages')) {
          return { ok: true, status: 200, json: async () => ({ messages: [] }) };
        }
        if (url.pathname.endsWith('/history')) {
          return { ok: true, status: 200, json: async () => ({ history: [] }) };
        }
        return { ok: true, status: 200, json: async () => ({ historyId: '100' }) };
      });
    };

    // 窗口全量 → 增量不受窗口限制
    const env = makeGmailEnv('gmail-url');
    const urls: URL[] = [];
    stubGmailFetch(urls);
    const httpApi = new HttpGmailApi(env.ctx, env.ctx.config.accounts[0]!);
    setProviderOverride('gmail-url', createGmailProvider(httpApi));
    const full = await callTool(env.ctx, 'mail_sync', { since: '2026-09-11', until: '2026-12-20' });
    expect(full.json.accounts[0].mode).toBe('full');
    const listUrl = urls.find((url) => url.pathname.endsWith('/messages'))!;
    expect(listUrl.searchParams.get('q')).toBe('after:2026/09/11 before:2026/12/20');
    expect(listUrl.searchParams.get('labelIds')).toBe('INBOX');
    expect(listUrl.searchParams.has('includeSpamTrash')).toBe(false);

    urls.length = 0;
    const incremental = await callTool(env.ctx, 'mail_sync', {
      since: '2026-01-01',
      until: '2026-01-02',
    });
    expect(incremental.json.accounts[0].mode).toBe('incremental');
    expect(urls.some((url) => url.pathname.endsWith('/history'))).toBe(true);
    expect(urls.every((url) => !url.searchParams.has('q'))).toBe(true);

    // lookbackDays: 0 → 不加任何过滤
    const envZero = makeGmailEnv('gmail-zero');
    const urlsZero: URL[] = [];
    stubGmailFetch(urlsZero);
    setProviderOverride(
      'gmail-zero',
      createGmailProvider(new HttpGmailApi(envZero.ctx, envZero.ctx.config.accounts[0]!)),
    );
    const zero = await callTool(envZero.ctx, 'mail_sync', { lookbackDays: 0 });
    expect(zero.isError).toBeUndefined();
    const zeroList = urlsZero.find((url) => url.pathname.endsWith('/messages'))!;
    expect(zeroList.searchParams.has('q')).toBe(false);
    expect(zero.json.accounts[0].window).toMatchObject({ since: null, lookback_days: 0, source: 'call' });

    // 默认 105 天
    const envDefault = makeGmailEnv('gmail-default-url');
    const urlsDefault: URL[] = [];
    stubGmailFetch(urlsDefault);
    setProviderOverride(
      'gmail-default-url',
      createGmailProvider(new HttpGmailApi(envDefault.ctx, envDefault.ctx.config.accounts[0]!)),
    );
    const def = await callTool(envDefault.ctx, 'mail_sync', {});
    expect(def.json.accounts[0].window.source).toBe('default');
    const expectedSince = subtractDays(new Date().toISOString().slice(0, 10), 105).replace(/-/g, '/');
    expect(urlsDefault.find((url) => url.pathname.endsWith('/messages'))!.searchParams.get('q')).toBe(
      `after:${expectedSince}`,
    );
  });

  it('IMAP：全量有窗口用 SEARCH（SINCE/BEFORE），lookbackDays 0 与增量不用 SEARCH', async () => {
    const env = makeMailTestEnv((testEnv) => [imapAccount(testEnv, 'imap-window')]);
    envs.push(env);
    const api = new WindowImapApi();
    api.messages.set(1, makeSimpleMail({ messageId: 'imap-win-1@example.com', subject: 'IMAP 一', text: '一' }));
    setProviderOverride('imap-window', createImapProvider(api));

    const first = await callTool(env.ctx, 'mail_sync', { since: '2026-09-11', until: '2026-12-20' });
    expect(first.json.added).toBe(1);
    expect(api.searchCalls).toEqual([{ since: '2026-09-11', until: '2026-12-20' }]);
    expect(api.listCalls).toEqual([]);

    // 增量：只按 UIDNEXT 增量，仍不调用 SEARCH
    api.messages.set(2, makeSimpleMail({ messageId: 'imap-win-2@example.com', subject: 'IMAP 二', text: '二' }));
    api.uidnext = 3;
    const second = await callTool(env.ctx, 'mail_sync', { since: '2026-01-01', until: '2026-01-02' });
    expect(second.json.accounts[0].mode).toBe('incremental');
    expect(second.json.added).toBe(1);
    expect(api.listCalls).toEqual([2]);
    expect(api.searchCalls).toHaveLength(1);

    // 清空游标走全量 + lookbackDays 0：不设窗口，退回 listUidsSince(null)
    const index = MailIndex.open(env.dbPath);
    try {
      index.setCursor('imap-window', 'imap', null, new Date().toISOString(), 'ok');
    } finally {
      index.close();
    }
    const zero = await callTool(env.ctx, 'mail_sync', { lookbackDays: 0 });
    expect(zero.isError).toBeUndefined();
    expect(zero.json.accounts[0].mode).toBe('full');
    expect(api.searchCalls).toHaveLength(1);
    expect(api.listCalls.at(-1)).toBeNull();
  });

  it('IMAP searchUids 透传 client.search({ since, before }, { uid: true }) 并按天传日期', async () => {
    const env = makeMailTestEnv((testEnv) => [imapAccount(testEnv, 'imap-search')]);
    envs.push(env);
    writeTokenFile(env.env.home, 'imap-search.auth');
    const api = new RealImapApi(env.ctx, env.ctx.config.accounts[0]!);
    const uids = await api.searchUids({ since: '2026-09-11', until: '2026-12-20' });
    expect(uids).toEqual([1, 2, 3]);
    expect(imapMock.searchQueries).toHaveLength(1);
    const call = imapMock.searchQueries[0]!;
    expect(call.options).toEqual({ uid: true });
    const since = call.query.since as Date;
    const before = call.query.before as Date;
    expect(since).toBeInstanceOf(Date);
    expect(before).toBeInstanceOf(Date);
    expect(since.toISOString()).toBe('2026-09-11T00:00:00.000Z');
    expect(before.toISOString()).toBe('2026-12-20T00:00:00.000Z');
    await api.close();
  });

  it('Outlook：全量按页内 receivedDateTime 本地过滤后再下载；增量不受窗口限制', async () => {
    const env = makeMailTestEnv((testEnv) => [outlookAccount(testEnv, 'outlook-window')]);
    envs.push(env);
    const api = new WindowOutlookApi();
    const ids = ['in-1', 'old-1', 'new-1', 'edge-until', 'missing-date'];
    for (const id of ids) {
      api.messages.set(id, makeSimpleMail({ messageId: `outlook-${id}@example.com`, subject: id, text: id }));
    }
    for (const id of ['inc-old-1']) {
      api.messages.set(id, makeSimpleMail({ messageId: `outlook-${id}@example.com`, subject: id, text: id }));
    }
    api.fullPage = {
      messageIds: ids,
      receivedDateTime: {
        'in-1': '2026-09-11T00:00:00Z',
        'old-1': '2026-09-10T23:59:59Z',
        'new-1': '2026-12-21T00:00:00Z',
        'edge-until': '2026-12-20T23:59:59Z',
      },
      deltaLink: 'd-full',
    };
    setProviderOverride('outlook-window', createOutlookProvider(api));

    const full = await callTool(env.ctx, 'mail_sync', { since: '2026-09-11', until: '2026-12-20' });
    expect(full.json.accounts[0].mode).toBe('full');
    expect(full.json.added).toBe(3);
    expect([...api.getRawCalls].sort()).toEqual(['edge-until', 'in-1', 'missing-date']);

    // 增量分支：即使 receivedDateTime 远早于 since，也照常下载（不套窗口）
    api.getRawCalls = [];
    api.incrementalPage = {
      messageIds: ['inc-old-1'],
      receivedDateTime: { 'inc-old-1': '2020-01-01T00:00:00Z' },
      deltaLink: 'd-inc',
    };
    const incremental = await callTool(env.ctx, 'mail_sync', { since: '2026-09-11', until: '2026-12-20' });
    expect(incremental.json.accounts[0].mode).toBe('incremental');
    expect(incremental.json.added).toBe(1);
    expect(api.getRawCalls).toEqual(['inc-old-1']);
  });
});
