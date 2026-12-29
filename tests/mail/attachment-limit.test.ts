// 附件大小上限：超过 sync.maxAttachmentMB 的附件在写入过程中停止并删除部分文件，正文照常归档并计数。
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { archiveRawMessage } from '../../src/mail/archive.js';
import { MailIndex } from '../../src/mail/index-db.js';
import { resetMailMetrics, mailMetrics } from '../../src/mail/metrics.js';
import { clearProviderOverrides, setProviderOverride } from '../../src/mail/providers/index.js';
import { registerMailTools } from '../../src/tools/mail.js';
import type { ToolCtx } from '../../src/tools/types.js';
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

function account(testEnv: { home: string }, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'gmail-acc',
    provider: 'gmail',
    address: 'me@example.com',
    secretRef: { type: 'file', path: join(testEnv.home, 'tokens', 'gmail-acc.json') },
    oauth: { clientId: 'dummy-client-id' },
    ...extra,
  };
}

describe('附件大小上限（sync.maxAttachmentMB）', () => {
  const envs: MailTestEnv[] = [];

  afterEach(() => {
    clearProviderOverrides();
    resetMailMetrics();
    for (const env of envs.splice(0)) env.cleanup();
  });

  it('超限附件跳过且无残留文件，未超限正常落盘；主题正文照常归档，计数进入单封与同步汇总', async () => {
    const env = makeMailTestEnv((testEnv) => [account(testEnv, { sync: { maxAttachmentMB: 0.001 } })]);
    envs.push(env);
    const limitBytes = 0.001 * 1024 * 1024;
    const smallContent = Buffer.alloc(100, 's');
    const atLimitContent = Buffer.alloc(Math.floor(limitBytes), 'a');
    const overLimitContent = Buffer.alloc(Math.floor(limitBytes) + 1, 'b');
    const provider = new FakeMailProvider('gmail', [
      {
        providerId: 'att-m1',
        raw: makeSimpleMail({
          messageId: 'att-m1@example.com',
          subject: '混合附件邮件',
          text: '混合附件正文内容',
          attachments: [
            { filename: '小附件.bin', content: smallContent, filenameStyle: 'rfc2047-utf8' },
            { filename: '超大附件.bin', content: overLimitContent, filenameStyle: 'rfc2047-utf8' },
          ],
        }),
      },
      {
        providerId: 'att-m2',
        raw: makeSimpleMail({
          messageId: 'att-m2@example.com',
          subject: '只有超大附件',
          text: '超大附件邮件正文照常归档',
          attachments: [{ filename: '唯一大附件.bin', content: Buffer.alloc(64 * 1024, 'x'), filenameStyle: 'rfc2047-utf8' }],
        }),
      },
      {
        providerId: 'att-m3',
        raw: makeSimpleMail({
          messageId: 'att-m3@example.com',
          subject: '边界附件',
          text: '边界附件正文',
          attachments: [
            { filename: '刚好等于上限.bin', content: atLimitContent, filenameStyle: 'rfc2047-utf8' },
          ],
        }),
      },
    ]);
    setProviderOverride('gmail-acc', provider);

    const sync = await callTool(env.ctx, 'mail_sync', {});
    expect(sync.isError).toBeUndefined();
    expect(sync.json.added).toBe(3);
    expect(sync.json.skippedAttachments).toBe(2);
    expect(sync.json.accounts[0].skippedAttachments).toBe(2);
    expect(sync.text).not.toContain('bbbbbbbb');
    expect(sync.text).not.toContain('xxxxxxxx');

    // 单封结果（直接调用归档器）也带 skippedAttachments
    const directIndex = MailIndex.open(env.dbPath);
    let directResult: Awaited<ReturnType<typeof archiveRawMessage>>;
    try {
      directResult = await archiveRawMessage({
        ctx: env.ctx,
        index: directIndex,
        account: 'gmail-acc',
        provider: 'gmail',
        providerId: 'att-direct',
        raw: makeSimpleMail({
          messageId: 'att-direct@example.com',
          subject: '单独大附件',
          text: '单封结果正文',
          attachments: [{ filename: '大.bin', content: Buffer.alloc(4096, 'd'), filenameStyle: 'rfc2047-utf8' }],
        }),
      });
    } finally {
      directIndex.close();
    }
    expect(directResult.status).toBe('added');
    expect(directResult.skippedAttachments).toBe(1);

    // 落盘内容：正文全部存在；小附件与刚好等于上限的附件保存，超限附件没有任何残留文件
    const allFiles = listFiles(env.mailRoot);
    const relFiles = allFiles.map((file) => file.slice(env.mailRoot.length + 1).replace(/\\/g, '/'));
    expect(relFiles.some((file) => file.includes('小附件.bin'))).toBe(true);
    expect(relFiles.some((file) => file.includes('刚好等于上限.bin'))).toBe(true);
    expect(relFiles.some((file) => file.includes('超大附件.bin'))).toBe(false);
    expect(relFiles.some((file) => file.includes('唯一大附件.bin'))).toBe(false);
    expect(relFiles.some((file) => file.includes('大.bin'))).toBe(false);

    const m1Body = join(env.mailRoot, 'gmail-acc', '2026-01', 'att-m1@example.com.md');
    const m2Body = join(env.mailRoot, 'gmail-acc', '2026-01', 'att-m2@example.com.md');
    const m3Body = join(env.mailRoot, 'gmail-acc', '2026-01', 'att-m3@example.com.md');
    expect(existsSync(m1Body)).toBe(true);
    expect(existsSync(m2Body)).toBe(true);
    expect(existsSync(m3Body)).toBe(true);
    const m1Text = readFileSync(m1Body, 'utf8');
    expect(m1Text).toContain('混合附件正文内容');
    expect(m1Text).toContain('小附件.bin');
    expect(m1Text).not.toContain('超大附件.bin');
    const m2Text = readFileSync(m2Body, 'utf8');
    expect(m2Text).toContain('超大附件邮件正文照常归档');
    expect(m2Text).toContain('附件数：0');
    // 只有超大附件的邮件不留下空的附件目录
    expect(existsSync(join(env.mailRoot, 'gmail-acc', '2026-01', 'att', 'att-m2@example.com'))).toBe(false);

    const smallPath = allFiles.find((file) => file.endsWith('小附件.bin'))!;
    expect(statSync(smallPath).size).toBe(smallContent.length);
    const boundaryPath = allFiles.find((file) => file.endsWith('刚好等于上限.bin'))!;
    expect(statSync(boundaryPath).size).toBe(atLimitContent.length);

    // 索引记录只列实际落盘的附件
    const index = MailIndex.open(env.dbPath);
    try {
      expect(index.getRecord('att-m1@example.com')?.attachments).toHaveLength(1);
      expect(index.getRecord('att-m2@example.com')?.attachments).toEqual([]);
      expect(index.getRecord('att-m2@example.com')?.attDir).toBeNull();
      expect(index.getRecord('att-m3@example.com')?.attachments).toHaveLength(1);
    } finally {
      index.close();
    }

    // 正文仍可通过 mail_search 命中
    const search = await callTool(env.ctx, 'mail_search', { query: '超大附件邮件正文' });
    expect(search.json.total).toBe(1);
    expect(search.json.hits[0].id).toBe('att-m2@example.com');
  });

  it('未配置 sync.maxAttachmentMB 时不限制，大附件完整落盘且 skippedAttachments 为 0', async () => {
    const env = makeMailTestEnv((testEnv) => [account(testEnv)]);
    envs.push(env);
    const big = Buffer.alloc(300 * 1024, 'z');
    const provider = new FakeMailProvider('gmail', [
      {
        providerId: 'no-limit-1',
        raw: makeSimpleMail({
          messageId: 'no-limit@example.com',
          subject: '未限制附件',
          text: '未限制正文',
          attachments: [{ filename: '大附件.bin', content: big, filenameStyle: 'rfc2047-utf8' }],
        }),
      },
    ]);
    setProviderOverride('gmail-acc', provider);

    const sync = await callTool(env.ctx, 'mail_sync', {});
    expect(sync.isError).toBeUndefined();
    expect(sync.json.added).toBe(1);
    expect(sync.json.skippedAttachments).toBe(0);
    expect(sync.json.accounts[0].skippedAttachments).toBe(0);

    const files = listFiles(env.mailRoot);
    const saved = files.find((file) => file.endsWith('大附件.bin'));
    expect(saved).toBeDefined();
    expect(statSync(saved!).size).toBe(big.length);
    const record = (() => {
      const index = MailIndex.open(env.dbPath);
      try {
        return index.getRecord('no-limit@example.com');
      } finally {
        index.close();
      }
    })();
    expect(record?.attachments).toHaveLength(1);
    expect(mailMetrics.attachmentBytesWritten).toBe(big.length);
  });
});
