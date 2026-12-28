// mail_delete 按条件批量删除本地归档（预览 / 账号 + 日期 / 超过 200 条 / 互斥校验）与 mail_list 说明。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MailIndex } from '../../src/mail/index-db.js';
import { clearProviderOverrides, setProviderOverride } from '../../src/mail/providers/index.js';
import { registerMailTools } from '../../src/tools/mail.js';
import type { ToolCtx } from '../../src/tools/types.js';
import { FakeMailProvider, makeMailTestEnv, type MailTestEnv } from './fixtures.js';

async function callTool(
  ctx: ToolCtx,
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; json: Record<string, any>; isError?: boolean }> {
  const tool = registerMailTools(ctx).find((item) => item.name === name);
  if (!tool) throw new Error(`工具未注册：${name}`);
  const result = await tool.handler(args);
  const text = result.content[0]?.text ?? '';
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text) as Record<string, any>;
  } catch {
    json = {};
  }
  return { text, json, isError: result.isError };
}

function seedRecord(
  env: MailTestEnv,
  index: MailIndex,
  options: { msgid: string; account: string; date: string; withAttachment?: boolean },
): { bodyPath: string; attPath: string | null } {
  const month = options.date.slice(0, 7);
  const relPath = `${options.account}/${month}/${options.msgid}.md`;
  const bodyPath = join(env.mailRoot, relPath);
  mkdirSync(join(bodyPath, '..'), { recursive: true });
  writeFileSync(bodyPath, `# ${options.msgid}\n\n正文 ${options.msgid}\n`, 'utf8');
  let attachments: string[] = [];
  let attDir: string | null = null;
  let attPath: string | null = null;
  if (options.withAttachment) {
    attDir = `${options.account}/${month}/att/${options.msgid}`;
    attachments = [`${attDir}/附件.txt`];
    attPath = join(env.mailRoot, attachments[0]!);
    mkdirSync(join(attPath, '..'), { recursive: true });
    writeFileSync(attPath, '附件内容', 'utf8');
  }
  index.insertRecord(
    {
      msgid: options.msgid,
      account: options.account,
      provider: 'gmail',
      date: options.date,
      from: 'sender@example.com',
      to: 'me@example.com',
      subject: options.msgid,
      attachments,
      attDir,
      relPath,
      size: 16,
      createdAt: options.date,
    },
    '正文',
  );
  return { bodyPath, attPath };
}

describe('mail_delete 按账号与日期批量删除本地归档', () => {
  const envs: MailTestEnv[] = [];

  afterEach(() => {
    clearProviderOverrides();
    for (const env of envs.splice(0)) env.cleanup();
  });

  function setup(): { env: MailTestEnv; provider: FakeMailProvider } {
    const env = makeMailTestEnv((testEnv) => [
      {
        id: 'acc-a',
        provider: 'gmail',
        secretRef: { type: 'file', path: join(testEnv.home, 'tokens', 'acc-a.json') },
      },
      {
        id: 'acc-b',
        provider: 'gmail',
        secretRef: { type: 'file', path: join(testEnv.home, 'tokens', 'acc-b.json') },
      },
    ]);
    envs.push(env);
    const provider = new FakeMailProvider('gmail', []);
    setProviderOverride('acc-a', provider);
    return { env, provider };
  }

  it('mail_list 说明写清 since / until 只过滤本地已归档索引，不会去邮箱取邮件', () => {
    const { env } = setup();
    const listTool = registerMailTools(env.ctx).find((item) => item.name === 'mail_list');
    expect(listTool?.description).toContain('只过滤本地已归档的索引，不会去邮箱取邮件');
  });

  it('preview 不删任何文件；按账号 + before 删除只动本地，映射与文件一并清理，不影响邮箱原件', async () => {
    const { env, provider } = setup();
    const index = MailIndex.open(env.dbPath);
    let docA1: { bodyPath: string; attPath: string | null };
    try {
      docA1 = seedRecord(env, index, {
        msgid: 'a-old-with-att@example.com',
        account: 'acc-a',
        date: '2026-01-01T08:00:00.000Z',
        withAttachment: true,
      });
      seedRecord(env, index, { msgid: 'a-old2@example.com', account: 'acc-a', date: '2026-01-05T23:59:59.000Z' });
      seedRecord(env, index, { msgid: 'a-new@example.com', account: 'acc-a', date: '2026-01-06T00:00:00.000Z' });
      seedRecord(env, index, { msgid: 'b-old@example.com', account: 'acc-b', date: '2026-01-02T00:00:00.000Z' });
      index.addRef('acc-a', 'remote-old-1', 'a-old-with-att@example.com');
      index.addRef('acc-a', 'remote-old-2', 'a-old2@example.com');
      index.addRef('acc-a', 'remote-new', 'a-new@example.com');
    } finally {
      index.close();
    }

    const preview = await callTool(env.ctx, 'mail_delete', {
      account: 'acc-a',
      before: '2026-01-06',
      preview: true,
    });
    expect(preview.isError).toBeUndefined();
    expect(preview.json.preview).toBe(true);
    expect(preview.json.matched).toBe(2);
    expect(preview.json.samples).toEqual([
      { msgid: 'a-old-with-att@example.com', date: '2026-01-01T08:00:00.000Z' },
      { msgid: 'a-old2@example.com', date: '2026-01-05T23:59:59.000Z' },
    ]);
    expect(preview.json.remote_untouched).toBe(true);
    expect(existsSync(docA1.bodyPath)).toBe(true);
    expect(existsSync(docA1.attPath!)).toBe(true);
    expect(provider.state.syncCalls).toBe(0);
    expect(provider.state.fetchCalls).toBe(0);

    const indexAfterPreview = MailIndex.open(env.dbPath);
    try {
      expect(indexAfterPreview.countByAccount('acc-a')).toBe(3);
      expect(indexAfterPreview.hasRef('acc-a', 'remote-old-1')).toBe(true);
    } finally {
      indexAfterPreview.close();
    }

    const removed = await callTool(env.ctx, 'mail_delete', { account: 'acc-a', before: '2026-01-06' });
    expect(removed.isError).toBeUndefined();
    expect(removed.json.deleted).toBe(2);
    expect(removed.json.matched).toBe(2);
    expect(removed.json.not_found_count).toBe(0);
    expect(removed.json.failed_count).toBe(0);
    expect(removed.json.files_removed).toBe(3); // 两份正文 + 一个附件
    expect(removed.json.remote_untouched).toBe(true);
    expect(removed.json.note).toContain('不影响邮箱原件');
    expect(removed.json.untrusted_notice).toContain('不可信');
    expect(existsSync(docA1.bodyPath)).toBe(false);
    expect(existsSync(docA1.attPath!)).toBe(false);
    expect(provider.state.syncCalls).toBe(0);
    expect(provider.state.fetchCalls).toBe(0);

    const indexAfter = MailIndex.open(env.dbPath);
    try {
      expect(indexAfter.getRecord('a-old-with-att@example.com')).toBeNull();
      expect(indexAfter.getRecord('a-old2@example.com')).toBeNull();
      expect(indexAfter.getRecord('a-new@example.com')).not.toBeNull();
      expect(indexAfter.getRecord('b-old@example.com')).not.toBeNull();
      expect(indexAfter.countByAccount('acc-a')).toBe(1);
      expect(indexAfter.countByAccount('acc-b')).toBe(1);
      expect(indexAfter.countFtsRows()).toBe(2);
      expect(indexAfter.hasRef('acc-a', 'remote-old-1')).toBe(false);
      expect(indexAfter.hasRef('acc-a', 'remote-old-2')).toBe(false);
      expect(indexAfter.hasRef('acc-a', 'remote-new')).toBe(true);
    } finally {
      indexAfter.close();
    }

    const audit = readFileSync(join(env.env.home, 'audit.log'), 'utf8');
    expect(audit).toContain('"action":"mail_delete"');
    expect(audit).toContain('"result":"preview"');
    expect(audit).toContain('"result":"deleted"');
  });

  it('不指定 account 时按 before 删除全部账号；预览样例最多 10 条', async () => {
    const { env } = setup();
    const index = MailIndex.open(env.dbPath);
    try {
      for (let i = 0; i < 14; i += 1) {
        seedRecord(env, index, {
          msgid: `all-old-${String(i).padStart(2, '0')}@example.com`,
          account: i % 2 === 0 ? 'acc-a' : 'acc-b',
          date: `2026-01-${String((i % 9) + 1).padStart(2, '0')}T00:00:00.000Z`,
        });
      }
      seedRecord(env, index, {
        msgid: 'all-new@example.com',
        account: 'acc-a',
        date: '2026-02-01T00:00:00.000Z',
      });
    } finally {
      index.close();
    }

    const preview = await callTool(env.ctx, 'mail_delete', { before: '2026-02-01', preview: true });
    expect(preview.json.matched).toBe(14);
    expect(preview.json.samples).toHaveLength(10);
    expect(preview.json.before).toBe('2026-02-01');
    const deleted = await callTool(env.ctx, 'mail_delete', { before: '2026-02-01' });
    expect(deleted.json.deleted).toBe(14);
    const list = await callTool(env.ctx, 'mail_list', {});
    expect(list.json.total).toBe(1);
    expect(list.json.entries[0].id).toBe('all-new@example.com');
  });

  it('超过 200 条的匹配能一次按条件全部删完', async () => {
    const { env } = setup();
    const total = 205;
    const index = MailIndex.open(env.dbPath);
    try {
      for (let i = 0; i < total; i += 1) {
        seedRecord(env, index, {
          msgid: `bulk-${String(i).padStart(3, '0')}@example.com`,
          account: 'acc-a',
          date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
        });
      }
      seedRecord(env, index, {
        msgid: 'bulk-keep@example.com',
        account: 'acc-a',
        date: '2026-03-01T00:00:00.000Z',
      });
    } finally {
      index.close();
    }

    const result = await callTool(env.ctx, 'mail_delete', { account: 'acc-a', before: '2026-02-01' });
    expect(result.isError).toBeUndefined();
    expect(result.json.deleted).toBe(total);
    expect(result.json.matched).toBe(total);
    expect(result.json.failed_count).toBe(0);
    const list = await callTool(env.ctx, 'mail_list', {});
    expect(list.json.total).toBe(1);
    expect(list.json.entries[0].id).toBe('bulk-keep@example.com');
  }, 120_000);

  it('入参校验：两种用法互斥、都不给或 before 非法都报中文错误；ids 仍保留 200 上限', async () => {
    const { env } = setup();
    const both = await callTool(env.ctx, 'mail_delete', { ids: ['x'], before: '2026-01-01' });
    expect(both.isError).toBe(true);
    expect(both.text).toContain('只能二选一');
    const bothAccount = await callTool(env.ctx, 'mail_delete', { ids: ['x'], account: 'acc-a' });
    expect(bothAccount.isError).toBe(true);
    expect(bothAccount.text).toContain('只能二选一');

    const neither = await callTool(env.ctx, 'mail_delete', {});
    expect(neither.isError).toBe(true);
    expect(neither.text).toContain('请提供 ids');

    const noBefore = await callTool(env.ctx, 'mail_delete', { account: 'acc-a' });
    expect(noBefore.isError).toBe(true);
    expect(noBefore.text).toContain('before');

    const badDate = await callTool(env.ctx, 'mail_delete', { before: '2026-02-30' });
    expect(badDate.isError).toBe(true);
    expect(badDate.text).toContain('before');

    const badFormat = await callTool(env.ctx, 'mail_delete', { before: '2026/01/01' });
    expect(badFormat.isError).toBe(true);
    expect(badFormat.text).toContain('before');

    const badPreview = await callTool(env.ctx, 'mail_delete', { before: '2026-01-01', preview: 'yes' });
    expect(badPreview.isError).toBe(true);
    expect(badPreview.text).toContain('preview');

    const tooManyIds = await callTool(env.ctx, 'mail_delete', {
      ids: Array.from({ length: 201 }, (_, i) => `id-${i}`),
    });
    expect(tooManyIds.isError).toBe(true);
    expect(tooManyIds.text).toContain('200');
  });
});
