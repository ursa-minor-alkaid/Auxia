// 入库日期回退链（邮件头 Date → 服务器收到时间 → 当前时间）与裸 GBK 主题兜底。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import iconv from 'iconv-lite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { archiveRawMessage } from '../../src/mail/archive.js';
import { MailIndex } from '../../src/mail/index-db.js';
import { decodeSubjectFallback } from '../../src/mail/mime.js';
import { HttpGmailApi, createGmailProvider, type GmailApi } from '../../src/mail/providers/gmail.js';
import { HttpOutlookApi, createOutlookProvider, type OutlookApi } from '../../src/mail/providers/outlook.js';
import { createImapProvider, type ImapApi, type ImapFetchedMessage } from '../../src/mail/providers/imap.js';
import { clearProviderOverrides, setProviderOverride } from '../../src/mail/providers/index.js';
import { registerMailTools } from '../../src/tools/mail.js';
import type { ToolCtx } from '../../src/tools/types.js';
import { makeMailTestEnv, makeRawMail, withArchiveMode, type MailTestEnv } from './fixtures.js';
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

interface RawMailSpec {
  subjectRaw?: Buffer;
  subjectText?: string;
  date?: string | null;
  messageId?: string;
}

/** 构造可省略 / 自定义 Date 头、可写入裸字节主题的原始邮件。 */
function buildRaw(spec: RawMailSpec = {}): Buffer {
  const parts: Buffer[] = [Buffer.from('From: sender@example.com\r\nTo: recipient@example.com\r\n', 'latin1')];
  const subjectBytes = spec.subjectRaw ?? Buffer.from(spec.subjectText ?? '测试主题', 'utf8');
  parts.push(Buffer.concat([Buffer.from('Subject: ', 'latin1'), subjectBytes, Buffer.from('\r\n', 'latin1')]));
  if (spec.date !== null) {
    parts.push(Buffer.from(`Date: ${spec.date ?? 'Mon, 05 Jan 2026 08:00:00 +0800'}\r\n`, 'latin1'));
  }
  parts.push(
    Buffer.from(
      `Message-ID: <${spec.messageId ?? 'date-test@example.com'}>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\nbody text\r\n`,
      'latin1',
    ),
  );
  return Buffer.concat(parts);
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

function outlookAccount(env: TestEnv, id: string): Record<string, unknown> {
  return {
    id,
    provider: 'outlook',
    address: 'me@outlook.com',
    secretRef: { type: 'file', path: join(env.home, 'tokens', `${id}.json`) },
    oauth: { clientId: 'dummy-client-id' },
  };
}

describe('入库日期回退链与主题乱码兜底', () => {
  const envs: MailTestEnv[] = [];
  afterEach(() => {
    clearProviderOverrides();
    vi.unstubAllGlobals();
    for (const env of envs.splice(0)) env.cleanup();
  });

  async function archiveOne(
    raw: Buffer,
    options: { internalDate?: string; account?: string } = {},
  ): Promise<{ env: MailTestEnv; record: NonNullable<ReturnType<MailIndex['getRecord']>>; md: string }> {
    const env = makeMailTestEnv([]);
    envs.push(env);
    const index = MailIndex.open(env.dbPath);
    try {
      const result = await archiveRawMessage({
        ctx: env.ctx,
        index,
        account: options.account ?? 'acc-date',
        provider: 'imap',
        providerId: 'uid-1',
        raw,
        ...(options.internalDate !== undefined ? { internalDate: options.internalDate } : {}),
      });
      expect(result.status).toBe('added');
      const record = index.getRecord(result.msgid!);
      expect(record).not.toBeNull();
      const md = readFileSync(join(env.mailRoot, result.relPath!), 'utf8');
      return { env, record: record!, md };
    } finally {
      index.close();
    }
  }

  it('日期回退：无 Date 头或 Date 非法时用服务器收到时间，两者都没有才用当前时间', async () => {
    const serverDate = '2025-03-04T05:06:07.000Z';

    const noDate = await archiveOne(buildRaw({ date: null, messageId: 'no-date@example.com' }), {
      internalDate: serverDate,
    });
    expect(noDate.record.date).toBe(serverDate);
    expect(noDate.record.relPath).toContain('2025-03');

    const badDate = await archiveOne(buildRaw({ date: 'not a valid date', messageId: 'bad-date@example.com' }), {
      internalDate: serverDate,
    });
    expect(badDate.record.date).toBe(serverDate);

    const before = Date.now();
    const neither = await archiveOne(buildRaw({ date: null, messageId: 'neither-date@example.com' }));
    const archivedAt = new Date(neither.record.date).getTime();
    expect(archivedAt).toBeGreaterThanOrEqual(before - 1000);
    expect(archivedAt).toBeLessThanOrEqual(Date.now() + 1000);

    // 邮件头 Date 有效时优先于服务器收到时间
    const validHeader = await archiveOne(buildRaw({ messageId: 'valid-date@example.com' }), {
      internalDate: serverDate,
    });
    expect(validHeader.record.date).toBe('2026-01-05T00:00:00.000Z');
  });

  it('Gmail 内部时间被采用（provider 与 HTTP getRaw 解析 internalDate）', async () => {
    const env = makeMailTestEnv((testEnv) => [gmailAccount(testEnv, 'gmail-date')]);
    envs.push(env);
    const raw = buildRaw({ date: null, messageId: 'gmail-internal@example.com' });
    const api: GmailApi = {
      getProfile: async () => ({ historyId: '1' }),
      listHistory: async () => ({ messageIds: [], lastHistoryId: '1' }),
      listMessageIds: async () => ['g1'],
      getRaw: async () => ({ raw, internalDate: '2025-02-03T04:05:06.000Z' }),
    };
    setProviderOverride('gmail-date', createGmailProvider(api));
    const synced = await callTool(env.ctx, 'mail_sync', {});
    expect(synced.json.added).toBe(1);

    const index = MailIndex.open(env.dbPath);
    try {
      expect(index.getRecord('gmail-internal@example.com')?.date).toBe('2025-02-03T04:05:06.000Z');
    } finally {
      index.close();
    }

    // HTTP 层：从同一响应取 epoch 毫秒字符串 internalDate；字段不存在时不传
    const httpEnv = makeMailTestEnv((testEnv) => [gmailAccount(testEnv, 'gmail-http-date')]);
    envs.push(httpEnv);
    const tokenPath = join(httpEnv.env.home, 'tokens', 'gmail-http-date.json');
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
    const body = Buffer.from('Subject: x\r\n\r\nbody\r\n', 'latin1');
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      json: async () => ({ raw: body.toString('base64url'), internalDate: '1735689600000' }),
    }));
    const httpApi = new HttpGmailApi(httpEnv.ctx, httpEnv.ctx.config.accounts[0]!);
    const fetched = await httpApi.getRaw('g1');
    expect(fetched.raw.equals(body)).toBe(true);
    expect(fetched.internalDate).toBe('2025-01-01T00:00:00.000Z');

    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      json: async () => ({ raw: body.toString('base64url') }),
    }));
    const noInternal = await httpApi.getRaw('g2');
    expect(noInternal.raw.equals(body)).toBe(true);
    expect('internalDate' in noInternal).toBe(false);
  });

  it('Outlook 内部时间被采用（provider 与 HTTP getDelta 带回 receivedDateTime）', async () => {
    const env = makeMailTestEnv((testEnv) => [outlookAccount(testEnv, 'outlook-date')]);
    envs.push(env);
    const raw = buildRaw({ date: null, messageId: 'outlook-internal@example.com' });
    const api: OutlookApi = {
      getDelta: async () => ({
        messageIds: ['o1'],
        receivedDateTime: { o1: '2025-04-05T06:07:08.000Z' },
        deltaLink: 'delta-date',
      }),
      getRaw: async () => raw,
    };
    setProviderOverride('outlook-date', createOutlookProvider(api));
    // 该用例验证 receivedDateTime 透传，2025 年样本需要关闭默认 105 天窗口
    const synced = await callTool(env.ctx, 'mail_sync', { lookbackDays: 0 });
    expect(synced.json.added).toBe(1);

    const index = MailIndex.open(env.dbPath);
    try {
      expect(index.getRecord('outlook-internal@example.com')?.date).toBe('2025-04-05T06:07:08.000Z');
    } finally {
      index.close();
    }

    const httpEnv = makeMailTestEnv((testEnv) => [outlookAccount(testEnv, 'outlook-http-date')]);
    envs.push(httpEnv);
    const tokenPath = join(httpEnv.env.home, 'tokens', 'outlook-http-date.json');
    mkdirSync(dirname(tokenPath), { recursive: true });
    writeFileSync(tokenPath, '{}', 'utf8');
    const httpApi = new HttpOutlookApi(httpEnv.ctx, httpEnv.ctx.config.accounts[0]!);
    (httpApi as unknown as { pca: unknown }).pca = {
      getAllAccounts: async () => [{ homeAccountId: 'home' }],
      acquireTokenSilent: async () => ({ accessToken: 'fake-access-token' }),
    };
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        value: [
          { id: 'keep-1', receivedDateTime: '2025-04-05T06:07:08Z' },
          { id: 'keep-2' },
          { id: 'removed-3', receivedDateTime: '2025-01-01T00:00:00Z', '@removed': { reason: 'deleted' } },
        ],
        '@odata.deltaLink':
          'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=next',
      }),
    }));
    const page = await httpApi.getDelta({});
    expect(page.messageIds).toEqual(['keep-1', 'keep-2']);
    expect(page.receivedDateTime).toEqual({ 'keep-1': '2025-04-05T06:07:08Z' });
  });

  it('IMAP fetchMany 返回的服务器收到时间被采用', async () => {
    const env = makeMailTestEnv((testEnv) => [imapAccount(testEnv, 'imap-date')]);
    envs.push(env);
    const api: ImapApi = {
      state: async () => ({ uidvalidity: 7, uidnext: 2 }),
      listUidsSince: async () => [1],
      searchUids: async () => [1],
      fetchMany: async (uids): Promise<ImapFetchedMessage[]> =>
        uids.map((uid) => ({
          uid,
          raw: buildRaw({ date: null, messageId: 'imap-internal@example.com' }),
          internalDate: '2025-06-07T08:09:10.000Z',
        })),
      fetchRaw: async () => buildRaw({ date: null, messageId: 'imap-internal@example.com' }),
      close: async () => undefined,
    };
    setProviderOverride('imap-date', createImapProvider(api));
    const synced = await callTool(env.ctx, 'mail_sync', {});
    expect(synced.json.added).toBe(1);

    const index = MailIndex.open(env.dbPath);
    try {
      expect(index.getRecord('imap-internal@example.com')?.date).toBe('2025-06-07T08:09:10.000Z');
    } finally {
      index.close();
    }
  });

  it('主题兜底：裸 GBK 字节解码为正确中文且不含 U+FFFD；正常 UTF-8 与编码词主题不变', async () => {
    const rawGbk = buildRaw({
      subjectRaw: iconv.encode('微信收到的消息', 'gbk'),
      messageId: 'gbk-raw-subject@example.com',
    });
    const gbk = await archiveOne(rawGbk, { account: 'acc-gbk-raw' });
    expect(gbk.record.subject).toBe('微信收到的消息');
    expect(gbk.record.subject).not.toContain('\uFFFD');
    expect(gbk.md).toContain('# 微信收到的消息');
    expect(gbk.md).not.toContain('\uFFFD');

    const rawUtf8 = buildRaw({
      subjectRaw: Buffer.from('正常中文主题', 'utf8'),
      messageId: 'utf8-raw-subject@example.com',
    });
    const utf8 = await archiveOne(rawUtf8, { account: 'acc-utf8-raw' });
    expect(utf8.record.subject).toBe('正常中文主题');

    const rawEncodedWord = makeRawMail({
      messageId: 'encoded-word-subject@example.com',
      subject: '季度报销通知',
      subjectCharset: 'GBK',
      text: '正文',
    });
    const encoded = await archiveOne(rawEncodedWord, { account: 'acc-encoded-word' });
    expect(encoded.record.subject).toBe('季度报销通知');
    expect(encoded.record.subject).not.toContain('\uFFFD');

    // decodeSubjectFallback 直接用例
    const gbBytes = iconv.encode('微信收到的消息', 'gbk');
    expect(decodeSubjectFallback(gbBytes, 'η������')).toBe('微信收到的消息');
    expect(decodeSubjectFallback(gbBytes, '微信收到的消息')).toBe('微信收到的消息');
    const asciiEncodedWord = Buffer.from('=?GBK?B?YWJj?=', 'ascii');
    expect(decodeSubjectFallback(asciiEncodedWord, 'bad\uFFFD')).toBe('bad\uFFFD');
  });
});
