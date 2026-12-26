// 收件箱范围约束：Gmail / Outlook / QQ(IMAP) 都只拉取收件箱（INBOX），不扫其它文件夹。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpGmailApi } from '../../src/mail/providers/gmail.js';
import {
  HttpOutlookApi,
  createOutlookProvider,
  isLegacyFullMailboxDeltaLink,
  OUTLOOK_INBOX_DELTA_URL,
  type OutlookApi,
  type OutlookDeltaPage,
  type OutlookDeltaRequest,
} from '../../src/mail/providers/outlook.js';
import { RealImapApi } from '../../src/mail/providers/imap.js';
import { makeMailTestEnv, makeSimpleMail, type MailTestEnv } from './fixtures.js';

const imapMock = vi.hoisted(() => ({
  openCalls: [] as Array<{ path: string; options: unknown }>,
  connected: 0,
}));

vi.mock('imapflow', () => ({
  ImapFlow: class FakeImapFlow {
    usable = true;
    mailbox: { uidValidity: bigint; uidNext: number } | null = null;

    on(): this {
      return this;
    }

    async connect(): Promise<void> {
      imapMock.connected += 1;
    }

    async mailboxOpen(path: string, options?: unknown): Promise<void> {
      imapMock.openCalls.push({ path, options });
      this.mailbox = { uidValidity: 7n, uidNext: 3 };
    }

    async logout(): Promise<void> {}
    close(): void {}
  },
}));

describe('邮箱同步仅收件箱', () => {
  const envs: MailTestEnv[] = [];
  afterEach(() => {
    vi.unstubAllGlobals();
    imapMock.openCalls = [];
    imapMock.connected = 0;
    for (const env of envs.splice(0)) env.cleanup();
  });

  it('Gmail 全量与增量请求都限定 INBOX，且不带 includeSpamTrash', async () => {
    const env = makeMailTestEnv((testEnv) => [
      {
        id: 'gmail-inbox',
        provider: 'gmail',
        address: 'me@example.com',
        secretRef: { type: 'file', path: join(testEnv.home, 'tokens', 'gmail-inbox.json') },
        oauth: { clientId: 'dummy-client-id' },
      },
    ]);
    envs.push(env);
    const tokenPath = join(env.env.home, 'tokens', 'gmail-inbox.json');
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
        return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'g1' }] }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          history: [
            {
              id: '101',
              messagesAdded: [{ message: { id: 'g2' } }],
              labelsAdded: [
                { message: { id: 'g3', labelIds: ['INBOX'] }, labelIds: ['INBOX'] },
                { message: { id: 'g4', labelIds: ['SENT'] }, labelIds: ['SENT'] },
              ],
            },
            {
              id: '102',
              labelsAdded: [
                { messageId: 'g5', labelIds: ['INBOX'] },
                { messageId: 'g2', labelIds: ['INBOX'] },
              ],
            },
          ],
        }),
      };
    });

    const api = new HttpGmailApi(env.ctx, env.ctx.config.accounts[0]!);
    const ids = await api.listMessageIds();
    expect(ids).toEqual(['g1']);
    const history = await api.listHistory('100');
    expect(history.messageIds).toEqual(['g2', 'g3', 'g5']);
    expect(history.lastHistoryId).toBe('102');

    expect(urls).toHaveLength(2);
    const listUrl = urls.find((url) => url.pathname.endsWith('/messages'))!;
    expect(listUrl.searchParams.get('labelIds')).toBe('INBOX');
    expect(listUrl.searchParams.has('includeSpamTrash')).toBe(false);

    const historyUrl = urls.find((url) => url.pathname.endsWith('/history'))!;
    expect(historyUrl.searchParams.get('labelId')).toBe('INBOX');
    expect(historyUrl.searchParams.getAll('historyTypes')).toEqual(['messageAdded', 'labelAdded']);
    expect(historyUrl.searchParams.has('includeSpamTrash')).toBe(false);
  });

  it('Outlook delta 忽略 @removed 条目', async () => {
    const env = makeMailTestEnv((testEnv) => [
      {
        id: 'outlook-removed',
        provider: 'outlook',
        address: 'me@outlook.com',
        secretRef: { type: 'file', path: join(testEnv.home, 'tokens', 'outlook-removed.json') },
        oauth: { clientId: 'dummy-client-id' },
      },
    ]);
    envs.push(env);
    const tokenPath = join(env.env.home, 'tokens', 'outlook-removed.json');
    mkdirSync(dirname(tokenPath), { recursive: true });
    writeFileSync(tokenPath, '{}', 'utf8');
    const api = new HttpOutlookApi(env.ctx, env.ctx.config.accounts[0]!);
    (api as unknown as { pca: unknown }).pca = {
      getAllAccounts: async () => [{ homeAccountId: 'home' }],
      acquireTokenSilent: async () => ({ accessToken: 'fake-access-token' }),
    };
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        value: [
          { id: 'keep-1' },
          { id: 'removed-2', '@removed': { reason: 'deleted' } },
          { id: 'keep-3' },
        ],
        '@odata.deltaLink':
          'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=next',
      }),
    }));
    const page = await api.getDelta({});
    expect(page.messageIds).toEqual(['keep-1', 'keep-3']);
    expect(page.deltaLink).toContain('deltatoken=next');
  });

  it('Outlook 初始 delta 地址限定在收件箱文件夹', () => {
    const url = new URL(OUTLOOK_INBOX_DELTA_URL);
    expect(url.pathname).toBe('/v1.0/me/mailFolders/inbox/messages/delta');
    expect(url.searchParams.get('$select')).toBe('id,receivedDateTime,hasAttachments');
    expect(isLegacyFullMailboxDeltaLink(OUTLOOK_INBOX_DELTA_URL)).toBe(false);
    expect(isLegacyFullMailboxDeltaLink('https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=old')).toBe(
      true,
    );
  });

  it('旧的 /me/messages/delta 全文件夹游标视为失效，回退收件箱全量', async () => {
    const inboxDelta = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=new';
    const requests: OutlookDeltaRequest[] = [];
    const api: OutlookApi = {
      getDelta(request): Promise<OutlookDeltaPage> {
        requests.push(request);
        if (request.deltaLink) return Promise.resolve({ messageIds: [], deltaLink: request.deltaLink });
        return Promise.resolve({ messageIds: ['m1'], deltaLink: inboxDelta });
      },
      getRaw(): Promise<Buffer> {
        return Promise.resolve(makeSimpleMail({ messageId: 'm-1@example.com', subject: '收件箱邮件', text: '正文' }));
      },
    };
    const provider = createOutlookProvider(api);
    const ingest = async (): Promise<{ status: 'added' }> => ({ status: 'added' });

    const legacyLink = 'https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=legacy';
    const first = await provider.sync({
      account: {} as never,
      cursor: { deltaLink: legacyLink },
      ctx: {} as never,
      ingest,
    });
    expect(first.mode).toBe('full');
    expect(first.reset).toBe('delta_scope_changed');
    expect(first.added).toBe(1);
    expect(first.cursor).toEqual({ deltaLink: inboxDelta });
    expect(requests[0]).toEqual({});
    expect(requests.some((request) => request.deltaLink === legacyLink)).toBe(false);

    // 新的收件箱 deltaLink 正常走增量
    requests.length = 0;
    const second = await provider.sync({
      account: {} as never,
      cursor: { deltaLink: inboxDelta },
      ctx: {} as never,
      ingest,
    });
    expect(second.mode).toBe('incremental');
    expect(second.reset).toBeUndefined();
    expect(requests[0]).toEqual({ deltaLink: inboxDelta });
  });

  it('QQ(IMAP) 只读打开 INBOX，不打开其它文件夹', async () => {
    const env = makeMailTestEnv((testEnv) => [
      {
        id: 'imap-inbox',
        provider: 'imap',
        address: '10001@qq.com',
        secretRef: { type: 'file', path: join(testEnv.home, 'tokens', 'imap-inbox.auth') },
        imap: { host: 'imap.qq.com', port: 993, secure: true, user: '10001@qq.com' },
        rateLimit: { minIntervalMs: 0, maxIntervalMs: 0, maxRetries: 0 },
      },
    ]);
    envs.push(env);
    const authPath = join(env.env.home, 'tokens', 'imap-inbox.auth');
    mkdirSync(dirname(authPath), { recursive: true });
    writeFileSync(authPath, 'fake-auth-code\n', 'utf8');

    const api = new RealImapApi(env.ctx, env.ctx.config.accounts[0]!);
    const state = await api.state();
    expect(state).toEqual({ uidvalidity: 7, uidnext: 3 });
    expect(imapMock.connected).toBe(1);
    expect(imapMock.openCalls).toEqual([{ path: 'INBOX', options: { readOnly: true } }]);
    await api.close();
  });
});
