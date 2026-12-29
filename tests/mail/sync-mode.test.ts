// mail_sync 双模式（search 只读元数据 / archive 归档）、全局归档目录首次询问与记住、基线增量、ids、无人值守与 status。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isDeniedUnattendedTool } from '../../src/core/guard.js';
import { MailIndex } from '../../src/mail/index-db.js';
import { HttpGmailApi, createGmailProvider } from '../../src/mail/providers/gmail.js';
import { buildOutlookMetadataUrl, createOutlookProvider, type OutlookApi } from '../../src/mail/providers/outlook.js';
import {
  ingestOne,
  matchesMetadataFilters,
  newTally,
  type MailProvider,
  type MetadataEntry,
  type MetadataPage,
  type MetadataQuery,
  type MetadataSearchInput,
  type ProviderRawMessage,
  type ProviderSyncInput,
} from '../../src/mail/providers/types.js';
import { clearProviderOverrides, setProviderOverride } from '../../src/mail/providers/index.js';
import { computeArchiveBaseline } from '../../src/mail/sync.js';
import type { ProviderSyncResult } from '../../src/mail/types.js';
import { registerMailTools } from '../../src/tools/mail.js';
import { registerStatusTools } from '../../src/tools/status.js';
import type { ToolCtx, ToolReq } from '../../src/tools/types.js';
import { makeCtx, makeTestEnv, type TestEnv } from '../core/helpers.js';
import { listFiles, makeMailTestEnv, makeSimpleMail, type MailTestEnv } from './fixtures.js';

async function callMailSync(
  ctx: ToolCtx,
  args: Record<string, unknown>,
  req?: ToolReq,
): Promise<{ text: string; json: Record<string, any>; isError?: boolean }> {
  const tool = registerMailTools(ctx).find((item) => item.name === 'mail_sync');
  if (!tool) throw new Error('mail_sync 工具未注册');
  const result = await tool.handler(args, req);
  const text = result.content[0]?.text ?? '';
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text) as Record<string, any>;
  } catch {
    json = {};
  }
  return { text, json, isError: result.isError };
}

interface StatusLike {
  configured: boolean;
  archive: { root: string; dirs: Record<string, boolean> } | null;
  mailRoot: string | null;
  mailRootSource: string | null;
  disk: { path: string } | null;
  pendingIssues: string[];
}

async function callStatus(ctx: ToolCtx): Promise<StatusLike> {
  const tool = registerStatusTools(ctx)[0]!;
  const res = await tool.handler({});
  return JSON.parse(res.content[0]?.text ?? '{}') as StatusLike;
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

function outlookAccount(env: TestEnv, id: string): Record<string, unknown> {
  return {
    id,
    provider: 'outlook',
    address: 'me@outlook.com',
    secretRef: { type: 'file', path: join(env.home, 'tokens', `${id}.json`) },
    oauth: { clientId: 'dummy-client-id' },
  };
}

class TestProvider implements MailProvider {
  readonly provider = 'gmail' as const;
  state = { syncCalls: 0, searchCalls: 0 };
  searchQueries: MetadataQuery[] = [];
  fetchByIdCalls: string[] = [];
  messages: Array<{ remoteId: string; raw: Buffer; date: string }> = [];
  metadata: MetadataEntry[] = [];

  async sync({ ingest, window }: ProviderSyncInput): Promise<ProviderSyncResult> {
    this.state.syncCalls += 1;
    const tally = newTally();
    for (const message of this.messages) {
      if (window?.since && message.date.slice(0, 10) < window.since) continue;
      if (window?.until && message.date.slice(0, 10) > window.until) continue;
      await ingestOne(ingest, message.remoteId, message.raw, tally, { remoteId: message.remoteId });
    }
    return {
      mode: 'full',
      cursor: { version: 2 },
      checked: tally.checked,
      added: tally.added,
      skipped: tally.skipped,
      failed: tally.failed,
      preSkipped: tally.preSkipped,
      skippedAttachments: tally.skippedAttachments,
      complete: true,
      processed: tally.checked,
      remaining: 0,
    };
  }

  async searchMetadata({ query }: MetadataSearchInput): Promise<MetadataPage> {
    this.state.searchCalls += 1;
    this.searchQueries.push(query);
    const filtered = this.metadata.filter((entry) => matchesMetadataFilters(entry, query));
    return { entries: filtered.slice(0, query.limit), truncated: filtered.length > query.limit };
  }

  async fetchRawById(remoteId: string): Promise<ProviderRawMessage> {
    this.fetchByIdCalls.push(remoteId);
    const found = this.messages.find((message) => message.remoteId === remoteId);
    if (!found) throw new Error('not found');
    return { raw: found.raw };
  }
}

describe('mail_sync 双模式与全局归档目录', () => {
  const envs: MailTestEnv[] = [];
  const helperCleans: Array<() => void> = [];
  afterEach(() => {
    clearProviderOverrides();
    vi.unstubAllGlobals();
    for (const env of envs.splice(0)) env.cleanup();
    for (const cleanup of helperCleans.splice(0)) cleanup();
  });

  it('默认 mail_sync {} = search：不创建归档目录/index.db、不推进游标，返回元数据条目', async () => {
    const env = makeMailTestEnv((testEnv) => [gmailAccount(testEnv, 'gmail-search')]);
    envs.push(env);
    const provider = new TestProvider();
    provider.metadata = [
      {
        remoteId: 'm1',
        date: '2026-01-05T00:00:00.000Z',
        from: '财务部 <fin@example.com>',
        to: 'me@example.com',
        subject: '季度报告',
        hasAttachments: true,
      },
      {
        remoteId: 'm2',
        date: '2026-01-06T00:00:00.000Z',
        from: '张先生 <zhang@example.com>',
        to: 'me@example.com',
        subject: '会议安排',
        hasAttachments: false,
      },
    ];
    setProviderOverride('gmail-search', provider);

    const res = await callMailSync(env.ctx, {});
    expect(res.isError).toBeUndefined();
    expect(res.json.mode).toBe('search');
    expect(res.json.returned).toBe(2);
    expect(res.json.truncated).toBe(false);
    expect(res.json.entries[0]).toMatchObject({
      account: 'gmail-search',
      provider: 'gmail',
      remoteId: 'm1',
      from: '财务部 <fin@example.com>',
      subject: '季度报告',
      hasAttachments: true,
      archived: false,
    });
    expect(res.json.entries[0]).not.toHaveProperty('body');
    expect(res.json.window).toMatchObject({ source: 'default', lookback_days: 105 });
    expect(provider.state.syncCalls).toBe(0);
    expect(provider.state.searchCalls).toBe(1);
    expect(provider.searchQueries[0]?.limit).toBe(50);
    // 零副作用：不创建归档目录 / index.db，不动游标
    expect(existsSync(env.mailRoot)).toBe(false);
    expect(existsSync(env.dbPath)).toBe(false);
    expect(listFiles(env.mailRoot)).toEqual([]);
  });

  it('archive 模式缺归档目录 → need_archive_dir 且零副作用（无目录、无 index.db、无网络调用）', async () => {
    const env = makeMailTestEnv((testEnv) => [gmailAccount(testEnv, 'gmail-gate')], {}, { noArchiveRoot: true });
    envs.push(env);
    const provider = new TestProvider();
    provider.messages = [
      {
        remoteId: 'g1',
        raw: makeSimpleMail({ messageId: 'gate-1@example.com', subject: '不该归档', text: '正文' }),
        date: '2026-01-05T00:00:00.000Z',
      },
    ];
    setProviderOverride('gmail-gate', provider);
    const configBefore = readFileSync(env.env.configPath, 'utf8');

    const res = await callMailSync(env.ctx, { mode: 'archive' });
    expect(res.isError).toBeUndefined();
    expect(res.json.status).toBe('need_archive_dir');
    expect(res.json.message).toContain('mailArchiveRoot');
    expect(res.json.next_step).toContain('向用户询问');
    expect(res.json.next_step).toContain('archiveDir');
    expect(provider.state.syncCalls).toBe(0);
    expect(existsSync(env.mailRoot)).toBe(false);
    expect(existsSync(env.dbPath)).toBe(false);
    expect(existsSync(join(env.env.inbox, 'resources', '文档汇总'))).toBe(false);
    expect(readFileSync(env.env.configPath, 'utf8')).toBe(configBefore);

    // 非法 archiveDir：相对路径与危险目录同样零副作用报错
    const relative = await callMailSync(env.ctx, { mode: 'archive', archiveDir: 'relative/mail-archive' });
    expect(relative.isError).toBe(true);
    expect(relative.text).toContain('绝对路径');
    const dangerous = await callMailSync(env.ctx, {
      mode: 'archive',
      archiveDir: join(env.env.inbox, 'resources', '文档汇总', 'wechat', 'raw'),
    });
    expect(dangerous.isError).toBe(true);
    expect(dangerous.text).toContain('不能指向或位于');
    expect(existsSync(env.mailRoot)).toBe(false);
    expect(existsSync(env.dbPath)).toBe(false);
    expect(provider.state.syncCalls).toBe(0);
  });

  it('带 archiveDir 写入该目录并写回配置；再次调用不带 archiveDir 也沿用同一目录（记住）', async () => {
    const env = makeMailTestEnv(
      (testEnv) => [gmailAccount(testEnv, 'gmail-dir')],
      { customUnknown: { keep: true } },
      { noArchiveRoot: true },
    );
    envs.push(env);
    const dir1 = join(env.env.root, 'global-mail');
    const provider = new TestProvider();
    provider.messages = [
      {
        remoteId: 'r1',
        raw: makeSimpleMail({
          messageId: 'dir-1@example.com',
          subject: '第一封',
          text: '正文一',
          date: 'Mon, 05 Jan 2026 08:00:00 +0800',
        }),
        date: '2026-01-05T00:00:00.000Z',
      },
    ];
    setProviderOverride('gmail-dir', provider);

    const first = await callMailSync(env.ctx, {
      mode: 'archive',
      archiveDir: dir1,
      since: '2026-01-01',
    });
    expect(first.isError).toBeUndefined();
    expect(first.json.added).toBe(1);
    expect(existsSync(join(dir1, 'mail', 'gmail-dir', '2026-01', 'dir-1@example.com.md'))).toBe(true);
    expect(existsSync(join(dir1, 'mail', 'index.db'))).toBe(true);
    expect(existsSync(join(env.env.inbox, 'resources', '文档汇总', 'mail'))).toBe(false);

    const config = JSON.parse(readFileSync(env.env.configPath, 'utf8')) as Record<string, unknown>;
    expect(config.mailArchiveRoot).toBe(dir1);
    expect(config.inboxProjectRoot).toBe(env.env.inbox);
    expect(config.customUnknown).toEqual({ keep: true });
    expect(env.ctx.config.mailArchiveRoot).toBe(dir1);

    provider.messages.push({
      remoteId: 'r2',
      raw: makeSimpleMail({
        messageId: 'dir-2@example.com',
        subject: '第二封',
        text: '正文二',
        date: 'Tue, 06 Jan 2026 08:00:00 +0800',
      }),
      date: '2026-01-06T00:00:00.000Z',
    });
    const second = await callMailSync(env.ctx, { mode: 'archive' });
    expect(second.isError).toBeUndefined();
    expect(second.json.status).toBeUndefined();
    expect(second.json.added).toBe(1);
    expect(existsSync(join(dir1, 'mail', 'gmail-dir', '2026-01', 'dir-2@example.com.md'))).toBe(true);
    expect(existsSync(join(env.env.inbox, 'resources', '文档汇总', 'mail'))).toBe(false);
  });

  it('基线增量：目录已有归档时以 MAX(date) 为基线只补新邮件，不重复归档', async () => {
    const env = makeMailTestEnv((testEnv) => [gmailAccount(testEnv, 'gmail-base')]);
    envs.push(env);
    const provider = new TestProvider();
    provider.messages = [
      {
        remoteId: 'b1',
        raw: makeSimpleMail({
          messageId: 'base-1@example.com',
          subject: '一月邮件',
          text: '一',
          date: 'Mon, 05 Jan 2026 08:00:00 +0800',
        }),
        date: '2026-01-05T00:00:00.000Z',
      },
      {
        remoteId: 'b2',
        raw: makeSimpleMail({
          messageId: 'base-2@example.com',
          subject: '二月邮件',
          text: '二',
          date: 'Tue, 10 Feb 2026 12:00:00 +0800',
        }),
        date: '2026-02-10T04:00:00.000Z',
      },
    ];
    setProviderOverride('gmail-base', provider);

    const first = await callMailSync(env.ctx, { mode: 'archive', since: '2026-01-01' });
    expect(first.json.added).toBe(2);

    provider.messages.push({
      remoteId: 'b3',
      raw: makeSimpleMail({
        messageId: 'base-3@example.com',
        subject: '三月邮件',
        text: '三',
        date: 'Thu, 05 Mar 2026 12:00:00 +0800',
      }),
      date: '2026-03-05T04:00:00.000Z',
    });
    const second = await callMailSync(env.ctx, { mode: 'archive' });
    expect(second.isError).toBeUndefined();
    expect(second.json.accounts[0].window).toEqual({
      since: '2026-02-10',
      until: null,
      lookback_days: null,
      source: 'archive_baseline',
      until_source: null,
    });
    expect(second.json.added).toBe(1);
    // 基线当日的 base-2 会被重扫但已归档 → skipped，不产生重复
    expect(second.json.skipped).toBe(1);
    expect(listFiles(env.mailRoot).filter((file) => extname(file) === '.md')).toHaveLength(3);

    // 无 index.db 但有 <account>/<YYYY-MM>/ 目录时取最大月份的 1 日
    const tempRoot = join(env.env.root, 'baseline-dir-scan');
    mkdirSync(join(tempRoot, 'gmail-base', '2026-03'), { recursive: true });
    mkdirSync(join(tempRoot, 'gmail-base', '2026-01'), { recursive: true });
    expect(computeArchiveBaseline(tempRoot, join(tempRoot, 'index.db'), 'gmail-base')).toBe('2026-03-01');
    expect(computeArchiveBaseline(tempRoot, join(tempRoot, 'index.db'), 'other-acc')).toBeNull();
  });

  it('ids 精确归档少量邮件，不枚举、不动游标', async () => {
    const env = makeMailTestEnv((testEnv) => [gmailAccount(testEnv, 'gmail-ids')]);
    envs.push(env);
    const provider = new TestProvider();
    provider.messages = [
      {
        remoteId: 'id1',
        raw: makeSimpleMail({
          messageId: 'ids-1@example.com',
          subject: '指定一',
          text: '一',
          date: 'Mon, 05 Jan 2026 08:00:00 +0800',
        }),
        date: '2026-01-05T00:00:00.000Z',
      },
      {
        remoteId: 'id2',
        raw: makeSimpleMail({
          messageId: 'ids-2@example.com',
          subject: '指定二',
          text: '二',
          date: 'Tue, 06 Jan 2026 08:00:00 +0800',
        }),
        date: '2026-01-06T00:00:00.000Z',
      },
      {
        remoteId: 'id3',
        raw: makeSimpleMail({
          messageId: 'ids-3@example.com',
          subject: '指定三',
          text: '三',
          date: 'Wed, 07 Jan 2026 08:00:00 +0800',
        }),
        date: '2026-01-07T00:00:00.000Z',
      },
    ];
    setProviderOverride('gmail-ids', provider);

    const res = await callMailSync(env.ctx, { mode: 'archive', ids: ['id1', 'id3'] });
    expect(res.isError).toBeUndefined();
    expect(res.json.added).toBe(2);
    expect(res.json.accounts[0].mode).toBe('ids');
    expect(provider.state.syncCalls).toBe(0);
    expect(provider.fetchByIdCalls).toEqual(['id1', 'id3']);
    const mdFiles = listFiles(env.mailRoot).filter((file) => extname(file) === '.md');
    expect(mdFiles).toHaveLength(2);
    expect(mdFiles.some((file) => file.endsWith('ids-2@example.com.md'))).toBe(false);

    const index = MailIndex.open(env.dbPath);
    try {
      expect(index.getCursor('gmail-ids')).toBeNull();
      expect(index.getProgress('gmail-ids')).toBeNull();
    } finally {
      index.close();
    }

    // 已归档的远端 ID 再次给出 → preSkipped 跳过，不重复拉取
    const again = await callMailSync(env.ctx, { mode: 'archive', ids: ['id1'] });
    expect(again.json.added).toBe(0);
    expect(again.json.preSkipped).toBe(1);
    expect(provider.state.syncCalls).toBe(0);

    const tooMany = await callMailSync(env.ctx, {
      mode: 'archive',
      ids: Array.from({ length: 51 }, (_, i) => `x${i}`),
    });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.text).toContain('50');
  });

  it('AA_UNATTENDED 下 archive 被拒绝、search 正常', async () => {
    const env = makeMailTestEnv((testEnv) => [gmailAccount(testEnv, 'gmail-unattended')]);
    envs.push(env);
    const provider = new TestProvider();
    provider.messages = [
      {
        remoteId: 'u1',
        raw: makeSimpleMail({ messageId: 'unattended-1@example.com', subject: '无人值守', text: '正文' }),
        date: '2026-01-05T00:00:00.000Z',
      },
    ];
    provider.metadata = [
      {
        remoteId: 'u1',
        date: '2026-01-05T00:00:00.000Z',
        from: '财务部 <fin@example.com>',
        to: 'me@example.com',
        subject: '无人值守',
        hasAttachments: false,
      },
    ];
    setProviderOverride('gmail-unattended', provider);
    expect(isDeniedUnattendedTool('mail_sync')).toBe(true);

    const unattendedCtx = makeCtx({ ...env.env.env, AA_UNATTENDED: '1' });
    const tool = registerMailTools(unattendedCtx).find((item) => item.name === 'mail_sync')!;
    await expect(tool.handler({ mode: 'archive' })).rejects.toThrow(/无人值守/);
    expect(provider.state.syncCalls).toBe(0);
    expect(existsSync(env.dbPath)).toBe(false);

    const searchRes = await tool.handler({});
    expect(searchRes.isError).toBeUndefined();
    const json = JSON.parse(searchRes.content[0]?.text ?? '{}') as { mode: string; returned: number };
    expect(json.mode).toBe('search');
    expect(json.returned).toBe(1);
    expect(existsSync(env.dbPath)).toBe(false);
    expect(existsSync(env.mailRoot)).toBe(false);
  });

  it('Gmail 元数据查询：q 组合 after/before/from/subject，逐条 format=metadata 且绝不请求 raw', async () => {
    const env = makeMailTestEnv((testEnv) => [gmailAccount(testEnv, 'gmail-meta')]);
    envs.push(env);
    const tokenPath = join(env.env.home, 'tokens', 'gmail-meta.json');
    mkdirSync(dirname(tokenPath), { recursive: true });
    writeFileSync(
      tokenPath,
      JSON.stringify({
        provider: 'gmail',
        access_token: 'fake-access-token',
        refresh_token: 'fake-refresh-token',
        expiry_date: Date.now() + 24 * 3600 * 1000,
        token_type: 'Bearer',
      }),
      'utf8',
    );
    const urls: URL[] = [];
    vi.stubGlobal('fetch', async (input: string | URL) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      urls.push(url);
      if (url.pathname.endsWith('/messages')) {
        return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'g1' }, { id: 'g2' }], nextPageToken: 'next-1' }) };
      }
      if (url.pathname.endsWith('/messages/g1')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            internalDate: '1767571200000',
            payload: {
              headers: [
                { name: 'Subject', value: '季度报告' },
                { name: 'From', value: '财务部 <fin@example.com>' },
                { name: 'To', value: 'me@example.com' },
              ],
            },
          }),
        };
      }
      if (url.pathname.endsWith('/messages/g2')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            internalDate: '1767571200000',
            payload: {
              headers: [
                { name: 'Subject', value: '会议安排' },
                { name: 'From', value: '张先生 <zhang@example.com>' },
                { name: 'To', value: 'me@example.com' },
              ],
            },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });
    setProviderOverride('gmail-meta', createGmailProvider(new HttpGmailApi(env.ctx, env.ctx.config.accounts[0]!)));

    const res = await callMailSync(env.ctx, {
      since: '2026-01-01',
      until: '2026-12-31',
      from: '财务',
      limit: 5,
    });
    expect(res.isError).toBeUndefined();
    expect(res.json.mode).toBe('search');
    expect(res.json.returned).toBe(1);
    expect(res.json.truncated).toBe(true);
    expect(res.json.entries[0]).toMatchObject({
      remoteId: 'g1',
      subject: '季度报告',
      from: '财务部 <fin@example.com>',
      to: 'me@example.com',
      hasAttachments: false,
      archived: false,
    });
    const listUrl = urls.find((url) => url.pathname.endsWith('/messages'))!;
    expect(listUrl.searchParams.get('labelIds')).toBe('INBOX');
    expect(listUrl.searchParams.get('q')).toBe('after:2026/01/01 before:2026/12/31 from:财务');
    const detailUrls = urls.filter((url) => url.pathname.includes('/messages/g'));
    expect(detailUrls.length).toBe(2);
    for (const url of detailUrls) {
      expect(url.searchParams.get('format')).toBe('metadata');
      expect(url.searchParams.getAll('metadataHeaders')).toEqual(['Subject', 'From', 'To', 'Date']);
    }
    expect(urls.every((url) => url.searchParams.get('format') !== 'raw')).toBe(true);
    expect(existsSync(env.mailRoot)).toBe(false);
    expect(existsSync(env.dbPath)).toBe(false);
  });

  it('Outlook 元数据查询：只查收件箱、$select/$filter/$orderby/$top 与客户端过滤', async () => {
    const env = makeMailTestEnv((testEnv) => [outlookAccount(testEnv, 'outlook-meta')]);
    envs.push(env);

    const url = buildOutlookMetadataUrl({ since: '2026-01-01', until: '2026-12-31', limit: 10 }, 50);
    const parsed = new URL(url);
    expect(parsed.pathname).toBe('/v1.0/me/mailFolders/inbox/messages');
    expect(parsed.searchParams.get('$select')).toContain('hasAttachments');
    expect(parsed.searchParams.get('$filter')).toBe(
      'receivedDateTime ge 2026-01-01T00:00:00Z and receivedDateTime le 2026-12-31T23:59:59Z',
    );
    expect(parsed.searchParams.get('$orderby')).toBe('receivedDateTime desc');
    expect(parsed.searchParams.get('$top')).toBe('50');

    const fakeApi: OutlookApi = {
      getDelta: async () => ({ messageIds: [] }),
      getRaw: async () => Buffer.from(''),
      searchMetadata: async () => ({
        entries: [
          {
            id: 'o1',
            subject: '季度报告',
            from: '财务部 <fin@example.com>',
            to: 'me@example.com',
            date: '2026-01-05T00:00:00Z',
            hasAttachments: true,
          },
          {
            id: 'o2',
            subject: '会议安排',
            from: '张先生 <zhang@example.com>',
            to: 'me@example.com',
            date: '2026-01-06T00:00:00Z',
            hasAttachments: false,
          },
        ],
        truncated: false,
      }),
    };
    setProviderOverride('outlook-meta', createOutlookProvider(fakeApi));

    const res = await callMailSync(env.ctx, { from: '财务', limit: 10 });
    expect(res.isError).toBeUndefined();
    expect(res.json.mode).toBe('search');
    expect(res.json.returned).toBe(1);
    expect(res.json.entries[0]).toMatchObject({
      account: 'outlook-meta',
      provider: 'outlook',
      remoteId: 'o1',
      from: '财务部 <fin@example.com>',
      hasAttachments: true,
      archived: false,
    });
    expect(existsSync(env.mailRoot)).toBe(false);
    expect(existsSync(env.dbPath)).toBe(false);
  });

  it('status：未配置邮件根时不创建目录（legacy 来源）；配置后报告新根与来源并提示旧归档不自动迁移', async () => {
    const legacyEnv = makeTestEnv();
    helperCleans.push(legacyEnv.cleanup);
    const legacyCtx = makeCtx(legacyEnv.env);
    const legacySummary = await callStatus(legacyCtx);
    expect(legacySummary.mailRoot).toBe(join(legacyEnv.inbox, 'resources', '文档汇总', 'mail'));
    expect(legacySummary.mailRootSource).toBe('legacy');
    expect(legacySummary.archive?.dirs.mail).toBe(false);
    expect(existsSync(join(legacyEnv.inbox, 'resources', '文档汇总'))).toBe(false);
    expect(legacySummary.disk).not.toBeNull();

    const configuredEnv = makeMailTestEnv([]);
    envs.push(configuredEnv);
    const archiveRootDir = configuredEnv.archiveRootDir!;
    const legacyMailRoot = join(configuredEnv.env.inbox, 'resources', '文档汇总', 'mail');
    mkdirSync(legacyMailRoot, { recursive: true });
    const summary = await callStatus(configuredEnv.ctx);
    expect(summary.mailRoot).toBe(join(archiveRootDir, 'mail'));
    expect(summary.mailRootSource).toBe('config');
    expect(summary.archive?.dirs.mail).toBe(true);
    expect(summary.archive?.root).toBe(join(configuredEnv.env.inbox, 'resources', '文档汇总'));
    expect(existsSync(join(archiveRootDir, 'mail'))).toBe(true);
    expect(summary.disk?.path).toBe(join(archiveRootDir, 'mail'));
    expect(summary.pendingIssues.join('\n')).toContain('不会自动迁移');
  });
});
