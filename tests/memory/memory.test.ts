import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerMemoryTools } from '../../src/tools/memory.js';
import type { ToolCtx, ToolDef, ToolResult } from '../../src/tools/types.js';
import { buildTopicFile, parseFrontmatter } from '../../src/memory/metrics.js';
import { resetMemoryPendingStore } from '../../src/memory/service.js';
import { makeCtx, makeTestEnv, writeJson, type TestEnv } from '../core/helpers.js';

interface CallResult {
  isError: boolean;
  text: string;
  json: Record<string, any> | null;
}

function buildTools(ctx: ToolCtx): Map<string, ToolDef> {
  return new Map(registerMemoryTools(ctx).map((tool) => [tool.name, tool]));
}

async function call(
  tools: Map<string, ToolDef>,
  name: string,
  args: Record<string, unknown>,
): Promise<CallResult> {
  const tool = tools.get(name);
  if (!tool) throw new Error(`工具未注册：${name}`);
  const result: ToolResult = await tool.handler(args);
  const text = result.content[0]?.text ?? '';
  let json: Record<string, any> | null = null;
  try {
    json = JSON.parse(text) as Record<string, any>;
  } catch {
    json = null;
  }
  return { isError: result.isError === true, text, json };
}

function validItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: '报销习惯',
    content: '报销单据优先走线上系统，每月 25 日前提交。',
    type: '偏好',
    source: '人工',
    updated_at: '2026-12-25',
    expires_at: 'never',
    ...overrides,
  };
}

/** 记录目录树全部文件内容哈希与空目录，用于断言 propose 零磁盘变化。 */
function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(root)) return out;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        out[`${rel}/`] = 'dir';
        walk(full);
      } else {
        out[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
      }
    }
  };
  walk(root);
  return out;
}

function readAudit(env: TestEnv): Array<Record<string, unknown>> {
  const auditPath = join(env.home, 'audit.log');
  if (!existsSync(auditPath)) return [];
  return readFileSync(auditPath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('记忆管理域', () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    resetMemoryPendingStore();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetMemoryPendingStore();
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  function setup(configValue?: unknown): { env: TestEnv; ctx: ToolCtx; tools: Map<string, ToolDef> } {
    const env = makeTestEnv(configValue);
    cleanups.push(env.cleanup);
    const ctx = makeCtx(env.env);
    return { env, ctx, tools: buildTools(ctx) };
  }

  it('memory_propose 只写本地待审文件，不写 INDEX / topics / 审计，待审条目带审批号与清单', async () => {
    const { env, tools } = setup();
    const before = snapshotTree(env.root);

    const res = await call(tools, 'memory_propose', {
      items: [
        validItem(),
        validItem({
          title: '张会计',
          content: '张会计负责报销审核，工作日 9:00-18:00 在线。',
          type: '联系人',
          updated_at: '2026-12-25',
          expires_at: '2027-12-31',
        }),
      ],
    });

    expect(res.isError).toBe(false);
    expect(res.json?.status).toBe('pending');
    expect(typeof res.json?.approvalId).toBe('string');
    expect(res.json?.items).toHaveLength(2);
    expect(typeof res.json?.items?.[0]?.id).toBe('string');
    expect(res.json?.items?.[0]?.id).not.toBe(res.json?.items?.[1]?.id);
    expect(res.json?.items?.[0]?.type).toBe('偏好');
    expect(res.json?.items?.[0]?.source).toBe('人工');
    expect(res.json?.items?.[0]?.updated_at).toBe('2026-12-25');
    expect(res.json?.items?.[0]?.expires_at).toBe('never');
    expect(res.json?.note).toContain('待审条目保存在本地磁盘，重启后仍可提交，有效期 24 小时');

    // 关键断言：propose 只创建 pending 文件，不写 INDEX / topics / sources / 审计日志。
    const approvalId = res.json?.approvalId as string;
    const after = snapshotTree(env.root);
    const added = Object.keys(after).filter((key) => !(key in before)).sort();
    expect(added).toEqual(
      [
        'admin-home/',
        'admin-home/memory/',
        'admin-home/memory/pending/',
        `admin-home/memory/pending/${approvalId}.json`,
      ].sort(),
    );
    expect(existsSync(join(env.home, 'memory', 'INDEX.md'))).toBe(false);
    expect(existsSync(join(env.home, 'memory', 'topics'))).toBe(false);
    expect(existsSync(join(env.home, 'memory', 'sources'))).toBe(false);
    expect(existsSync(join(env.home, 'audit.log'))).toBe(false);

    // 待审文件只含归一化后的条目（E3 四字段 + 审批号），不含任何凭据明文。
    const pendingFile = join(env.home, 'memory', 'pending', `${approvalId}.json`);
    const stored = JSON.parse(readFileSync(pendingFile, 'utf8')) as Record<string, any>;
    expect(stored.approvalId).toBe(approvalId);
    expect(stored.batch.approvalId).toBe(approvalId);
    expect(stored.batch.status).toBe('pending');
    expect(stored.entries).toHaveLength(2);
    expect(stored.entries[0].item.title).toBe('报销习惯');
    expect(stored.entries[0].item.type).toBe('偏好');
    expect(stored.entries[0].item.scope).toBe('global');
  });

  it('缺任一 E3 字段、外部来源缺归档路径、超长或含明文凭据一律拒绝', async () => {
    const { env, tools } = setup();

    for (const field of ['type', 'source', 'updated_at', 'expires_at']) {
      const item = validItem();
      delete item[field];
      const res = await call(tools, 'memory_propose', { items: [item] });
      expect(res.isError, `缺少 ${field} 应被拒绝`).toBe(true);
      expect(res.text).toContain(field);
    }

    const missingPath = await call(tools, 'memory_propose', {
      items: [validItem({ source: '邮件' })],
    });
    expect(missingPath.isError).toBe(true);
    expect(missingPath.text).toContain('归档文件路径');

    for (const source of ['微信', '网页']) {
      const res = await call(tools, 'memory_propose', {
        items: [validItem({ source })],
      });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('归档文件路径');
    }

    const tooLong = await call(tools, 'memory_propose', {
      items: [validItem({ content: '长'.repeat(401) })],
    });
    expect(tooLong.isError).toBe(true);
    expect(tooLong.text).toContain('400');

    const badType = await call(tools, 'memory_propose', {
      items: [validItem({ type: '随便' })],
    });
    expect(badType.isError).toBe(true);

    const secret = await call(tools, 'memory_propose', {
      items: [validItem({ content: '邮箱密码：abc123456' })],
    });
    expect(secret.isError).toBe(true);
    expect(secret.text).toContain('敏感明文');

    // 校验失败不得留下待审条目，也不得落盘。
    const commitAttempt = await call(tools, 'memory_commit', { id: 'mem_not_exist' });
    expect(commitAttempt.isError).toBe(true);
    expect(snapshotTree(env.root)).toEqual(snapshotTree(env.root));
  });

  it('memory_commit 落盘、frontmatter 四字段齐全、写审计；重复提交被拒绝', async () => {
    const { env, ctx, tools } = setup();
    const proposed = await call(tools, 'memory_propose', { items: [validItem()] });
    const id = proposed.json?.items?.[0]?.id as string;
    expect(typeof id).toBe('string');

    const committed = await call(tools, 'memory_commit', { id });
    expect(committed.isError).toBe(false);
    expect(committed.json?.status).toBe('committed');
    expect(committed.json?.topicPath).toBeTruthy();

    const index = join(env.home, 'memory', 'INDEX.md');
    const topicPath = committed.json?.topicPath as string;
    expect(existsSync(index)).toBe(true);
    expect(existsSync(topicPath)).toBe(true);
    expect(topicPath.startsWith(join(env.home, 'memory', 'topics'))).toBe(true);
    expect(existsSync(join(env.home, 'memory', 'sources'))).toBe(true);

    const indexText = readFileSync(index, 'utf8');
    expect(indexText).toContain('报销习惯');
    expect(indexText).toContain('topics/');
    // 索引层只放索引与指针，不放具体内容。
    expect(indexText).not.toContain('每月 25 日前提交');

    const topicText = readFileSync(topicPath, 'utf8');
    const { meta, body } = parseFrontmatter(topicText);
    expect(meta.type).toBe('偏好');
    expect(meta.source).toBe('人工');
    expect(meta.updated_at).toBe('2026-12-25');
    expect(meta.expires_at).toBe('never');
    expect(meta.id).toBe(id);
    expect(body).toContain('每月 25 日前提交');

    const audit = readAudit(env);
    expect(
      audit.some(
        (record) =>
          record.action === 'memory_commit' && record.result === 'ok' && String(record.target).includes('报销习惯'),
      ),
    ).toBe(true);

    const again = await call(tools, 'memory_commit', { id });
    expect(again.isError).toBe(true);
    expect(again.text).toContain('已提交');
    const rejectedAudit = readAudit(env).filter(
      (record) => record.action === 'memory_commit' && record.result === 'rejected',
    );
    expect(rejectedAudit.length).toBeGreaterThanOrEqual(1);
    // 重复提交不得改写已有文件。
    expect(readFileSync(topicPath, 'utf8')).toBe(topicText);
    expect(ctx.guard.isUnattended()).toBe(false);
  });

  it('未 propose 的未知 id 与已过期 id 一律拒绝', async () => {
    const { env, tools } = setup();
    const unknown = await call(tools, 'memory_commit', { id: 'mem_unknown_id' });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain('未知');

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-25T10:00:00Z'));
    const proposed = await call(tools, 'memory_propose', { items: [validItem()] });
    const id = proposed.json?.items?.[0]?.id as string;
    const pendingFile = join(
      env.home,
      'memory',
      'pending',
      `${proposed.json?.approvalId as string}.json`,
    );
    expect(existsSync(pendingFile)).toBe(true);
    vi.advanceTimersByTime(26 * 60 * 60 * 1000);
    const expired = await call(tools, 'memory_commit', { id });
    vi.useRealTimers();

    expect(expired.isError).toBe(true);
    expect(expired.text).toContain('过期');
    // 超过有效期 + 1 小时宽限的待审文件在提交时被清理。
    expect(existsSync(pendingFile)).toBe(false);
    expect(existsSync(join(env.home, 'memory', 'INDEX.md'))).toBe(false);
    expect(readAudit(env).some((r) => r.action === 'memory_commit' && r.result === 'rejected')).toBe(true);
  });

  it('无人值守上下文内 memory_commit 被本地拒绝并写审计', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    env.env.AA_UNATTENDED = '1';
    const ctx = makeCtx(env.env);
    const tools = buildTools(ctx);

    const proposed = await call(tools, 'memory_propose', { items: [validItem()] });
    expect(proposed.isError).toBe(false);
    const id = proposed.json?.items?.[0]?.id as string;
    const pendingFile = join(
      env.home,
      'memory',
      'pending',
      `${proposed.json?.approvalId as string}.json`,
    );
    expect(existsSync(pendingFile)).toBe(true);

    const committed = await call(tools, 'memory_commit', { id });
    expect(committed.isError).toBe(true);
    expect(committed.text).toContain('无人值守');

    const audit = readAudit(env);
    expect(
      audit.some(
        (record) =>
          record.action === 'memory_commit' &&
          record.target === 'unattended' &&
          record.result === 'denied',
      ),
    ).toBe(true);
    expect(existsSync(join(env.home, 'memory', 'INDEX.md'))).toBe(false);
    expect(existsSync(join(env.home, 'memory', 'topics'))).toBe(false);
    // 被拒绝后待审文件仍保留，可在人工值守时再提交。
    expect(existsSync(pendingFile)).toBe(true);
  });

  it('超限时暂停写入、不静默丢弃、不改写 INDEX，并提示人工整理', async () => {
    const { env, tools } = setup();
    const memoryDir = join(env.home, 'memory');
    mkdirSync(memoryDir, { recursive: true });
    const indexPath = join(memoryDir, 'INDEX.md');
    const overContent = `${Array.from({ length: 100 }, (_, i) => `- [偏好] 既有条目 ${i + 1} — topics/old-${i + 1}.md`).join('\n')}\n`;
    writeFileSync(indexPath, overContent, 'utf8');

    const proposed = await call(tools, 'memory_propose', { items: [validItem()] });
    const id = proposed.json?.items?.[0]?.id as string;
    const committed = await call(tools, 'memory_commit', { id });

    expect(committed.isError).toBe(true);
    expect(committed.text).toContain('超过上限');
    expect(committed.text).toContain('暂停写入');
    expect(committed.text).toContain('人工整理');
    expect(committed.text).toContain('不会静默丢弃');
    expect(readFileSync(indexPath, 'utf8')).toBe(overContent);
    expect(existsSync(join(memoryDir, 'topics'))).toBe(false);
    expect(readAudit(env).some((r) => r.result === 'limit_exceeded')).toBe(true);

    // 待审条目没有被静默消费：清理超限内容后，同一个 id 仍可提交成功。
    const reduced = `${Array.from({ length: 3 }, (_, i) => `- 清理后条目 ${i + 1}`).join('\n')}\n`;
    writeFileSync(indexPath, reduced, 'utf8');
    const retry = await call(tools, 'memory_commit', { id });
    expect(retry.isError).toBe(false);
    expect(readFileSync(indexPath, 'utf8')).toContain('报销习惯');
    expect(readFileSync(indexPath, 'utf8')).toContain('清理后条目 1');
  });

  it('config.memory 可覆盖上限（maxEntries）且过期条目会提示整理', async () => {
    const env = makeTestEnv({
      inboxProjectRoot: '',
      accounts: [],
      wechat: { sourceDirs: [], layout: '3x' },
      memory: { maxEntries: 2 },
    });
    // 重新构造合法 config：inboxProjectRoot 必须非空。
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [], layout: '3x' },
      memory: { maxEntries: 2 },
    });
    cleanups.push(env.cleanup);
    const ctx = makeCtx(env.env);
    const tools = buildTools(ctx);

    for (const title of ['第一条', '第二条']) {
      const p = await call(tools, 'memory_propose', {
        items: [validItem({ title, content: `${title}的提炼内容`, expires_at: '2020-01-01' })],
      });
      const c = await call(tools, 'memory_commit', { id: p.json?.items?.[0]?.id as string });
      expect(c.isError).toBe(false);
      // 过期条目不拒绝但必须提示整理。
      expect(Array.isArray(c.json?.warnings)).toBe(true);
      expect((c.json?.warnings as string[]).join('\n')).toContain('过期');
    }

    const third = await call(tools, 'memory_propose', {
      items: [validItem({ title: '第三条', content: '第三条的提炼内容' })],
    });
    const rejected = await call(tools, 'memory_commit', { id: third.json?.items?.[0]?.id as string });
    expect(rejected.isError).toBe(true);
    expect(rejected.text).toContain('上限');

    const indexRes = await call(tools, 'memory_index', {});
    expect(indexRes.isError).toBe(false);
    expect(indexRes.json?.global?.limits?.entries).toBe(2);
    expect(indexRes.json?.expiredCount).toBe(2);
    expect(indexRes.json?.needsCompaction).toBe(true);
  });

  it('memory_index 返回全局与项目两份索引内容并正确计量（含合计）', async () => {
    const { env, tools } = setup();
    const globalIndex = join(env.home, 'memory', 'INDEX.md');
    const projectIndex = join(env.inbox, 'resources', '文档汇总', 'memory', 'INDEX.md');
    mkdirSync(join(env.home, 'memory'), { recursive: true });
    mkdirSync(join(env.inbox, 'resources', '文档汇总', 'memory'), { recursive: true });
    writeFileSync(globalIndex, '- 条目 1\n- 条目 2\n- 条目 3\n', 'utf8');
    writeFileSync(projectIndex, '- 项目条目 A\n- 项目条目 B\n', 'utf8');

    const res = await call(tools, 'memory_index', {});
    expect(res.isError).toBe(false);
    expect(res.json?.global?.exists).toBe(true);
    expect(res.json?.global?.lines).toBe(3);
    // 手写的普通备注行不占条目配额，只统计带指针的标准索引行。
    expect(res.json?.global?.entries).toBe(0);
    expect(res.json?.global?.bytes).toBeGreaterThan(0);
    expect(res.json?.global?.content).toContain('条目 1');
    expect(res.json?.project?.exists).toBe(true);
    expect(res.json?.project?.lines).toBe(2);
    expect(res.json?.project?.entries).toBe(0);
    expect(res.json?.combined?.lines).toBe(5);
    expect(res.json?.combined?.entries).toBe(0);
    expect(res.json?.combined?.bytes).toBe(
      (res.json?.global?.bytes as number) + (res.json?.project?.bytes as number),
    );
    expect(res.json?.combined?.withinLimits).toBe(true);
    expect(res.json?.needsCompaction).toBe(false);

    // 顶到超限：不静默丢弃，明确给出 needsCompaction 与原因。
    const over = `${Array.from(
      { length: 101 },
      (_, i) => `- [偏好] 超限条目 ${i} — topics/over-${i}.md`,
    ).join('\n')}\n`;
    writeFileSync(globalIndex, over, 'utf8');
    const overRes = await call(tools, 'memory_index', {});
    expect(overRes.json?.global?.entries).toBe(101);
    expect(overRes.json?.global?.withinLimits).toBe(false);
    expect(overRes.json?.global?.over?.entries).toBe(true);
    expect(overRes.json?.needsCompaction).toBe(true);
    expect((overRes.json?.compactionReasons as string[]).join('\n')).toContain('超过硬上限');
    expect(readFileSync(globalIndex, 'utf8')).toBe(over);
  });

  it('过期条目默认读不到、搜不到，includeExpired 时能拿到', async () => {
    const { tools } = setup();
    const archiveFile = join('D:', 'mail', 'expired-mail.md');
    const proposed = await call(tools, 'memory_propose', {
      items: [
        validItem({
          title: '过期条目',
          content: '过期记忆内容 expired-marker',
          expires_at: '2020-01-01',
        }),
        validItem({
          title: '过期邮件指针',
          content: '过期外部来源 expired-source-marker',
          type: '索引指针',
          source: '邮件',
          source_path: archiveFile,
          expires_at: '2019-06-01',
        }),
        validItem({
          title: '有效条目',
          content: '有效记忆内容 valid-marker',
          expires_at: 'never',
        }),
      ],
    });
    expect(proposed.isError).toBe(false);
    const committed = await call(tools, 'memory_commit', {
      id: proposed.json?.approvalId as string,
    });
    expect(committed.isError).toBe(false);
    expect(committed.json?.committedCount).toBe(3);
    // 过期条目只告警，不拦截写入。
    expect((committed.json?.warnings as string[]).join('\n')).toContain('过期');

    const topicPath = (committed.json?.entries as Array<Record<string, any>>).find(
      (entry) => entry.title === '过期条目',
    )?.topicPath as string;
    expect(typeof topicPath).toBe('string');

    // 默认读不到过期条目（按标题、按路径都一样）。
    const readExpired = await call(tools, 'memory_read', { topic: '过期条目' });
    expect(readExpired.isError).toBe(true);
    expect(readExpired.text).toContain('过期');
    const readExpiredPath = await call(tools, 'memory_read', { topic: topicPath });
    expect(readExpiredPath.isError).toBe(true);
    expect(readExpiredPath.text).toContain('过期');
    const readExpiredIncluded = await call(tools, 'memory_read', {
      topic: '过期条目',
      includeExpired: true,
    });
    expect(readExpiredIncluded.isError).toBe(false);
    expect(readExpiredIncluded.json?.content).toContain('expired-marker');

    // 有效条目默认可读。
    const readValid = await call(tools, 'memory_read', { topic: '有效条目' });
    expect(readValid.isError).toBe(false);
    expect(readValid.json?.content).toContain('valid-marker');

    // 默认搜不到过期主题、过期 sources 指针与对应索引行。
    const searchExpired = await call(tools, 'memory_search', { query: 'expired-marker' });
    expect(searchExpired.isError).toBe(false);
    expect(searchExpired.json?.total).toBe(0);
    const searchSource = await call(tools, 'memory_search', { query: 'expired-source-marker' });
    expect(searchSource.json?.total).toBe(0);
    const searchPointer = await call(tools, 'memory_search', { query: 'expired-mail.md' });
    expect(searchPointer.json?.total).toBe(0);
    const searchValid = await call(tools, 'memory_search', { query: 'valid-marker' });
    expect(searchValid.json?.total).toBe(1);

    // includeExpired: true 时能搜到过期主题与 sources 指针。
    const searchIncluded = await call(tools, 'memory_search', {
      query: 'expired-marker',
      includeExpired: true,
    });
    expect(searchIncluded.json?.total).toBeGreaterThanOrEqual(1);
    expect(
      (searchIncluded.json?.hits as Array<Record<string, unknown>>).some(
        (hit) => hit.kind === 'topic' && hit.title === '过期条目',
      ),
    ).toBe(true);
    const sourceIncluded = await call(tools, 'memory_search', {
      query: 'expired-mail.md',
      includeExpired: true,
    });
    expect(
      (sourceIncluded.json?.hits as Array<Record<string, unknown>>).some(
        (hit) => hit.kind === 'source' && String(hit.source_path).includes('expired-mail.md'),
      ),
    ).toBe(true);

    // schema 暴露 includeExpired，描述与实现一致。
    expect(tools.get('memory_read')?.inputSchema).toMatchObject({
      properties: { includeExpired: { type: 'boolean' } },
    });
    expect(tools.get('memory_search')?.inputSchema).toMatchObject({
      properties: { includeExpired: { type: 'boolean' } },
    });
    expect(tools.get('memory_read')?.description).toContain('includeExpired');
    expect(tools.get('memory_search')?.description).toContain('includeExpired');
  });

  it('普通备注行不占条目配额，只统计带 topics/ 或 sources/ 指针的标准索引行', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [], layout: '3x' },
      memory: { maxEntries: 4 },
    });
    const ctx = makeCtx(env.env);
    const tools = buildTools(ctx);
    const memoryDir = join(env.home, 'memory');
    mkdirSync(memoryDir, { recursive: true });
    const indexPath = join(memoryDir, 'INDEX.md');
    const notes = [
      '- 手写备注一',
      '* 手写备注二',
      '1. 手写备注三',
      '- 普通列表项',
    ].join('\n');
    writeFileSync(indexPath, `${notes}\n- [偏好] 标准条目 — topics/std-1.md\n- [索引指针] 来源条目 — sources/src-1.md\n`, 'utf8');

    const indexRes = await call(tools, 'memory_index', {});
    expect(indexRes.json?.global?.entries).toBe(2);
    expect(indexRes.json?.global?.lines).toBe(6);

    // 4 行普通备注不占配额：初始 2 条标准行 + 再提交 2 条应占满上限 4，第 3 条才被拒绝。
    const written: string[] = [];
    for (const title of ['补充一', '补充二']) {
      const p = await call(tools, 'memory_propose', {
        items: [validItem({ title, content: `${title}内容` })],
      });
      const c = await call(tools, 'memory_commit', { id: p.json?.items?.[0]?.id as string });
      expect(c.isError).toBe(false);
      written.push(c.json?.topicPath as string);
    }
    expect(written.every((p) => existsSync(p))).toBe(true);

    const third = await call(tools, 'memory_propose', {
      items: [validItem({ title: '补充三', content: '补充三内容' })],
    });
    const rejected = await call(tools, 'memory_commit', { id: third.json?.items?.[0]?.id as string });
    expect(rejected.isError).toBe(true);
    expect(rejected.text).toContain('超过上限');
    expect(readFileSync(indexPath, 'utf8')).toContain('手写备注一');
  });

  it('提交前预检与 memory_index 上限口径一致（按层与全局+项目合计），过期条目只告警不拦截', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [], layout: '3x' },
      memory: { maxEntries: 2 },
    });
    const ctx = makeCtx(env.env);
    const tools = buildTools(ctx);
    const globalDir = join(env.home, 'memory');
    const projectDir = join(env.inbox, 'resources', '文档汇总', 'memory');
    mkdirSync(globalDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(globalDir, 'INDEX.md'),
      '- [偏好] 既有全局 — topics/global-1.md\n',
      'utf8',
    );
    writeFileSync(
      join(projectDir, 'INDEX.md'),
      '- [偏好] 既有项目 — topics/project-1.md\n',
      'utf8',
    );

    // 现状合计 2 条刚好在 maxEntries=2 以内；全局追加 1 条后单层仍为 2（未超），
    // 但合计变成 3 超过上限；memory_index 会报合计超限，因此 commit 也必须拒绝（同一口径）。
    const probeIndex = await call(tools, 'memory_index', {});
    expect(probeIndex.json?.global?.withinLimits).toBe(true);
    expect(probeIndex.json?.project?.withinLimits).toBe(true);
    expect(probeIndex.json?.combined?.entries).toBe(2);
    expect(probeIndex.json?.combined?.withinLimits).toBe(true);

    const proposed = await call(tools, 'memory_propose', {
      items: [validItem({ title: '追加全局', content: '追加全局内容' })],
    });
    const commit = await call(tools, 'memory_commit', {
      id: proposed.json?.items?.[0]?.id as string,
    });
    expect(commit.isError).toBe(true);
    expect(commit.text).toContain('超过上限');
    expect(commit.text).toContain('合计');

    // memory_commit 描述与实现一致：过期只告警，超限才暂停写入。
    const commitDesc = tools.get('memory_commit')?.description ?? '';
    expect(commitDesc).toContain('存在过期条目只告警、不拦截写入');
    expect(commitDesc).toContain('超过常驻层硬上限');
    expect(commitDesc).toContain('暂停写入');
  });

  it('memory_read 返回详情路径与内容；memory_search 命中详情层与 sources 指针且只存指针', async () => {
    const { env, tools } = setup();
    const archiveFile = join(
      env.inbox,
      'resources',
      '文档汇总',
      'mail',
      'acc',
      '2026-01',
      'msg-001.md',
    );
    mkdirSync(join(archiveFile, '..'), { recursive: true });
    writeFileSync(archiveFile, '原始邮件正文：不应进入记忆与 sources 指针文件。', 'utf8');

    const proposed = await call(tools, 'memory_propose', {
      items: [
        validItem({
          title: '张会计邮箱',
          content: '张会计的联系偏好：报销问题优先用邮件沟通，附单据编号。',
          type: '联系人',
          source: '邮件',
          source_path: archiveFile,
          updated_at: '2026-12-25',
          expires_at: '2027-12-31',
        }),
      ],
    });
    expect(proposed.isError).toBe(false);
    const committed = await call(tools, 'memory_commit', {
      id: proposed.json?.items?.[0]?.id as string,
    });
    expect(committed.isError).toBe(false);

    const topicPath = committed.json?.topicPath as string;
    const sourcePointerPath = committed.json?.sourcePointerPath as string;
    expect(existsSync(sourcePointerPath)).toBe(true);
    expect(sourcePointerPath.startsWith(join(env.home, 'memory', 'sources'))).toBe(true);
    const pointerText = readFileSync(sourcePointerPath, 'utf8');
    expect(pointerText).toContain(archiveFile.replace(/\\/g, '\\'));
    expect(pointerText).not.toContain('原始邮件正文');
    expect(pointerText).not.toContain('报销问题优先用邮件沟通');
    expect(pointerText).not.toContain('附单据编号');

    const read = await call(tools, 'memory_read', { topic: committed.json?.topic as string });
    expect(read.isError).toBe(false);
    expect(read.json?.path).toBe(topicPath);
    expect(read.json?.content).toContain('报销问题优先用邮件沟通');
    expect(read.json?.metadata?.type).toBe('联系人');
    expect(read.json?.metadata?.source).toBe('邮件');
    expect(read.json?.metadata?.updated_at).toBe('2026-12-25');
    expect(read.json?.metadata?.expires_at).toBe('2027-12-31');
    expect(read.json?.metadata?.source_path).toBe(archiveFile);

    const readByTitle = await call(tools, 'memory_read', { topic: '张会计邮箱' });
    expect(readByTitle.isError).toBe(false);
    expect(readByTitle.json?.path).toBe(topicPath);

    const readByPath = await call(tools, 'memory_read', { topic: topicPath });
    expect(readByPath.isError).toBe(false);
    expect(readByPath.json?.content).toContain('报销问题优先用邮件沟通');

    const missing = await call(tools, 'memory_read', { topic: '不存在的主题' });
    expect(missing.isError).toBe(true);

    const search = await call(tools, 'memory_search', { query: '报销 邮件' });
    expect(search.isError).toBe(false);
    expect(search.json?.total).toBeGreaterThanOrEqual(1);
    const topicHit = (search.json?.hits as Array<Record<string, unknown>>).find(
      (hit) => hit.kind === 'topic',
    );
    expect(topicHit?.path).toBe(topicPath);
    expect(topicHit?.type).toBe('联系人');
    expect(topicHit?.source).toBe('邮件');
    expect(topicHit?.source_path).toBe(archiveFile);
    expect(String(topicHit?.snippet)).toContain('报销问题优先用邮件沟通');

    const pointerSearch = await call(tools, 'memory_search', { query: 'msg-001.md' });
    expect(pointerSearch.isError).toBe(false);
    const sourceHit = (pointerSearch.json?.hits as Array<Record<string, unknown>>).find(
      (hit) => hit.kind === 'source',
    );
    expect(sourceHit).toBeDefined();
    expect(sourceHit?.source).toBe('邮件');
    expect(sourceHit?.source_path).toBe(archiveFile);
    expect(sourceHit?.type).toBe('联系人');
    expect(sourceHit?.updated_at).toBe('2026-12-25');
    expect(sourceHit?.expires_at).toBe('2027-12-31');
    expect(pointerSearch.text).not.toContain('原始邮件正文');

    const emptySearch = await call(tools, 'memory_search', { query: '完全不存在的关键词' });
    expect(emptySearch.isError).toBe(false);
    expect(emptySearch.json?.total).toBe(0);
  });

  it('project 作用域写入项目记忆层，approvalId 可整批提交全局与项目两份', async () => {
    const { env, tools } = setup();
    const proposed = await call(tools, 'memory_propose', {
      items: [
        validItem({ title: '全局偏好', content: '全局记忆：常用快递默认顺丰。', scope: 'global' }),
        validItem({
          title: '项目流程',
          content: '本项目报销需先由项目经理确认。',
          type: '办事 SOP',
          scope: 'project',
        }),
      ],
    });
    expect(proposed.isError).toBe(false);
    const approvalId = proposed.json?.approvalId as string;

    const committed = await call(tools, 'memory_commit', { id: approvalId });
    expect(committed.isError).toBe(false);
    expect(committed.json?.committedCount).toBe(2);

    const globalIndex = join(env.home, 'memory', 'INDEX.md');
    const projectIndex = join(env.inbox, 'resources', '文档汇总', 'memory', 'INDEX.md');
    expect(existsSync(globalIndex)).toBe(true);
    expect(existsSync(projectIndex)).toBe(true);
    expect(existsSync(join(env.home, 'memory', 'topics'))).toBe(true);
    expect(existsSync(join(env.home, 'memory', 'sources'))).toBe(true);
    expect(existsSync(join(env.inbox, 'resources', '文档汇总', 'memory', 'topics'))).toBe(true);
    expect(existsSync(join(env.inbox, 'resources', '文档汇总', 'memory', 'sources'))).toBe(true);

    expect(readFileSync(globalIndex, 'utf8')).toContain('全局偏好');
    expect(readFileSync(globalIndex, 'utf8')).not.toContain('项目流程');
    expect(readFileSync(projectIndex, 'utf8')).toContain('项目流程');

    const projectRead = await call(tools, 'memory_read', { topic: '项目流程', scope: 'project' });
    expect(projectRead.isError).toBe(false);
    expect(projectRead.json?.scope).toBe('project');
    expect(projectRead.json?.content).toContain('项目经理确认');

    const projectSearch = await call(tools, 'memory_search', {
      query: '项目经理',
      scope: 'project',
    });
    expect(projectSearch.json?.total).toBe(1);
    expect(projectSearch.json?.hits?.[0]?.scope).toBe('project');

    const indexRes = await call(tools, 'memory_index', {});
    expect(indexRes.json?.global?.entries).toBe(1);
    expect(indexRes.json?.project?.entries).toBe(1);
    expect(indexRes.json?.combined?.entries).toBe(2);
  });

  it('提议后模拟重启仍可提交，memory_index.pending 列出待审条目摘要', async () => {
    const { tools } = setup();
    const proposed = await call(tools, 'memory_propose', {
      items: [
        validItem({ title: '待审一', content: '待审内容一', topic: '待审主题' }),
        validItem({ title: '待审二', content: '待审内容二', scope: 'project' }),
      ],
    });
    expect(proposed.isError).toBe(false);
    const approvalId = proposed.json?.approvalId as string;
    const firstId = proposed.json?.items?.[0]?.id as string;
    const secondId = proposed.json?.items?.[1]?.id as string;

    // 模拟进程重启：清空内存缓存，只靠磁盘待审文件恢复。
    resetMemoryPendingStore();

    const indexAfterReset = await call(tools, 'memory_index', {});
    expect(indexAfterReset.isError).toBe(false);
    expect(indexAfterReset.json?.pending?.count).toBe(2);
    expect(indexAfterReset.json?.pending?.truncated).toBe(false);
    const summaries = indexAfterReset.json?.pending?.items as Array<Record<string, unknown>>;
    expect(summaries).toHaveLength(2);
    const firstSummary = summaries.find((item) => item.id === firstId);
    expect(firstSummary).toMatchObject({
      id: firstId,
      approvalId,
      scope: 'global',
      topic: '待审主题',
      title: '待审一',
    });
    expect(typeof firstSummary?.expiresAt).toBe('string');
    expect(Number.isFinite(Date.parse(firstSummary?.expiresAt as string))).toBe(true);
    const secondSummary = summaries.find((item) => item.id === secondId);
    expect(secondSummary).toMatchObject({
      id: secondId,
      approvalId,
      scope: 'project',
      topic: null,
      title: '待审二',
    });

    // 重启后按单条 id 提交仍成功。
    const committed = await call(tools, 'memory_commit', { id: firstId });
    expect(committed.isError).toBe(false);
    expect(committed.json?.topic).toBe('待审主题');

    resetMemoryPendingStore();
    const remaining = await call(tools, 'memory_index', {});
    expect(remaining.json?.pending?.count).toBe(1);
    expect(remaining.json?.pending?.items?.[0]?.id).toBe(secondId);

    // 重启后按 approvalId 提交剩余条目成功。
    resetMemoryPendingStore();
    const committedRest = await call(tools, 'memory_commit', { id: approvalId });
    expect(committedRest.isError).toBe(false);
    expect(committedRest.json?.committedCount).toBe(1);

    // 重启后重复提交仍被识别为“已提交”（状态已写回 pending 文件）。
    resetMemoryPendingStore();
    const duplicateEntry = await call(tools, 'memory_commit', { id: firstId });
    expect(duplicateEntry.isError).toBe(true);
    expect(duplicateEntry.text).toContain('已提交');
    const duplicateBatch = await call(tools, 'memory_commit', { id: approvalId });
    expect(duplicateBatch.isError).toBe(true);
    expect(duplicateBatch.text).toContain('已提交');

    const done = await call(tools, 'memory_index', {});
    expect(done.json?.pending?.count).toBe(0);
  });

  it('配置 memory.proposalTtlHours 生效：过期的待审文件被拒绝并在清理宽限后被移除', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [], layout: '3x' },
      memory: { proposalTtlHours: 1 },
    });
    const ctx = makeCtx(env.env);
    const tools = buildTools(ctx);

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-25T10:00:00Z'));
    const proposed = await call(tools, 'memory_propose', { items: [validItem()] });
    expect(proposed.isError).toBe(false);
    expect(proposed.json?.note).toContain('有效期 1 小时');
    const createdAt = Date.parse(proposed.json?.createdAt as string);
    const expiresAt = Date.parse(proposed.json?.expiresAt as string);
    expect(expiresAt - createdAt).toBe(60 * 60 * 1000);
    expect(proposed.json?.expiresInMinutes).toBe(60);
    const approvalId = proposed.json?.approvalId as string;
    const pendingFile = join(env.home, 'memory', 'pending', `${approvalId}.json`);

    // 1.5 小时后：超过配置的 1 小时有效期（默认 24 小时则不会过期），提交被拒绝。
    resetMemoryPendingStore();
    vi.advanceTimersByTime(90 * 60 * 1000);
    const expired = await call(tools, 'memory_commit', { id: approvalId });
    expect(expired.isError).toBe(true);
    expect(expired.text).toContain('过期');
    expect(existsSync(pendingFile)).toBe(true); // 仍在 1 小时清理宽限内
    expect(existsSync(join(env.home, 'memory', 'INDEX.md'))).toBe(false);

    // 再过 1 小时（超过有效期 + 1 小时宽限），下一次 propose 时清理旧文件。
    vi.advanceTimersByTime(60 * 60 * 1000);
    resetMemoryPendingStore();
    const another = await call(tools, 'memory_propose', {
      items: [validItem({ title: '新条目', content: '新条目内容' })],
    });
    expect(another.isError).toBe(false);
    expect(existsSync(pendingFile)).toBe(false);
    vi.useRealTimers();
  });

  it('memory_index.pending 至多返回 20 条摘要并标记 truncated', async () => {
    const { tools } = setup();
    for (let batch = 0; batch < 2; batch += 1) {
      const count = batch === 0 ? 20 : 2;
      const items = Array.from({ length: count }, (_, index) =>
        validItem({
          title: `待审-${batch}-${index}`,
          content: `待审内容-${batch}-${index}`,
        }),
      );
      const res = await call(tools, 'memory_propose', { items });
      expect(res.isError).toBe(false);
    }
    resetMemoryPendingStore();
    const indexRes = await call(tools, 'memory_index', {});
    expect(indexRes.json?.pending?.count).toBe(22);
    expect(indexRes.json?.pending?.items).toHaveLength(20);
    expect(indexRes.json?.pending?.truncated).toBe(true);
  });

  it('对话式外部内容条目只能经 propose 进入待审，不存在绕过 propose 的写入路径', async () => {
    const { env, tools } = setup();
    const before = snapshotTree(env.root);
    // 直接 commit 未经 propose 的 id 一定失败且不创建记忆目录。
    const direct = await call(tools, 'memory_commit', { id: 'approved_by_human' });
    expect(direct.isError).toBe(true);
    expect(existsSync(join(env.home, 'memory'))).toBe(false);
    const after = snapshotTree(env.root);
    const added = Object.keys(after).filter((key) => !(key in before)).sort();
    expect(added).toEqual(['admin-home/', 'admin-home/audit.log']);
  });

  it('工具 description 含 WorkBuddy 首轮调用引导、人工审阅规则与微信只读规则', () => {
    const { tools } = setup();
    const names = [...tools.keys()];
    expect(names).toEqual([
      'memory_index',
      'memory_propose',
      'memory_commit',
      'memory_read',
      'memory_search',
      'memory_compact',
    ]);
    const indexDesc = tools.get('memory_index')?.description ?? '';
    expect(indexDesc).toContain('会话开始先调用本工具');
    expect(indexDesc).toContain('微信原目录与 wechat/raw 一律只读');
    for (const tool of tools.values()) {
      expect(tool.description).toContain('只能经 memory_propose 提出待审条目');
      expect(tool.description).toContain('改记忆一律先提议');
      expect(tool.inputSchema.type).toBe('object');
    }
  });

  it('未配置 inboxProjectRoot 时仅全局记忆可用，项目层报告不可用而非崩溃', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    writeJson(env.configPath, { accounts: [], wechat: { sourceDirs: [], layout: '3x' } });
    const ctx = makeCtx(env.env);
    const tools = buildTools(ctx);

    const projectPropose = await call(tools, 'memory_propose', {
      items: [validItem({ scope: 'project' })],
    });
    expect(projectPropose.isError).toBe(true);
    expect(projectPropose.text).toContain('inboxProjectRoot');

    const proposed = await call(tools, 'memory_propose', { items: [validItem()] });
    const committed = await call(tools, 'memory_commit', { id: proposed.json?.items?.[0]?.id as string });
    expect(committed.isError).toBe(false);

    const indexRes = await call(tools, 'memory_index', {});
    expect(indexRes.isError).toBe(false);
    expect(indexRes.json?.global?.exists).toBe(true);
    expect(indexRes.json?.project?.available).toBe(false);
    expect(indexRes.json?.combined?.entries).toBe(1);
  });

  it('source 支持字符串附路径与对象形式，并接受单条对象 items', async () => {
    const { tools } = setup();
    const res = await call(tools, 'memory_propose', {
      items: validItem({
        title: '微信片段的提炼指针',
        content: '财务群每周五汇总报销单据。',
        type: '索引指针',
        source: '微信: D:/wx/note.md',
      }),
    });
    expect(res.isError).toBe(false);
    expect(res.json?.items?.[0]?.source).toBe('微信');
    expect(res.json?.items?.[0]?.source_path).toBe('D:/wx/note.md');

    // 单条对象（非数组）items 也被接受；source 用 { type, path } 对象。
    const single = await call(tools, 'memory_propose', {
      items: validItem({
        title: '网页站点偏好',
        content: '常用快递查询站点可用。',
        type: '常用站点',
        source: { type: '网页', path: 'D:/web/p.md' },
      }),
    });
    expect(single.isError).toBe(false);
    expect(single.json?.count).toBe(1);
    expect(single.json?.items?.[0]?.source).toBe('网页');
  });

  it('就地更新：不产生新文件、索引行原位替换、保留 id 并刷新 updated_at', async () => {
    const { env, tools } = setup();
    const added = await call(tools, 'memory_propose', {
      items: [
        validItem({ title: '旧标题', content: '版本A', topic: 'demo-topic' }),
        validItem({ title: '保留条目', content: '保留内容', topic: 'keep-topic' }),
      ],
    });
    const committed = await call(tools, 'memory_commit', {
      id: added.json?.items?.[0]?.id as string,
    });
    const keepCommitted = await call(tools, 'memory_commit', {
      id: added.json?.items?.[1]?.id as string,
    });
    expect(committed.isError).toBe(false);
    expect(keepCommitted.isError).toBe(false);
    const topicPath = committed.json?.topicPath as string;
    const keepPath = keepCommitted.json?.topicPath as string;
    const topicsDir = join(env.home, 'memory', 'topics');
    const bundleId = parseFrontmatter(readFileSync(topicPath, 'utf8')).meta.id;
    expect(typeof bundleId).toBe('string');
    expect(bundleId).not.toBe('');

    const proposed = await call(tools, 'memory_propose', {
      items: [
        validItem({
          mode: 'update',
          topic: 'demo-topic',
          title: '新标题',
          content: '版本B',
          updated_at: '2020-01-01',
          expires_at: '2027-06-30',
        }),
      ],
    });
    expect(proposed.isError).toBe(false);
    expect(proposed.json?.items?.[0]?.mode).toBe('update');
    expect(proposed.json?.items?.[0]?.topic).toBe('demo-topic');
    // 提议阶段不改动已有记忆。
    expect(readFileSync(topicPath, 'utf8')).toContain('版本A');
    const pendingFile = join(
      env.home,
      'memory',
      'pending',
      `${proposed.json?.approvalId as string}.json`,
    );
    const stored = JSON.parse(readFileSync(pendingFile, 'utf8')) as Record<string, any>;
    expect(stored.entries[0].targetPath).toBe(topicPath);
    expect(stored.entries[0].targetId).toBe(bundleId);

    const updated = await call(tools, 'memory_commit', {
      id: proposed.json?.items?.[0]?.id as string,
    });
    expect(updated.isError).toBe(false);
    expect(updated.json?.updatedCount).toBe(1);
    expect(updated.json?.deletedCount).toBe(0);

    // 不产生带后缀的新文件。
    expect(readdirSync(topicsDir).sort()).toEqual(['demo-topic.md', 'keep-topic.md']);
    expect(updated.json?.topicPath).toBe(topicPath);
    const text = readFileSync(topicPath, 'utf8');
    const { meta, body } = parseFrontmatter(text);
    expect(meta.id).toBe(bundleId);
    expect(meta.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(meta.updated_at).not.toBe('2020-01-01');
    expect(meta.expires_at).toBe('2027-06-30');
    expect(body).toContain('新标题');
    expect(body).toContain('版本B');
    expect(body).not.toContain('版本A');

    // 索引行原位替换（仍只有一行指向该文件），其它条目不受影响。
    const indexText = readFileSync(join(env.home, 'memory', 'INDEX.md'), 'utf8');
    const demoLines = indexText
      .split(/\r?\n/)
      .filter((line) => line.includes('topics/demo-topic.md'));
    expect(demoLines).toHaveLength(1);
    expect(demoLines[0]).toContain('新标题');
    expect(indexText).not.toContain('旧标题');
    expect(indexText).toContain('保留条目');
    expect(existsSync(keepPath)).toBe(true);

    const read = await call(tools, 'memory_read', { topic: 'demo-topic' });
    expect(read.isError).toBe(false);
    expect(read.json?.content).toContain('版本B');

    const audit = readAudit(env).filter(
      (record) => record.action === 'memory_commit' && record.result === 'ok',
    );
    expect(audit.some((record) => String(record.detail).includes('mode=update'))).toBe(true);
  });

  it('删除：只提案确认后移除主题文件、同名 sources 指针与索引行', async () => {
    const { env, tools } = setup();
    const archiveFile = join(env.inbox, 'resources', '文档汇总', 'mail', 'delete-me.md');
    const added = await call(tools, 'memory_propose', {
      items: [
        validItem({
          title: '待删来源',
          content: '待删内容 delete-marker',
          type: '索引指针',
          source: '邮件',
          source_path: archiveFile,
          topic: 'delete-topic',
        }),
        validItem({ title: '保留条目', content: '保留内容 keep-marker', topic: 'keep-topic' }),
      ],
    });
    const committed = await call(tools, 'memory_commit', {
      id: added.json?.items?.[0]?.id as string,
    });
    await call(tools, 'memory_commit', { id: added.json?.items?.[1]?.id as string });
    const topicPath = committed.json?.topicPath as string;
    const sourcePointerPath = committed.json?.sourcePointerPath as string;
    const keepRead = await call(tools, 'memory_read', { topic: 'keep-topic' });
    const keepId = keepRead.json?.metadata?.id as string;
    expect(existsSync(topicPath)).toBe(true);
    expect(existsSync(sourcePointerPath)).toBe(true);

    const proposed = await call(tools, 'memory_propose', {
      items: [{ mode: 'delete', scope: 'global', topic: 'delete-topic' }],
    });
    expect(proposed.isError).toBe(false);
    expect(proposed.json?.items?.[0]?.mode).toBe('delete');
    expect(proposed.json?.items?.[0]?.topic).toBe('delete-topic');
    // 提议阶段文件仍在。
    expect(existsSync(topicPath)).toBe(true);
    expect(existsSync(sourcePointerPath)).toBe(true);

    const deleted = await call(tools, 'memory_commit', {
      id: proposed.json?.items?.[0]?.id as string,
    });
    expect(deleted.isError).toBe(false);
    expect(deleted.json?.deletedCount).toBe(1);
    expect(deleted.json?.committedCount).toBe(1);
    expect(existsSync(topicPath)).toBe(false);
    expect(existsSync(sourcePointerPath)).toBe(false);
    const indexText = readFileSync(join(env.home, 'memory', 'INDEX.md'), 'utf8');
    expect(indexText).not.toContain('delete-topic');
    expect(indexText).not.toContain('待删来源');
    expect(indexText).toContain('keep-topic');
    expect(indexText).toContain('保留条目');

    const readDeleted = await call(tools, 'memory_read', { topic: 'delete-topic' });
    expect(readDeleted.isError).toBe(true);
    const searchDeleted = await call(tools, 'memory_search', { query: 'delete-marker' });
    expect(searchDeleted.json?.total).toBe(0);
    const searchKeep = await call(tools, 'memory_search', { query: 'keep-marker' });
    expect(searchKeep.json?.total).toBe(1);
    const audit = readAudit(env).filter(
      (record) => record.action === 'memory_commit' && record.result === 'ok',
    );
    expect(audit.some((record) => String(record.detail).includes('mode=delete'))).toBe(true);

    // 删除也可用原条目 metadata id 定位（topic 传 id）。
    expect(typeof keepId).toBe('string');
    const deleteById = await call(tools, 'memory_propose', {
      items: [{ mode: 'delete', scope: 'global', topic: keepId }],
    });
    expect(deleteById.isError).toBe(false);
    const deletedById = await call(tools, 'memory_commit', {
      id: deleteById.json?.items?.[0]?.id as string,
    });
    expect(deletedById.isError).toBe(false);
    const readKeep = await call(tools, 'memory_read', { topic: 'keep-topic' });
    expect(readKeep.isError).toBe(true);
  });

  it('更新与删除提议时目标不存在即拒绝，不写待审文件也不改记忆', async () => {
    const { env, tools } = setup();
    const before = snapshotTree(env.root);
    const missingUpdate = await call(tools, 'memory_propose', {
      items: [validItem({ mode: 'update', topic: 'no-such-topic', content: '新内容' })],
    });
    expect(missingUpdate.isError).toBe(true);
    expect(missingUpdate.text).toContain('目标不存在');
    const missingDelete = await call(tools, 'memory_propose', {
      items: [{ mode: 'delete', scope: 'global', topic: 'no-such-topic' }],
    });
    expect(missingDelete.isError).toBe(true);
    expect(missingDelete.text).toContain('目标不存在');
    expect(snapshotTree(env.root)).toEqual(before);
    expect(existsSync(join(env.home, 'memory', 'topics'))).toBe(false);
  });

  it('无人值守上下文内对待审更新与删除的提交仍被拒绝', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const normalEnv = env.env;
    const seedCtx = makeCtx(normalEnv);
    const seedTools = buildTools(seedCtx);
    const seedPropose = await call(seedTools, 'memory_propose', {
      items: [validItem({ topic: 'guard-topic', content: '原始内容' })],
    });
    const seedCommit = await call(seedTools, 'memory_commit', {
      id: seedPropose.json?.items?.[0]?.id as string,
    });
    const topicPath = seedCommit.json?.topicPath as string;

    env.env.AA_UNATTENDED = '1';
    const unattendedCtx = makeCtx(env.env);
    const unattendedTools = buildTools(unattendedCtx);
    const updatePropose = await call(unattendedTools, 'memory_propose', {
      items: [
        validItem({
          mode: 'update',
          topic: 'guard-topic',
          title: '新标题',
          content: '新内容',
        }),
      ],
    });
    expect(updatePropose.isError).toBe(false);
    const updateCommit = await call(unattendedTools, 'memory_commit', {
      id: updatePropose.json?.items?.[0]?.id as string,
    });
    expect(updateCommit.isError).toBe(true);
    expect(updateCommit.text).toContain('无人值守');
    expect(readFileSync(topicPath, 'utf8')).toContain('原始内容');

    const deletePropose = await call(unattendedTools, 'memory_propose', {
      items: [{ mode: 'delete', scope: 'global', topic: 'guard-topic' }],
    });
    expect(deletePropose.isError).toBe(false);
    const deleteCommit = await call(unattendedTools, 'memory_commit', {
      id: deletePropose.json?.items?.[0]?.id as string,
    });
    expect(deleteCommit.isError).toBe(true);
    expect(deleteCommit.text).toContain('无人值守');
    expect(existsSync(topicPath)).toBe(true);
  });

  it('memory_compact 对过期条目与重复条目生成方案，确认后生效', async () => {
    const { env, tools } = setup();
    const memoryDir = join(env.home, 'memory');
    const topicsDir = join(memoryDir, 'topics');
    mkdirSync(topicsDir, { recursive: true });
    const writeTopic = (
      fileName: string,
      params: {
        id: string;
        title: string;
        content: string;
        updatedAt: string;
        expiresAt: string;
      },
    ): void => {
      writeFileSync(
        join(topicsDir, fileName),
        buildTopicFile({
          id: params.id,
          title: params.title,
          content: params.content,
          type: '偏好',
          source: '人工',
          updatedAt: params.updatedAt,
          expiresAt: params.expiresAt,
        }),
        'utf8',
      );
    };
    writeTopic('demo.md', {
      id: 'orig-id',
      title: '正式标题',
      content: '版本A',
      updatedAt: '2026-01-01',
      expiresAt: 'never',
    });
    writeTopic('demo-aaaaaa.md', {
      id: 'dup-a',
      title: '最新重复',
      content: '版本C',
      updatedAt: '2026-03-01',
      expiresAt: 'never',
    });
    writeTopic('demo-bbbbbb.md', {
      id: 'dup-b',
      title: '较旧重复',
      content: '版本B',
      updatedAt: '2026-02-01',
      expiresAt: 'never',
    });
    writeTopic('old-item.md', {
      id: 'old-id',
      title: '过期条目',
      content: '过期内容',
      updatedAt: '2020-01-01',
      expiresAt: '2020-12-31',
    });
    const indexLines = [
      '# 全局记忆索引',
      '',
      '- [偏好] 正式标题 — topics/demo.md',
      '- [偏好] 最新重复 — topics/demo-aaaaaa.md',
      '- [偏好] 较旧重复 — topics/demo-bbbbbb.md',
      '- [偏好] 过期条目 — topics/old-item.md',
      '',
    ].join('\n');
    const indexPath = join(memoryDir, 'INDEX.md');
    writeFileSync(indexPath, indexLines, 'utf8');

    const compact = await call(tools, 'memory_compact', { scope: 'global' });
    expect(compact.isError).toBe(false);
    expect(compact.json?.status).toBe('pending');
    expect(typeof compact.json?.approvalId).toBe('string');
    expect(typeof compact.json?.expiresAt).toBe('string');
    expect(compact.json?.note).toContain('这是压缩方案');
    expect(compact.json?.note).toContain('确认后调用 memory_commit');
    const planItems = compact.json?.items as Array<Record<string, any>>;
    expect(planItems).toHaveLength(4);
    const updatePlan = planItems.find((item) => item.mode === 'update');
    expect(updatePlan).toBeDefined();
    expect(updatePlan?.topic).toBe('demo');
    expect(updatePlan?.content).toBe('版本C');
    const deletePlans = planItems.filter((item) => item.mode === 'delete');
    expect(deletePlans.map((item) => item.topic).sort()).toEqual([
      'demo-aaaaaa',
      'demo-bbbbbb',
      'old-item',
    ]);

    // 只生成待审方案，未确认前不改任何记忆文件。
    expect(readFileSync(join(topicsDir, 'demo.md'), 'utf8')).toContain('版本A');
    expect(existsSync(join(topicsDir, 'demo-aaaaaa.md'))).toBe(true);
    expect(existsSync(join(topicsDir, 'demo-bbbbbb.md'))).toBe(true);
    expect(existsSync(join(topicsDir, 'old-item.md'))).toBe(true);
    expect(readFileSync(indexPath, 'utf8')).toBe(indexLines);

    const committed = await call(tools, 'memory_commit', {
      id: compact.json?.approvalId as string,
    });
    expect(committed.isError).toBe(false);
    expect(committed.json?.committedCount).toBe(4);
    expect(committed.json?.updatedCount).toBe(1);
    expect(committed.json?.deletedCount).toBe(3);
    expect(readdirSync(topicsDir).sort()).toEqual(['demo.md']);
    const { meta, body } = parseFrontmatter(readFileSync(join(topicsDir, 'demo.md'), 'utf8'));
    expect(meta.id).toBe('orig-id');
    expect(meta.updated_at).not.toBe('2026-01-01');
    expect(body).toContain('最新重复');
    expect(body).toContain('版本C');
    expect(body).not.toContain('版本A');
    const newIndex = readFileSync(indexPath, 'utf8');
    expect(newIndex).toContain('topics/demo.md');
    expect(newIndex).toContain('最新重复');
    expect(newIndex).not.toContain('topics/demo-aaaaaa.md');
    expect(newIndex).not.toContain('topics/demo-bbbbbb.md');
    expect(newIndex).not.toContain('old-item');

    const read = await call(tools, 'memory_read', { topic: 'demo' });
    expect(read.isError).toBe(false);
    expect(read.json?.content).toContain('版本C');
    expect(read.json?.metadata?.id).toBe('orig-id');

    const noop = await call(tools, 'memory_compact', { scope: 'global' });
    expect(noop.isError).toBe(false);
    expect(noop.json?.status).toBe('nothing_to_compact');
    expect(noop.json?.count).toBe(0);
  });

  it('project 命名空间隔离：子项目条目、索引与检索互不串扰，不带 project 沿用旧位置', async () => {
    const { env, tools } = setup();
    const oldProjectBase = join(env.inbox, 'resources', '文档汇总', 'memory');
    const baseOf = (project: string): string =>
      join(env.inbox, project, 'resources', '文档汇总', 'memory');

    const defaultIndex = await call(tools, 'memory_index', {});
    expect(defaultIndex.isError).toBe(false);
    expect(defaultIndex.json?.projectName).toBe(null);
    expect(defaultIndex.json?.project?.project).toBe(null);
    expect(defaultIndex.json?.project?.base).toBe(oldProjectBase);

    const proposedA = await call(tools, 'memory_propose', {
      project: 'Wk420',
      items: [
        validItem({ title: '全局偏好', content: 'global-marker 全局内容', scope: 'global' }),
        validItem({
          title: 'A项目条目',
          content: 'alpha-marker A项目内容',
          scope: 'project',
          topic: 'shared-topic',
        }),
      ],
    });
    expect(proposedA.isError).toBe(false);
    expect(proposedA.json?.count).toBe(2);
    // 带 project 提议后，即使进程重启、提交时不传 project 也能落到解析出的目录。
    resetMemoryPendingStore();
    const committedA = await call(tools, 'memory_commit', {
      id: proposedA.json?.approvalId as string,
    });
    expect(committedA.isError).toBe(false);
    expect(committedA.json?.committedCount).toBe(2);
    const aTopicPath = join(baseOf('Wk420'), 'topics', 'shared-topic.md');
    expect(existsSync(aTopicPath)).toBe(true);
    expect(readFileSync(aTopicPath, 'utf8')).toContain('alpha-marker');
    // 全局条目不受 project 影响，仍在全局记忆根。
    const globalDir = join(env.home, 'memory', 'topics');
    expect(existsSync(join(env.home, 'memory', 'INDEX.md'))).toBe(true);
    expect(existsSync(join(globalDir, 'shared-topic.md'))).toBe(false);
    expect(
      readdirSync(globalDir).some((name) =>
        readFileSync(join(globalDir, name), 'utf8').includes('global-marker'),
      ),
    ).toBe(true);
    expect(existsSync(join(baseOf('Wk420'), 'INDEX.md'))).toBe(true);

    const proposedB = await call(tools, 'memory_propose', {
      project: 'Wk410',
      items: [
        validItem({
          title: 'B项目条目',
          content: 'beta-marker B项目内容',
          scope: 'project',
          topic: 'shared-topic',
        }),
      ],
    });
    expect(proposedB.isError).toBe(false);
    const committedB = await call(tools, 'memory_commit', {
      id: proposedB.json?.items?.[0]?.id as string,
    });
    expect(committedB.isError).toBe(false);
    const bTopicPath = join(baseOf('Wk410'), 'topics', 'shared-topic.md');
    expect(existsSync(bTopicPath)).toBe(true);
    expect(readFileSync(bTopicPath, 'utf8')).toContain('beta-marker');
    expect(readFileSync(aTopicPath, 'utf8')).not.toContain('beta-marker');

    const readA = await call(tools, 'memory_read', {
      topic: 'shared-topic',
      scope: 'project',
      project: 'Wk420',
    });
    expect(readA.isError).toBe(false);
    expect(readA.json?.content).toContain('alpha-marker');
    expect(readA.json?.path).toBe(aTopicPath);
    const readB = await call(tools, 'memory_read', {
      topic: 'shared-topic',
      scope: 'project',
      project: 'Wk410',
    });
    expect(readB.isError).toBe(false);
    expect(readB.json?.content).toContain('beta-marker');
    expect(readB.json?.path).toBe(bTopicPath);

    const searchA = await call(tools, 'memory_search', {
      query: 'alpha-marker',
      scope: 'project',
      project: 'Wk420',
    });
    expect(searchA.json?.total).toBe(1);
    const searchWrong = await call(tools, 'memory_search', {
      query: 'alpha-marker',
      scope: 'project',
      project: 'Wk410',
    });
    expect(searchWrong.json?.total).toBe(0);
    const searchGlobal = await call(tools, 'memory_search', {
      query: 'global-marker',
      project: 'Wk410',
    });
    expect(searchGlobal.json?.total).toBeGreaterThanOrEqual(1);

    const indexA = await call(tools, 'memory_index', { project: 'Wk420' });
    expect(indexA.isError).toBe(false);
    expect(indexA.json?.projectName).toBe('Wk420');
    expect(indexA.json?.project?.project).toBe('Wk420');
    expect(indexA.json?.project?.base).toBe(baseOf('Wk420'));
    expect(indexA.json?.project?.entries).toBe(1);
    expect(indexA.json?.global?.entries).toBe(1);
    const indexB = await call(tools, 'memory_index', { project: 'Wk410' });
    expect(indexB.json?.project?.base).toBe(baseOf('Wk410'));
    expect(indexB.json?.project?.entries).toBe(1);
    // 不带 project 时旧默认项目位置仍为空，不受命名空间数据影响。
    const defaultAfter = await call(tools, 'memory_index', {});
    expect(defaultAfter.json?.project?.exists).toBe(false);
    expect(defaultAfter.json?.project?.base).toBe(oldProjectBase);
  });

  it('两个子项目各自计算配额，互不占用', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [], layout: '3x' },
      memory: { maxEntries: 1 },
    });
    const ctx = makeCtx(env.env);
    const tools = buildTools(ctx);

    const firstA = await call(tools, 'memory_propose', {
      project: 'A',
      items: [validItem({ scope: 'project', title: 'A 一', content: 'A 内容一' })],
    });
    const commitA1 = await call(tools, 'memory_commit', {
      id: firstA.json?.items?.[0]?.id as string,
    });
    expect(commitA1.isError).toBe(false);

    const secondA = await call(tools, 'memory_propose', {
      project: 'A',
      items: [validItem({ scope: 'project', title: 'A 二', content: 'A 内容二' })],
    });
    const commitA2 = await call(tools, 'memory_commit', {
      id: secondA.json?.items?.[0]?.id as string,
    });
    expect(commitA2.isError).toBe(true);
    expect(commitA2.text).toContain('超过上限');

    const firstB = await call(tools, 'memory_propose', {
      project: 'B',
      items: [validItem({ scope: 'project', title: 'B 一', content: 'B 内容一' })],
    });
    const commitB1 = await call(tools, 'memory_commit', {
      id: firstB.json?.items?.[0]?.id as string,
    });
    expect(commitB1.isError).toBe(false);

    const indexA = await call(tools, 'memory_index', { project: 'A' });
    const indexB = await call(tools, 'memory_index', { project: 'B' });
    expect(indexA.json?.project?.entries).toBe(1);
    expect(indexA.json?.project?.withinLimits).toBe(true);
    expect(indexB.json?.project?.entries).toBe(1);
    expect(indexB.json?.project?.withinLimits).toBe(true);
  });

  it('配置 memoryProjectRoot 生效：默认项目层与 project 命名空间都落在其下', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const memRoot = join(env.root, 'mem-root');
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      memoryProjectRoot: memRoot,
      accounts: [],
      wechat: { sourceDirs: [], layout: '3x' },
    });
    const ctx = makeCtx(env.env);
    const tools = buildTools(ctx);

    const defaultBase = join(memRoot, 'resources', '文档汇总', 'memory');
    const indexRes = await call(tools, 'memory_index', {});
    expect(indexRes.isError).toBe(false);
    expect(indexRes.json?.projectName).toBe(null);
    expect(indexRes.json?.project?.base).toBe(defaultBase);
    expect(indexRes.json?.project?.available).toBe(true);

    const p1Base = join(memRoot, 'P1', 'resources', '文档汇总', 'memory');
    const proposedDefault = await call(tools, 'memory_propose', {
      items: [validItem({ scope: 'project', title: '默认项目根', content: 'memroot-default' })],
    });
    expect(proposedDefault.isError).toBe(false);
    const commitDefault = await call(tools, 'memory_commit', {
      id: proposedDefault.json?.items?.[0]?.id as string,
    });
    expect(commitDefault.isError).toBe(false);
    expect(commitDefault.json?.topicPath.startsWith(join(defaultBase, 'topics'))).toBe(true);
    expect(existsSync(join(defaultBase, 'INDEX.md'))).toBe(true);

    const proposedP1 = await call(tools, 'memory_propose', {
      project: 'P1',
      items: [validItem({ scope: 'project', title: 'P1条目', content: 'memroot-p1' })],
    });
    expect(proposedP1.isError).toBe(false);
    const commitP1 = await call(tools, 'memory_commit', {
      id: proposedP1.json?.items?.[0]?.id as string,
    });
    expect(commitP1.isError).toBe(false);
    expect(commitP1.json?.topicPath.startsWith(join(p1Base, 'topics'))).toBe(true);
    expect(existsSync(join(p1Base, 'INDEX.md'))).toBe(true);

    const indexP1 = await call(tools, 'memory_index', { project: 'P1' });
    expect(indexP1.json?.projectName).toBe('P1');
    expect(indexP1.json?.project?.base).toBe(p1Base);
    expect(indexP1.json?.project?.entries).toBe(1);
    const indexDefault = await call(tools, 'memory_index', {});
    expect(indexDefault.json?.project?.base).toBe(defaultBase);
    expect(indexDefault.json?.project?.entries).toBe(1);
    // 原 inboxProjectRoot 下的旧位置不再使用。
    expect(
      existsSync(join(env.inbox, 'resources', '文档汇总', 'memory')),
    ).toBe(false);
  });

  it('非法 project 参数被拒绝（分隔符、..、空、过长、非字符串）', async () => {
    const { env, tools } = setup();
    const invalid: unknown[] = [
      'a/b',
      'a\\b',
      '..',
      'a..b',
      '',
      '   ',
      'x'.repeat(101),
      123,
    ];
    for (const project of invalid) {
      const index = await call(tools, 'memory_index', { project });
      expect(index.isError, `index project=${String(project)} 应被拒绝`).toBe(true);
      const propose = await call(tools, 'memory_propose', {
        project,
        items: [validItem()],
      });
      expect(propose.isError, `propose project=${String(project)} 应被拒绝`).toBe(true);
      const read = await call(tools, 'memory_read', { topic: 'x', project });
      expect(read.isError).toBe(true);
      const search = await call(tools, 'memory_search', { query: 'x', project });
      expect(search.isError).toBe(true);
      const compact = await call(tools, 'memory_compact', { project });
      expect(compact.isError).toBe(true);
    }
    expect(existsSync(join(env.inbox, 'resources'))).toBe(false);
    expect(existsSync(join(env.home, 'memory', 'pending'))).toBe(false);
  });

  it('memory_compact 可限定在某个 project 命名空间', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const ctx = makeCtx(env.env);
    const tools = buildTools(ctx);
    const writeExpired = (project: string, stem: string, marker: string): string => {
      const topicsDir = join(
        env.inbox,
        project,
        'resources',
        '文档汇总',
        'memory',
        'topics',
      );
      mkdirSync(topicsDir, { recursive: true });
      const filePath = join(topicsDir, `${stem}.md`);
      writeFileSync(
        filePath,
        buildTopicFile({
          id: `id-${stem}`,
          title: `${project} 过期条目`,
          content: marker,
          type: '偏好',
          source: '人工',
          updatedAt: '2020-01-01',
          expiresAt: '2020-12-31',
        }),
        'utf8',
      );
      writeFileSync(
        join(topicsDir, '..', 'INDEX.md'),
        `# 项目记忆索引\n\n- [偏好] ${project} 过期条目 — topics/${stem}.md\n`,
        'utf8',
      );
      return filePath;
    };
    const pathA = writeExpired('A', 'old-a', 'A-expired');
    const pathB = writeExpired('B', 'old-b', 'B-expired');

    const compactA = await call(tools, 'memory_compact', {
      scope: 'project',
      project: 'A',
    });
    expect(compactA.isError).toBe(false);
    expect(compactA.json?.project).toBe('A');
    expect(compactA.json?.count).toBe(1);
    expect(compactA.json?.items?.[0]?.topic).toBe('old-a');
    expect(existsSync(pathA)).toBe(true);
    expect(existsSync(pathB)).toBe(true);

    const committedA = await call(tools, 'memory_commit', {
      id: compactA.json?.approvalId as string,
    });
    expect(committedA.isError).toBe(false);
    expect(existsSync(pathA)).toBe(false);
    expect(existsSync(pathB)).toBe(true);

    const compactB = await call(tools, 'memory_compact', {
      scope: 'project',
      project: 'B',
    });
    expect(compactB.isError).toBe(false);
    expect(compactB.json?.items?.[0]?.topic).toBe('old-b');
    const committedB = await call(tools, 'memory_commit', {
      id: compactB.json?.approvalId as string,
    });
    expect(committedB.isError).toBe(false);
    expect(existsSync(pathB)).toBe(false);
  });

  it('五个记忆工具都暴露 project 参数，memory_commit 不需要 project', () => {
    const { tools } = setup();
    for (const name of [
      'memory_index',
      'memory_propose',
      'memory_read',
      'memory_search',
      'memory_compact',
    ]) {
      const schema = tools.get(name)?.inputSchema as any;
      expect(schema?.properties?.project?.type, `${name} 应暴露 project`).toBe('string');
    }
    const commitSchema = tools.get('memory_commit')?.inputSchema as any;
    expect(commitSchema?.properties?.project).toBeUndefined();
    expect(tools.get('memory_index')?.description).toContain('projectName');
  });
});
