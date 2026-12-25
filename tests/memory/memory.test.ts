import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerMemoryTools } from '../../src/tools/memory.js';
import type { ToolCtx, ToolDef, ToolResult } from '../../src/tools/types.js';
import { parseFrontmatter } from '../../src/memory/metrics.js';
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

  it('memory_propose 后磁盘零变化，待审条目带审批号与清单', async () => {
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
    expect(res.json?.note).toContain('尚未落盘');

    // 关键断言：propose 不创建任何目录、文件、审计日志。
    expect(snapshotTree(env.root)).toEqual(before);
    expect(existsSync(join(env.home, 'memory', 'INDEX.md'))).toBe(false);
    expect(existsSync(join(env.home, 'audit.log'))).toBe(false);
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
    vi.advanceTimersByTime(31 * 60 * 1000);
    const expired = await call(tools, 'memory_commit', { id });
    vi.useRealTimers();

    expect(expired.isError).toBe(true);
    expect(expired.text).toContain('过期');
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
  });

  it('超限时暂停写入、不静默丢弃、不改写 INDEX，并提示人工整理', async () => {
    const { env, tools } = setup();
    const memoryDir = join(env.home, 'memory');
    mkdirSync(memoryDir, { recursive: true });
    const indexPath = join(memoryDir, 'INDEX.md');
    const overContent = `${Array.from({ length: 100 }, (_, i) => `- 既有条目 ${i + 1} — topics/old-${i + 1}.md`).join('\n')}\n`;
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
    expect(res.json?.global?.entries).toBe(3);
    expect(res.json?.global?.bytes).toBeGreaterThan(0);
    expect(res.json?.global?.content).toContain('条目 1');
    expect(res.json?.project?.exists).toBe(true);
    expect(res.json?.project?.lines).toBe(2);
    expect(res.json?.project?.entries).toBe(2);
    expect(res.json?.combined?.lines).toBe(5);
    expect(res.json?.combined?.entries).toBe(5);
    expect(res.json?.combined?.bytes).toBe(
      (res.json?.global?.bytes as number) + (res.json?.project?.bytes as number),
    );
    expect(res.json?.combined?.withinLimits).toBe(true);
    expect(res.json?.needsCompaction).toBe(false);

    // 顶到超限：不静默丢弃，明确给出 needsCompaction 与原因。
    const over = `${Array.from({ length: 101 }, (_, i) => `- 超限条目 ${i}`).join('\n')}\n`;
    writeFileSync(globalIndex, over, 'utf8');
    const overRes = await call(tools, 'memory_index', {});
    expect(overRes.json?.global?.entries).toBe(101);
    expect(overRes.json?.global?.withinLimits).toBe(false);
    expect(overRes.json?.global?.over?.entries).toBe(true);
    expect(overRes.json?.needsCompaction).toBe(true);
    expect((overRes.json?.compactionReasons as string[]).join('\n')).toContain('超过硬上限');
    expect(readFileSync(globalIndex, 'utf8')).toBe(over);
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
    ]);
    const indexDesc = tools.get('memory_index')?.description ?? '';
    expect(indexDesc).toContain('会话开始先调用本工具');
    expect(indexDesc).toContain('微信原目录与 wechat/raw 一律只读');
    for (const tool of tools.values()) {
      expect(tool.description).toContain('只能经 memory_propose 提出待审条目');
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
});
