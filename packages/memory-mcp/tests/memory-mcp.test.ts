import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { buildTopicFile, parseFrontmatter } from '../src/metrics.js';
import { PROJECT_LAYER_MARKER, PROJECT_LAYER_MARKER_CONTENT } from '../src/project.js';
import { createMemoryContext, runTool } from '../src/runtime.js';
import { cleanupStaleLock, lockPathOf } from '../src/service.js';
import { registerMemoryTools } from '../src/tools.js';
import type { MemoryToolCtx, ToolDef, ToolResult } from '../src/types.js';

interface CallResult {
  isError: boolean;
  text: string;
  json: Record<string, any> | null;
}

function buildTools(ctx: MemoryToolCtx): Map<string, ToolDef> {
  return new Map(registerMemoryTools(ctx).map((tool) => [tool.name, tool]));
}

async function call(
  tools: Map<string, ToolDef>,
  ctx: MemoryToolCtx,
  name: string,
  args: Record<string, unknown> = {},
): Promise<CallResult> {
  const tool = tools.get(name);
  if (!tool) throw new Error(`工具未注册：${name}`);
  const result: ToolResult = await runTool(ctx, tool, args);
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

function indexNoteLines(count: number): string {
  return `${Array.from({ length: count }, (_, i) => `- 既有备注 ${i + 1}`).join('\n')}\n`;
}

function readAudit(auditPath: string): Array<Record<string, unknown>> {
  if (!existsSync(auditPath)) return [];
  return readFileSync(auditPath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(root)) return out;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = full.slice(root.length + 1).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        out[`${rel}/`] = 'dir';
        walk(full);
      } else {
        out[rel] = readFileSync(full, 'utf8');
      }
    }
  };
  walk(root);
  return out;
}

interface TestEnv {
  root: string;
  configPath: string;
  globalDir: string;
  projectRoot: string;
  auditPath: string;
  env: NodeJS.ProcessEnv;
  ctx: MemoryToolCtx;
  tools: Map<string, ToolDef>;
  cleanup(): void;
}

function makeTestEnv(overrides: Record<string, unknown> = {}): TestEnv {
  const root = mkdtempSync(join(tmpdir(), 'mmcp-test-'));
  const configPath = join(root, 'config.json');
  const globalDir = join(root, 'global');
  const projectRoot = join(root, 'projects');
  const auditPath = join(root, 'audit.log');
  const config: Record<string, unknown> = {
    globalDir,
    projectRoot,
    auditFile: auditPath,
    memory: { maxLines: 300, maxBytes: 25600 },
    ...overrides,
  };
  if (config.projectRoot === null) delete config.projectRoot;
  writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  const env: NodeJS.ProcessEnv = { MEMORY_MCP_CONFIG: configPath };
  const ctx = createMemoryContext(env);
  return {
    root,
    configPath,
    globalDir,
    projectRoot,
    auditPath,
    env,
    ctx,
    tools: buildTools(ctx),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe('memory-mcp', () => {
  const cleanups: Array<() => void> = [];

  function setup(overrides: Record<string, unknown> = {}, envOverrides: Record<string, string> = {}): TestEnv {
    const testEnv = makeTestEnv(overrides);
    if (Object.keys(envOverrides).length > 0) {
      testEnv.env = { ...testEnv.env, ...envOverrides };
      testEnv.ctx = createMemoryContext(testEnv.env);
      testEnv.tools = buildTools(testEnv.ctx);
    }
    cleanups.push(testEnv.cleanup);
    return testEnv;
  }

  /** 以指定项目根重建 ctx（经 MEMORY_PROJECT_ROOT 注入，不修改 process.env）。 */
  function projectContext(
    testEnv: TestEnv,
    dir: string,
    extra: Partial<MemoryToolCtx> = {},
  ): { ctx: MemoryToolCtx; tools: Map<string, ToolDef> } {
    const ctx = createMemoryContext({ ...testEnv.env, MEMORY_PROJECT_ROOT: dir });
    Object.assign(ctx, extra);
    return { ctx, tools: buildTools(ctx) };
  }

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  it('只注册 5 个工具且名称 / schema / 描述符合新写入模型', () => {
    const { tools } = setup();
    expect([...tools.keys()]).toEqual([
      'memory_index',
      'memory_read',
      'memory_search',
      'memory_write',
      'memory_compact',
    ]);
    for (const [name, tool] of tools) {
      expect(tool.inputSchema.type, `${name} 应为 object schema`).toBe('object');
      const projectProp = (tool.inputSchema as any).properties?.project;
      expect(projectProp, `${name} 应暴露 project`).toBeDefined();
      // project 只接受当前项目根路径：不再限目录名长度，也不限制路径分隔符。
      expect(projectProp.maxLength).toBeUndefined();
      expect(projectProp.minLength).toBeUndefined();
      expect(String(projectProp.description)).toContain('路径');
    }
    expect(tools.has('memory_propose')).toBe(false);
    expect(tools.has('memory_commit')).toBe(false);

    const writeDesc = tools.get('memory_write')?.description ?? '';
    expect(writeDesc).toContain('mode=update');
    expect(writeDesc).toContain('不自动覆盖');
    expect(writeDesc).toContain('trust: untrusted');
    expect(writeDesc).toContain('无人值守');
    expect(writeDesc).toContain('300 行');
    expect(writeDesc).toContain('25600 字节');
    const compactDesc = tools.get('memory_compact')?.description ?? '';
    expect(compactDesc).toContain('.trash');
    expect(compactDesc).toContain('无人值守');
    expect(tools.get('memory_read')?.description).toContain('trust');
    expect(tools.get('memory_index')?.description).toContain('pending');
    expect(tools.get('memory_index')?.description).toContain(
      '项目记忆只属于当前项目，全局记忆跨项目共用',
    );
  });

  it('memory_write add：落盘 topic / INDEX / sources，信任标记与审计正确，不回传全文', async () => {
    const { tools, ctx, globalDir, auditPath, root } = setup();
    const archiveFile = join(root, 'mail', 'msg-001.md');
    const res = await call(tools, ctx, 'memory_write', {
      items: [
        validItem({ title: '报销习惯', content: '线上报销主体内容 manual-marker', topic: 'reimburse' }),
        validItem({
          title: '张会计联系偏好',
          content: '张会计负责报销审核 contact-marker',
          type: '联系人',
          source: '邮件',
          source_path: archiveFile,
          topic: 'zhang',
          updated_at: '2026-12-25',
          expires_at: '2027-12-31',
        }),
      ],
    });
    expect(res.isError).toBe(false);
    expect(res.json?.status).toBe('written');
    expect(res.json?.count).toBe(2);
    expect(res.json?.addedCount).toBe(2);
    expect(res.json?.updatedCount).toBe(0);
    expect(res.json?.deletedCount).toBe(0);
    const entries = res.json?.entries as Array<Record<string, any>>;
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(typeof entry.id).toBe('string');
      expect(typeof entry.title).toBe('string');
      expect(entry.topicPath).toBeTruthy();
      expect(entry.content).toBeUndefined();
    }
    expect(res.text).not.toContain('manual-marker');
    expect(res.text).not.toContain('contact-marker');

    const indexText = readFileSync(join(globalDir, 'INDEX.md'), 'utf8');
    expect(indexText).toContain('- [偏好] 报销习惯 — topics/reimburse.md');
    expect(indexText).toContain('张会计联系偏好');
    expect(indexText).not.toContain('manual-marker');

    const manualText = readFileSync(join(globalDir, 'topics', 'reimburse.md'), 'utf8');
    const manualMeta = parseFrontmatter(manualText).meta;
    expect(manualMeta.type).toBe('偏好');
    expect(manualMeta.source).toBe('人工');
    expect(manualMeta.updated_at).toBe('2026-12-25');
    expect(manualMeta.expires_at).toBe('never');
    expect(typeof manualMeta.id).toBe('string');
    expect(manualMeta.trust).toBeUndefined();
    expect(manualText).not.toContain('trust: untrusted');

    const externalText = readFileSync(join(globalDir, 'topics', 'zhang.md'), 'utf8');
    const externalMeta = parseFrontmatter(externalText).meta;
    expect(externalMeta.source).toBe('邮件');
    expect(externalMeta.trust).toBe('untrusted');
    expect(externalMeta.source_path).toBe(archiveFile);
    expect(externalMeta.expires_at).toBe('2027-12-31');

    const pointerPath = join(globalDir, 'sources', 'zhang.md');
    expect(existsSync(pointerPath)).toBe(true);
    const pointerText = readFileSync(pointerPath, 'utf8');
    expect(pointerText).toContain(archiveFile);
    expect(pointerText).not.toContain('contact-marker');

    const audit = readAudit(auditPath);
    expect(
      audit.filter((record) => record.action === 'memory_write' && record.result === 'ok'),
    ).toHaveLength(2);

    const readManual = await call(tools, ctx, 'memory_read', { topic: 'reimburse' });
    expect(readManual.isError).toBe(false);
    expect(readManual.json?.trust).toBe('trusted');
    expect(readManual.json?.metadata?.trust).toBe('trusted');
    expect(readManual.json?.content).toContain('manual-marker');

    const readExternal = await call(tools, ctx, 'memory_read', { topic: '张会计联系偏好' });
    expect(readExternal.isError).toBe(false);
    expect(readExternal.json?.trust).toBe('untrusted');
    expect(readExternal.json?.metadata?.trust).toBe('untrusted');

    const readByPath = await call(tools, ctx, 'memory_read', { topic: entries[0]?.topicPath as string });
    expect(readByPath.isError).toBe(false);
    expect(readByPath.json?.content).toContain('manual-marker');

    const search = await call(tools, ctx, 'memory_search', { query: 'contact-marker' });
    expect(search.isError).toBe(false);
    expect(search.json?.total).toBeGreaterThanOrEqual(1);
    const topicHit = (search.json?.hits as Array<Record<string, unknown>>).find(
      (hit) => hit.kind === 'topic',
    );
    expect(topicHit?.trust).toBe('untrusted');
    expect(topicHit?.type).toBe('联系人');
    expect(topicHit?.source).toBe('邮件');
    expect(topicHit?.source_path).toBe(archiveFile);

    const pointerSearch = await call(tools, ctx, 'memory_search', { query: 'msg-001.md' });
    const sourceHit = (pointerSearch.json?.hits as Array<Record<string, unknown>>).find(
      (hit) => hit.kind === 'source',
    );
    expect(sourceHit).toBeDefined();
    expect(sourceHit?.trust).toBe('untrusted');
  });

  it('memory_write update / delete：原地更新保留 id，delete 移入 .trash 且可恢复', async () => {
    const { tools, ctx, globalDir, auditPath, root } = setup();
    const archiveFile = join(root, 'mail', 'delete-me.md');
    const added = await call(tools, ctx, 'memory_write', {
      items: [
        validItem({
          title: '旧标题',
          content: '版本A',
          topic: 'demo-topic',
          source: '邮件',
          source_path: archiveFile,
        }),
        validItem({ title: '保留条目', content: '保留内容 keep-marker', topic: 'keep-topic' }),
      ],
    });
    expect(added.isError).toBe(false);
    const topicPath = join(globalDir, 'topics', 'demo-topic.md');
    const pointerPath = join(globalDir, 'sources', 'demo-topic.md');
    const originalId = parseFrontmatter(readFileSync(topicPath, 'utf8')).meta.id;
    expect(typeof originalId).toBe('string');

    const updated = await call(tools, ctx, 'memory_write', {
      items: [
        {
          mode: 'update',
          scope: 'global',
          topic: 'demo-topic',
          title: '新标题',
          content: '版本B update-marker',
          type: '偏好',
          source: '人工',
          updated_at: '2026-12-26',
          expires_at: '2027-06-30',
        },
      ],
    });
    expect(updated.isError).toBe(false);
    expect(updated.json?.updatedCount).toBe(1);
    expect(updated.json?.deletedCount).toBe(0);
    expect(readdirSync(join(globalDir, 'topics')).sort()).toEqual(['demo-topic.md', 'keep-topic.md']);
    const updatedText = readFileSync(topicPath, 'utf8');
    const updatedMeta = parseFrontmatter(updatedText).meta;
    expect(updatedMeta.id).toBe(originalId);
    expect(updatedMeta.updated_at).toBe('2026-12-26');
    expect(updatedMeta.expires_at).toBe('2027-06-30');
    expect(updatedText).toContain('版本B');
    expect(updatedText).not.toContain('版本A');
    expect(updatedText).not.toContain('trust: untrusted');
    // 更新为人工来源后，原外部来源指针被移入 .trash。
    expect(existsSync(pointerPath)).toBe(false);
    const indexAfterUpdate = readFileSync(join(globalDir, 'INDEX.md'), 'utf8');
    const demoLines = indexAfterUpdate
      .split(/\r?\n/)
      .filter((line) => line.includes('topics/demo-topic.md'));
    expect(demoLines).toHaveLength(1);
    expect(demoLines[0]).toContain('新标题');
    expect(indexAfterUpdate).not.toContain('旧标题');

    const readUpdated = await call(tools, ctx, 'memory_read', { topic: 'demo-topic' });
    expect(readUpdated.json?.content).toContain('update-marker');
    expect(readUpdated.json?.metadata?.id).toBe(originalId);

    const deleted = await call(tools, ctx, 'memory_write', {
      items: [{ mode: 'delete', scope: 'global', topic: 'demo-topic' }],
    });
    expect(deleted.isError).toBe(false);
    expect(deleted.json?.deletedCount).toBe(1);
    expect(existsSync(topicPath)).toBe(false);
    expect(existsSync(pointerPath)).toBe(false);
    const indexAfterDelete = readFileSync(join(globalDir, 'INDEX.md'), 'utf8');
    expect(indexAfterDelete).not.toContain('demo-topic');
    expect(indexAfterDelete).toContain('keep-topic');

    const trashDir = join(globalDir, '.trash');
    const trashFiles = readdirSync(trashDir);
    expect(trashFiles.length).toBeGreaterThanOrEqual(2);
    const restoredSource = (deleted.json?.entries as Array<Record<string, any>>)[0];
    expect(typeof restoredSource?.trashPath).toBe('string');
    const trashTopicFile = trashFiles
      .map((name) => join(trashDir, name))
      .find((file) => readFileSync(file, 'utf8').includes('update-marker'));
    expect(trashTopicFile).toBeTruthy();
    // 软删除可恢复：把回收站文件复制回 topics 后可按主题读取。
    copyFileSync(trashTopicFile as string, topicPath);
    const restoredRead = await call(tools, ctx, 'memory_read', { topic: 'demo-topic' });
    expect(restoredRead.isError).toBe(false);
    expect(restoredRead.json?.content).toContain('update-marker');

    // delete 也可用原条目 metadata id 定位。
    const keepRead = await call(tools, ctx, 'memory_read', { topic: 'keep-topic' });
    const keepId = keepRead.json?.metadata?.id as string;
    const deleteById = await call(tools, ctx, 'memory_write', {
      items: [{ mode: 'delete', id: keepId }],
    });
    expect(deleteById.isError).toBe(false);
    expect(existsSync(join(globalDir, 'topics', 'keep-topic.md'))).toBe(false);

    const audit = readAudit(auditPath).filter(
      (record) => record.action === 'memory_write' && record.result === 'ok',
    );
    expect(audit.some((record) => String(record.detail).includes('mode=update'))).toBe(true);
    expect(audit.some((record) => String(record.detail).includes('mode=delete'))).toBe(true);
  });

  it('整批预检：任一条非法 / 目标不存在即整批拒绝，不写任何文件并写 rejected 审计', async () => {
    const { tools, ctx, globalDir, auditPath } = setup();

    for (const field of ['type', 'source', 'updated_at', 'expires_at']) {
      const item = validItem();
      delete item[field];
      const res = await call(tools, ctx, 'memory_write', { items: [item] });
      expect(res.isError, `缺少 ${field} 应被拒绝`).toBe(true);
      expect(res.text).toContain(field);
    }

    const missingPath = await call(tools, ctx, 'memory_write', {
      items: [validItem({ source: '邮件' })],
    });
    expect(missingPath.isError).toBe(true);
    expect(missingPath.text).toContain('source_path');

    const tooLong = await call(tools, ctx, 'memory_write', {
      items: [validItem({ content: '长'.repeat(401) })],
    });
    expect(tooLong.isError).toBe(true);
    expect(tooLong.text).toContain('400');

    const badType = await call(tools, ctx, 'memory_write', {
      items: [validItem({ type: '随便' })],
    });
    expect(badType.isError).toBe(true);

    const secret = await call(tools, ctx, 'memory_write', {
      items: [validItem({ content: '密码：abc123456' })],
    });
    expect(secret.isError).toBe(true);
    expect(secret.text).toContain('敏感明文');

    const tooMany = await call(tools, ctx, 'memory_write', {
      items: Array.from({ length: 21 }, (_, index) =>
        validItem({ title: `条目-${index}`, content: `内容-${index}` }),
      ),
    });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.text).toContain('20');

    // 第一条合法、第二条非法：整批拒绝，第一条也不落盘。
    const mixed = await call(tools, ctx, 'memory_write', {
      items: [
        validItem({ title: '不应落盘', content: 'preflight-marker', topic: 'preflight' }),
        validItem({ title: '缺内容', content: '' }),
      ],
    });
    expect(mixed.isError).toBe(true);
    expect(existsSync(join(globalDir, 'topics'))).toBe(false);
    expect(existsSync(join(globalDir, 'INDEX.md'))).toBe(false);

    // 第一条合法、第二条 delete 目标不存在：整批拒绝。
    const missingTarget = await call(tools, ctx, 'memory_write', {
      items: [
        validItem({ title: '不应落盘二', content: 'preflight-marker-2', topic: 'preflight-2' }),
        { mode: 'delete', scope: 'global', topic: 'no-such-topic' },
      ],
    });
    expect(missingTarget.isError).toBe(true);
    expect(missingTarget.text).toContain('目标不存在');
    expect(existsSync(join(globalDir, 'topics'))).toBe(false);
    expect(existsSync(join(globalDir, 'INDEX.md'))).toBe(false);

    expect(readAudit(auditPath).some((record) => record.result === 'rejected')).toBe(true);
  });

  it('同 topic 去重：add 遇到同名主题或在同批次重复添加一律拒绝并提示改用 update', async () => {
    const { tools, ctx, globalDir } = setup();

    const sameBatch = await call(tools, ctx, 'memory_write', {
      items: [
        validItem({ title: '同名', content: '第一份', topic: 'dup-topic' }),
        validItem({ title: '同名二', content: '第二份', topic: 'dup-topic' }),
      ],
    });
    expect(sameBatch.isError).toBe(true);
    expect(sameBatch.text).toContain('mode=update');
    expect(existsSync(join(globalDir, 'topics'))).toBe(false);

    const first = await call(tools, ctx, 'memory_write', {
      items: [validItem({ title: '同名', content: '第一份', topic: 'dup-topic' })],
    });
    expect(first.isError).toBe(false);

    const second = await call(tools, ctx, 'memory_write', {
      items: [validItem({ title: '同名', content: '第二份', topic: 'dup-topic' })],
    });
    expect(second.isError).toBe(true);
    expect(second.text).toContain('已存在');
    expect(second.text).toContain('mode=update');
    expect(readFileSync(join(globalDir, 'topics', 'dup-topic.md'), 'utf8')).toContain('第一份');
    expect(readFileSync(join(globalDir, 'topics', 'dup-topic.md'), 'utf8')).not.toContain('第二份');
    const indexLines = readFileSync(join(globalDir, 'INDEX.md'), 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.includes('topics/dup-topic.md'));
    expect(indexLines).toHaveLength(1);

    // 不传 topic 时按标题生成的主题同名同样拒绝。
    const byTitleFirst = await call(tools, ctx, 'memory_write', {
      items: [validItem({ title: '按标题同名', content: '标题第一份' })],
    });
    expect(byTitleFirst.isError).toBe(false);
    const byTitleSecond = await call(tools, ctx, 'memory_write', {
      items: [validItem({ title: '按标题同名', content: '标题第二份' })],
    });
    expect(byTitleSecond.isError).toBe(true);
    expect(byTitleSecond.text).toContain('mode=update');

    // 改用 update 可按主题更新。
    const updated = await call(tools, ctx, 'memory_write', {
      items: [
        validItem({
          mode: 'update',
          topic: 'dup-topic',
          title: '同名',
          content: '第三份',
        }),
      ],
    });
    expect(updated.isError).toBe(false);
    expect(readFileSync(join(globalDir, 'topics', 'dup-topic.md'), 'utf8')).toContain('第三份');
  });

  it('容量上限：整批超限拒绝且不静默丢弃，审计记录 limit_exceeded；全局 + 项目合计同口径', async () => {
    // 默认硬上限 300 行：预置 299 行备注后，同批 2 条（+2 行）将超限。
    const { tools, ctx, globalDir, auditPath } = setup();
    mkdirSync(globalDir, { recursive: true });
    const indexPath = join(globalDir, 'INDEX.md');
    const seeded = indexNoteLines(299);
    writeFileSync(indexPath, seeded, 'utf8');
    const over = await call(tools, ctx, 'memory_write', {
      items: [
        validItem({ title: '第一条', content: '内容一', topic: 'a' }),
        validItem({ title: '第二条', content: '内容二', topic: 'b' }),
      ],
    });
    expect(over.isError).toBe(true);
    expect(over.text).toContain('超过上限');
    expect(over.text).toContain('不会静默丢弃');
    expect(readFileSync(indexPath, 'utf8')).toBe(seeded);
    expect(existsSync(join(globalDir, 'topics'))).toBe(false);
    expect(
      readAudit(auditPath).some(
        (record) => record.action === 'memory_write' && record.result === 'limit_exceeded',
      ),
    ).toBe(true);

    // 预置 299 行 + 1 条 = 300 行，恰好不超限。
    const single = await call(tools, ctx, 'memory_write', {
      items: [validItem({ title: '第一条', content: '内容一', topic: 'a' })],
    });
    expect(single.isError).toBe(false);

    // 合计口径：全局 150 行 + 当前项目 151 行各不超限，但合计 301 行超出 300。
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const projectDir = join(env.root, 'projects', 'A');
    const projectBase = join(projectDir, '.memory');
    mkdirSync(env.globalDir, { recursive: true });
    mkdirSync(projectBase, { recursive: true });
    writeFileSync(join(env.globalDir, 'INDEX.md'), indexNoteLines(150), 'utf8');
    writeFileSync(join(projectBase, 'INDEX.md'), indexNoteLines(151), 'utf8');
    // 预置的是本版本项目层：补上标记文件，避免被当作旧版本遗留目录保护。
    writeFileSync(join(projectBase, PROJECT_LAYER_MARKER), PROJECT_LAYER_MARKER_CONTENT, 'utf8');
    const projectEnv: NodeJS.ProcessEnv = { ...env.env, MEMORY_PROJECT_ROOT: projectDir };
    const projectCtx = createMemoryContext(projectEnv);
    const projectTools = buildTools(projectCtx);

    const probe = await call(projectTools, projectCtx, 'memory_index', {});
    expect(probe.json?.global?.withinLimits).toBe(true);
    expect(probe.json?.project?.withinLimits).toBe(true);
    expect(probe.json?.combined?.withinLimits).toBe(false);
    expect(probe.json?.needsCompaction).toBe(true);
    expect((probe.json?.compactionReasons as string[]).join('\n')).toContain('合计');

    const p = await call(projectTools, projectCtx, 'memory_write', {
      items: [
        validItem({
          title: '项目条目',
          content: '项目内容',
          scope: 'project',
          topic: 'project-one',
        }),
      ],
    });
    expect(p.isError).toBe(true);
    expect(p.text).toContain('合计');
    expect(existsSync(join(projectBase, 'topics'))).toBe(false);
  });

  it('过期条目默认读不到、搜不到，includeExpired 时能拿到；写入只告警不拦截', async () => {
    const { tools, ctx, globalDir } = setup();
    const res = await call(tools, ctx, 'memory_write', {
      items: [
        validItem({
          title: '过期条目',
          content: '过期记忆内容 expired-marker',
          expires_at: '2020-01-01',
          topic: 'expired-topic',
        }),
        validItem({
          title: '过期来源指针',
          content: '过期外部来源 expired-source-marker',
          type: '索引指针',
          source: '邮件',
          source_path: join('D:', 'mail', 'expired-mail.md'),
          expires_at: '2019-06-01',
          topic: 'expired-source',
        }),
        validItem({
          title: '有效条目',
          content: '有效记忆内容 valid-marker',
          expires_at: 'never',
          topic: 'valid-topic',
        }),
      ],
    });
    expect(res.isError).toBe(false);
    expect(res.json?.count).toBe(3);
    expect((res.json?.warnings as string[]).join('\n')).toContain('过期');

    const topicPath = join(globalDir, 'topics', 'expired-topic.md');
    const readExpired = await call(tools, ctx, 'memory_read', { topic: '过期条目' });
    expect(readExpired.isError).toBe(true);
    expect(readExpired.text).toContain('过期');
    const readExpiredPath = await call(tools, ctx, 'memory_read', { topic: topicPath });
    expect(readExpiredPath.isError).toBe(true);
    const readIncluded = await call(tools, ctx, 'memory_read', {
      topic: '过期条目',
      includeExpired: true,
    });
    expect(readIncluded.isError).toBe(false);
    expect(readIncluded.json?.content).toContain('expired-marker');

    const readValid = await call(tools, ctx, 'memory_read', { topic: '有效条目' });
    expect(readValid.isError).toBe(false);
    expect(readValid.json?.content).toContain('valid-marker');

    const searchExpired = await call(tools, ctx, 'memory_search', { query: 'expired-marker' });
    expect(searchExpired.json?.total).toBe(0);
    const searchSource = await call(tools, ctx, 'memory_search', { query: 'expired-source-marker' });
    expect(searchSource.json?.total).toBe(0);
    const searchValid = await call(tools, ctx, 'memory_search', { query: 'valid-marker' });
    expect(searchValid.json?.total).toBe(1);

    const searchIncluded = await call(tools, ctx, 'memory_search', {
      query: 'expired-marker',
      includeExpired: true,
    });
    expect(searchIncluded.json?.total).toBeGreaterThanOrEqual(1);
    const sourceIncluded = await call(tools, ctx, 'memory_search', {
      query: 'expired-mail.md',
      includeExpired: true,
    });
    expect(
      (sourceIncluded.json?.hits as Array<Record<string, unknown>>).some(
        (hit) => hit.kind === 'source',
      ),
    ).toBe(true);
  });

  it('无人值守：add / update 允许，delete 与 compact 被本地拒绝并写审计', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const seeded = await call(env.tools, env.ctx, 'memory_write', {
      items: [validItem({ title: '值守条目', content: '原始内容 guarded-marker', topic: 'guard-topic' })],
    });
    expect(seeded.isError).toBe(false);
    const topicPath = join(env.globalDir, 'topics', 'guard-topic.md');

    env.env = { ...env.env, AA_UNATTENDED: '1' };
    const ctx = createMemoryContext(env.env);
    const tools = buildTools(ctx);

    const added = await call(tools, ctx, 'memory_write', {
      items: [validItem({ title: '无人值守新增', content: 'unattended-add-marker', topic: 'unattended-add' })],
    });
    expect(added.isError).toBe(false);
    const updated = await call(tools, ctx, 'memory_write', {
      items: [
        {
          mode: 'update',
          topic: 'unattended-add',
          title: '无人值守更新',
          content: 'unattended-update-marker',
          type: '偏好',
          source: '人工',
          updated_at: '2026-12-26',
          expires_at: 'never',
        },
      ],
    });
    expect(updated.isError).toBe(false);

    const deleted = await call(tools, ctx, 'memory_write', {
      items: [{ mode: 'delete', scope: 'global', topic: 'guard-topic' }],
    });
    expect(deleted.isError).toBe(true);
    expect(deleted.text).toContain('无人值守');
    expect(existsSync(topicPath)).toBe(true);
    expect(readFileSync(topicPath, 'utf8')).toContain('guarded-marker');

    const compacted = await call(tools, ctx, 'memory_compact', { scope: 'global' });
    expect(compacted.isError).toBe(true);
    expect(compacted.text).toContain('无人值守');

    const audit = readAudit(env.auditPath);
    expect(
      audit.some(
        (record) =>
          record.action === 'memory_write:delete' &&
          record.target === 'unattended' &&
          record.result === 'denied',
      ),
    ).toBe(true);
    expect(
      audit.some(
        (record) =>
          record.action === 'memory_compact' &&
          record.target === 'unattended' &&
          record.result === 'denied',
      ),
    ).toBe(true);
  });

  it('两个项目根互不可见（项目记忆只属于当前项目），全局跨项目共用且配额各自独立', async () => {
    const env = setup();
    const projectA = join(env.root, 'projects', 'projA');
    const projectB = join(env.root, 'projects', 'projB');
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    const baseOf = (dir: string): string => join(dir, '.memory');
    mkdirSync(baseOf(projectA), { recursive: true });
    mkdirSync(baseOf(projectB), { recursive: true });
    // 默认硬上限 300 行：projA 预置 299 行备注，写入 1 条恰好占满 300 行，再写一条将超出。
    writeFileSync(join(baseOf(projectA), 'INDEX.md'), indexNoteLines(299), 'utf8');
    // 预置的是本版本项目层：补上标记文件，避免被当作旧版本遗留目录保护。
    writeFileSync(join(baseOf(projectA), PROJECT_LAYER_MARKER), PROJECT_LAYER_MARKER_CONTENT, 'utf8');

    const A = projectContext(env, projectA);
    const B = projectContext(env, projectB);

    const a1 = await call(A.tools, A.ctx, 'memory_write', {
      items: [
        validItem({
          title: 'A 项目条目',
          content: 'alpha-marker A项目内容',
          scope: 'project',
          topic: 'shared-topic',
        }),
      ],
    });
    expect(a1.isError).toBe(false);
    const aPath = join(baseOf(projectA), 'topics', 'shared-topic.md');
    expect(existsSync(aPath)).toBe(true);

    // A 占满自己配额（再写一条将超出项目层上限）。
    const a2 = await call(A.tools, A.ctx, 'memory_write', {
      items: [
        validItem({
          title: 'A 第二条',
          content: 'alpha-second',
          scope: 'project',
          topic: 'second-topic',
        }),
      ],
    });
    expect(a2.isError).toBe(true);
    expect(a2.text).toContain('超过上限');

    // B 独立计算配额，不受 A 占用影响。
    const b1 = await call(B.tools, B.ctx, 'memory_write', {
      items: [
        validItem({
          title: 'B 项目条目',
          content: 'beta-marker B项目内容',
          scope: 'project',
          topic: 'shared-topic',
        }),
      ],
    });
    expect(b1.isError).toBe(false);
    const bPath = join(baseOf(projectB), 'topics', 'shared-topic.md');
    expect(existsSync(bPath)).toBe(true);
    const b2 = await call(B.tools, B.ctx, 'memory_write', {
      items: [
        validItem({
          title: 'B 第二条',
          content: 'beta-second',
          scope: 'project',
          topic: 'second-topic',
        }),
      ],
    });
    expect(b2.isError).toBe(false);

    // 项目 A 写 → A 读得到、B 读不到（B 的 project 层只看自己的目录）。
    const readA = await call(A.tools, A.ctx, 'memory_read', {
      topic: 'shared-topic',
      scope: 'project',
    });
    expect(readA.isError).toBe(false);
    expect(readA.json?.content).toContain('alpha-marker');
    expect(readA.json?.path).toBe(aPath);
    const readB = await call(B.tools, B.ctx, 'memory_read', {
      topic: 'shared-topic',
      scope: 'project',
    });
    expect(readB.isError).toBe(false);
    expect(readB.json?.content).toContain('beta-marker');
    expect(readB.json?.path).toBe(bPath);
    const readSecondOnA = await call(A.tools, A.ctx, 'memory_read', {
      topic: 'second-topic',
      scope: 'project',
    });
    expect(readSecondOnA.isError).toBe(true);

    const searchWrong = await call(B.tools, B.ctx, 'memory_search', {
      query: 'alpha-marker',
      scope: 'project',
    });
    expect(searchWrong.json?.total).toBe(0);
    const searchWrongA = await call(A.tools, A.ctx, 'memory_search', {
      query: 'beta-marker',
      scope: 'project',
    });
    expect(searchWrongA.json?.total).toBe(0);

    // 全局层跨项目共用：B 写全局，A、B 都能读到。
    const globalWrite = await call(B.tools, B.ctx, 'memory_write', {
      items: [validItem({ title: '全局条目', content: 'global-marker 全局共用', topic: 'global-topic' })],
    });
    expect(globalWrite.isError).toBe(false);
    const readGlobalA = await call(A.tools, A.ctx, 'memory_read', {
      topic: 'global-topic',
      scope: 'global',
    });
    expect(readGlobalA.isError).toBe(false);
    expect(readGlobalA.json?.content).toContain('global-marker');
    const readGlobalB = await call(B.tools, B.ctx, 'memory_read', {
      topic: 'global-topic',
      scope: 'global',
    });
    expect(readGlobalB.json?.content).toContain('global-marker');

    const indexA = await call(A.tools, A.ctx, 'memory_index', {});
    expect(indexA.json?.currentProject?.source).toBe('env');
    expect(String(indexA.json?.currentProject?.root).toLowerCase()).toBe(
      resolve(projectA).toLowerCase(),
    );
    expect(indexA.json?.project?.base).toBe(baseOf(projectA));
    expect(indexA.json?.project?.available).toBe(true);
    expect(indexA.json?.global?.exists).toBe(true);
  });

  it('判定失败时仅全局可用，项目层报告不可用并给出原因', async () => {
    const env = setup();
    env.ctx.getCwd = () => dirname(process.execPath);
    const projectWrite = await call(env.tools, env.ctx, 'memory_write', {
      items: [validItem({ scope: 'project', title: '项目条目', content: '内容' })],
    });
    expect(projectWrite.isError).toBe(true);
    expect(projectWrite.text).toContain('MEMORY_PROJECT_ROOT');
    expect(projectWrite.text).toContain('roots');
    expect(projectWrite.text).toContain('project');

    const globalWrite = await call(env.tools, env.ctx, 'memory_write', {
      items: [validItem({ title: '全局条目', content: '全局内容' })],
    });
    expect(globalWrite.isError).toBe(false);

    const indexRes = await call(env.tools, env.ctx, 'memory_index', {});
    expect(indexRes.isError).toBe(false);
    expect(indexRes.json?.global?.exists).toBe(true);
    expect(indexRes.json?.currentProject).toBe(null);
    expect(typeof indexRes.json?.currentProjectReason).toBe('string');
    expect(indexRes.json?.project?.available).toBe(false);
    expect(indexRes.json?.project?.base).toBe(null);
    expect(typeof indexRes.json?.project?.reason).toBe('string');
    expect((indexRes.json?.warnings as string[]).join('\n')).toContain('MEMORY_PROJECT_ROOT');
  });

  it('判定失败时 scope=project 的读写全部报错拒绝且零落盘（不创建任何目录或文件）', async () => {
    const env = setup();
    mkdirSync(env.globalDir, { recursive: true });
    env.ctx.getCwd = () => dirname(process.execPath);
    const before = snapshotTree(env.root);

    const write = await call(env.tools, env.ctx, 'memory_write', {
      items: [validItem({ scope: 'project', title: '项目条目', content: '内容' })],
    });
    expect(write.isError).toBe(true);
    expect(write.text).toContain('MEMORY_PROJECT_ROOT');

    const read = await call(env.tools, env.ctx, 'memory_read', { topic: 'any', scope: 'project' });
    expect(read.isError).toBe(true);
    expect(read.text).toContain('MEMORY_PROJECT_ROOT');

    const search = await call(env.tools, env.ctx, 'memory_search', {
      query: 'any',
      scope: 'project',
    });
    expect(search.isError).toBe(true);
    expect(search.text).toContain('MEMORY_PROJECT_ROOT');

    const compact = await call(env.tools, env.ctx, 'memory_compact', { scope: 'project' });
    expect(compact.isError).toBe(true);
    expect(compact.text).toContain('MEMORY_PROJECT_ROOT');

    const indexRes = await call(env.tools, env.ctx, 'memory_index', {});
    expect(indexRes.isError).toBe(false);
    expect(indexRes.json?.currentProject).toBe(null);
    expect(indexRes.json?.project?.available).toBe(false);

    expect(snapshotTree(env.root)).toEqual(before);
  });

  it('项目身份判定来源：env → roots → cwd 优先顺序与每次调用重新解析（不缓存）', async () => {
    const env = setup();
    const envDir = join(env.root, 'p-env');
    const rootsDir = join(env.root, 'p-roots');
    const cwdDir = join(env.root, 'p-cwd');
    mkdirSync(envDir, { recursive: true });
    mkdirSync(rootsDir, { recursive: true });
    mkdirSync(cwdDir, { recursive: true });

    // env 优先于 roots 与 cwd。
    const envCtx = createMemoryContext({ ...env.env, MEMORY_PROJECT_ROOT: envDir });
    envCtx.listRoots = async () => [{ uri: pathToFileURL(rootsDir).href }];
    envCtx.getCwd = () => cwdDir;
    const envIndex = await call(buildTools(envCtx), envCtx, 'memory_index', {});
    expect(envIndex.isError).toBe(false);
    expect(envIndex.json?.currentProject?.source).toBe('env');
    expect(String(envIndex.json?.currentProject?.root).toLowerCase()).toBe(
      resolve(envDir).toLowerCase(),
    );

    // 无 env 时 roots 优先于 cwd（file:// URI 转路径）。
    const rootsCtx = createMemoryContext(env.env);
    rootsCtx.listRoots = async () => [{ uri: pathToFileURL(rootsDir).href }];
    rootsCtx.getCwd = () => cwdDir;
    const rootsIndex = await call(buildTools(rootsCtx), rootsCtx, 'memory_index', {});
    expect(rootsIndex.isError).toBe(false);
    expect(rootsIndex.json?.currentProject?.source).toBe('roots');
    expect(String(rootsIndex.json?.currentProject?.root).toLowerCase()).toBe(
      resolve(rootsDir).toLowerCase(),
    );

    // 无 env、roots 失败 / 空时回退 cwd；且同一 ctx 第二次调用重新解析（不缓存）。
    const cwdCtx = createMemoryContext(env.env);
    cwdCtx.listRoots = async () => {
      throw new Error('roots 不可用');
    };
    let currentCwd = cwdDir;
    cwdCtx.getCwd = () => currentCwd;
    const cwdTools = buildTools(cwdCtx);
    const cwdIndex = await call(cwdTools, cwdCtx, 'memory_index', {});
    expect(cwdIndex.isError).toBe(false);
    expect(cwdIndex.json?.currentProject?.source).toBe('cwd');
    expect(String(cwdIndex.json?.currentProject?.root).toLowerCase()).toBe(
      resolve(cwdDir).toLowerCase(),
    );
    currentCwd = envDir;
    const reResolved = await call(cwdTools, cwdCtx, 'memory_index', {});
    expect(reResolved.isError).toBe(false);
    expect(reResolved.json?.currentProject?.source).toBe('cwd');
    expect(String(reResolved.json?.currentProject?.root).toLowerCase()).toBe(
      resolve(envDir).toLowerCase(),
    );

    // roots 返回空列表同样回退 cwd。
    const emptyRootsCtx = createMemoryContext(env.env);
    emptyRootsCtx.listRoots = async () => [];
    emptyRootsCtx.getCwd = () => cwdDir;
    const emptyRootsIndex = await call(buildTools(emptyRootsCtx), emptyRootsCtx, 'memory_index', {});
    expect(emptyRootsIndex.json?.currentProject?.source).toBe('cwd');
  });

  it('显式 project 参数：只接受路径、须等于当前项目根，自动判定失败时作为兜底', async () => {
    const env = setup();
    const projectA = join(env.root, 'projects', 'projA');
    const projectB = join(env.root, 'projects', 'projB');
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    const A = projectContext(env, projectA);

    // 路径须等于自动判定的当前项目根；相等时确认通过。
    const confirmed = await call(A.tools, A.ctx, 'memory_index', { project: projectA });
    expect(confirmed.isError).toBe(false);
    expect(confirmed.json?.currentProject?.source).toBe('env');
    expect(String(confirmed.json?.currentProject?.root).toLowerCase()).toBe(
      resolve(projectA).toLowerCase(),
    );

    // 别的项目根：报错「项目记忆只属于当前项目」。
    const otherProject = await call(A.tools, A.ctx, 'memory_index', { project: projectB });
    expect(otherProject.isError).toBe(true);
    expect(otherProject.text).toContain('项目记忆只属于当前项目');

    // 只接受路径：项目名、相对路径、非字符串、空字符串均拒绝。
    for (const invalid of ['projA', 'a/b', '..', '', '   ', 123]) {
      const rejected = await call(A.tools, A.ctx, 'memory_index', { project: invalid });
      expect(rejected.isError, `project=${String(invalid)} 应被拒绝`).toBe(true);
    }

    // 自动判定失败时，显式路径作为兜底来源（source=argument）。
    const failCtx = createMemoryContext(env.env);
    failCtx.getCwd = () => dirname(process.execPath);
    const failTools = buildTools(failCtx);
    const fallback = await call(failTools, failCtx, 'memory_index', { project: projectA });
    expect(fallback.isError).toBe(false);
    expect(fallback.json?.currentProject?.source).toBe('argument');
    expect(String(fallback.json?.currentProject?.root).toLowerCase()).toBe(
      resolve(projectA).toLowerCase(),
    );
    expect(fallback.json?.project?.available).toBe(true);
    expect(fallback.json?.project?.base).toBe(join(projectA, '.memory'));

    const fallbackWrite = await call(failTools, failCtx, 'memory_write', {
      project: projectA,
      items: [
        validItem({
          scope: 'project',
          title: '兜底写入',
          content: 'fallback-marker',
          topic: 'fallback-topic',
        }),
      ],
    });
    expect(fallbackWrite.isError).toBe(false);
    expect(existsSync(join(projectA, '.memory', 'topics', 'fallback-topic.md'))).toBe(true);

    // 显式路径自身也必须可用（不存在 / 被排除的目录拒绝）。
    const badExplicit = await call(failTools, failCtx, 'memory_index', {
      project: join(env.root, 'no-such-project'),
    });
    expect(badExplicit.isError).toBe(true);
  });

  it('cwd 兜底安全检查：拒绝安装目录 / globalDir 及其父子 / 文件系统根 / 不存在的目录', async () => {
    const env = setup();
    const projectRoot = env.projectRoot;
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(env.globalDir, { recursive: true });
    mkdirSync(join(env.globalDir, 'child'), { recursive: true });

    const checkRejected = async (cwdValue: string, expectedHint: string): Promise<void> => {
      const ctx = createMemoryContext(env.env);
      ctx.getCwd = () => cwdValue;
      const res = await call(buildTools(ctx), ctx, 'memory_index', {});
      expect(res.isError).toBe(false);
      expect(res.json?.currentProject, `cwd=${cwdValue} 应被拒绝`).toBe(null);
      const reasonText = `${res.json?.currentProjectReason ?? ''}\n${(
        res.json?.warnings as string[]
      ).join('\n')}`;
      expect(reasonText).toContain(expectedHint);
    };

    await checkRejected(dirname(process.execPath), '安装目录');
    await checkRejected(env.globalDir, 'globalDir');
    await checkRejected(join(env.globalDir, 'child'), 'globalDir');
    await checkRejected(env.root, 'globalDir');
    await checkRejected(parse(projectRoot).root, '文件系统根目录');
    await checkRejected(join(env.root, 'missing-dir'), '目录不存在');

    // env 显式指向不可用目录：不再回退 cwd，判定失败并说明 MEMORY_PROJECT_ROOT 不可用。
    const validCwd = join(env.root, 'valid-project');
    mkdirSync(validCwd, { recursive: true });
    const envCtx = createMemoryContext({
      ...env.env,
      MEMORY_PROJECT_ROOT: join(env.root, 'missing-env-project'),
    });
    envCtx.getCwd = () => validCwd;
    const envIndex = await call(buildTools(envCtx), envCtx, 'memory_index', {});
    expect(envIndex.isError).toBe(false);
    expect(envIndex.json?.currentProject).toBe(null);
    expect(String(envIndex.json?.currentProjectReason)).toContain('MEMORY_PROJECT_ROOT');

    // 对照：合法存在的项目目录可作为 cwd 来源。
    const okCtx = createMemoryContext(env.env);
    okCtx.getCwd = () => validCwd;
    const okIndex = await call(buildTools(okCtx), okCtx, 'memory_index', {});
    expect(okIndex.json?.currentProject?.source).toBe('cwd');
  });

  it('已废弃 projectRoot：仅当新项目层目录会与旧项目层记忆目录重合时拒绝；带本版本标记的目录不算旧数据', async () => {
    // 1) 没有旧数据：旧 projectRoot 本身可以作为当前项目根（默认 .memory 不与旧目录重合）。
    const plain = setup();
    mkdirSync(plain.projectRoot, { recursive: true });
    const plainCtx = createMemoryContext(plain.env);
    plainCtx.getCwd = () => plain.projectRoot;
    const plainIndex = await call(buildTools(plainCtx), plainCtx, 'memory_index', {});
    expect(plainIndex.isError).toBe(false);
    expect(plainIndex.json?.currentProject?.source).toBe('cwd');
    expect(String(plainIndex.json?.currentProject?.root)).toBe(resolve(plain.projectRoot));

    // 2) 旧目录存在且会重合（projectSubdir 仍是旧名 memory）：拒绝且零落盘。
    const overlap = setup({ projectSubdir: 'memory' });
    const legacyDir = join(overlap.projectRoot, 'memory');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'INDEX.md'), indexNoteLines(1), 'utf8');
    const before = snapshotTree(overlap.projectRoot);
    const overlapCtx = createMemoryContext(overlap.env);
    overlapCtx.getCwd = () => overlap.projectRoot;
    const overlapIndex = await call(buildTools(overlapCtx), overlapCtx, 'memory_index', {});
    expect(overlapIndex.isError).toBe(false);
    expect(overlapIndex.json?.currentProject).toBe(null);
    expect(String(overlapIndex.json?.currentProjectReason)).toContain('旧项目层记忆目录');
    expect(snapshotTree(overlap.projectRoot)).toEqual(before);

    // 3) 同一目录带本版本标记：视为本版本项目层，不再当旧数据拒绝。
    writeFileSync(
      join(legacyDir, '.memory-mcp-layer.json'),
      '{"kind":"project-layer","schema":1}\n',
      'utf8',
    );
    const markedCtx = createMemoryContext(overlap.env);
    markedCtx.getCwd = () => overlap.projectRoot;
    const markedIndex = await call(buildTools(markedCtx), markedCtx, 'memory_index', {});
    expect(markedIndex.isError).toBe(false);
    expect(markedIndex.json?.currentProject?.source).toBe('cwd');
  });

  it('projectSubdir 默认 .memory；旧配置显式 projectSubdir 沿用其值', async () => {
    const env = setup();
    const projectDir = join(env.root, 'projects', 'projDefault');
    mkdirSync(projectDir, { recursive: true });
    const A = projectContext(env, projectDir);
    const indexA = await call(A.tools, A.ctx, 'memory_index', {});
    expect(indexA.json?.project?.base).toBe(join(projectDir, '.memory'));

    const legacyEnv = setup({ projectSubdir: 'memory' });
    const legacyProject = join(legacyEnv.root, 'projects', 'projLegacy');
    mkdirSync(legacyProject, { recursive: true });
    const L = projectContext(legacyEnv, legacyProject);
    const indexL = await call(L.tools, L.ctx, 'memory_index', {});
    expect(indexL.json?.project?.base).toBe(join(legacyProject, 'memory'));
  });

  it('项目目录初始化：.gitignore 仅在首次写入时创建（内容为 *）且不覆盖已有文件；只读工具不创建目录', async () => {
    const env = setup();
    const projectDir = join(env.root, 'projects', 'projInit');
    mkdirSync(projectDir, { recursive: true });
    const A = projectContext(env, projectDir);
    const projectBase = join(projectDir, '.memory');

    // memory_index / memory_read / memory_search 不创建目录。
    const indexRes = await call(A.tools, A.ctx, 'memory_index', {});
    expect(indexRes.isError).toBe(false);
    expect(existsSync(projectBase)).toBe(false);
    await call(A.tools, A.ctx, 'memory_read', { topic: 'nothing', scope: 'project' });
    expect(existsSync(projectBase)).toBe(false);
    await call(A.tools, A.ctx, 'memory_search', { query: 'nothing', scope: 'project' });
    expect(existsSync(projectBase)).toBe(false);

    // 只写全局层不会初始化项目目录。
    const globalOnly = await call(A.tools, A.ctx, 'memory_write', {
      items: [validItem({ title: '全局条目', content: 'global-only', topic: 'global-only' })],
    });
    expect(globalOnly.isError).toBe(false);
    expect(existsSync(projectBase)).toBe(false);

    // 首次写项目层：创建 topics / sources / .gitignore。
    const first = await call(A.tools, A.ctx, 'memory_write', {
      items: [
        validItem({ scope: 'project', title: '项目一条', content: 'first', topic: 'first-topic' }),
      ],
    });
    expect(first.isError).toBe(false);
    expect(existsSync(join(projectBase, 'topics'))).toBe(true);
    expect(existsSync(join(projectBase, 'sources'))).toBe(true);
    const gitignorePath = join(projectBase, '.gitignore');
    expect(existsSync(gitignorePath)).toBe(true);
    expect(readFileSync(gitignorePath, 'utf8').trim()).toBe('*');

    // 已有 .gitignore 不被覆盖。
    writeFileSync(gitignorePath, '# custom\n*\n', 'utf8');
    const second = await call(A.tools, A.ctx, 'memory_write', {
      items: [
        validItem({ scope: 'project', title: '项目二条', content: 'second', topic: 'second-topic' }),
      ],
    });
    expect(second.isError).toBe(false);
    expect(readFileSync(gitignorePath, 'utf8')).toBe('# custom\n*\n');
  });

  it('旧项目层目录只在 memory_index 一次性提示（不迁移、不删除、不修改）', async () => {
    const env = setup({ projectSubdir: 'memory' });
    const projectRoot = env.projectRoot;
    const direct = join(projectRoot, 'memory');
    const nested = join(projectRoot, 'Wk410', 'memory');
    mkdirSync(direct, { recursive: true });
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(direct, 'INDEX.md'), indexNoteLines(2), 'utf8');
    writeFileSync(join(nested, 'INDEX.md'), indexNoteLines(2), 'utf8');
    const before = snapshotTree(projectRoot);

    const first = await call(env.tools, env.ctx, 'memory_index', {});
    expect(first.isError).toBe(false);
    const notices = (first.json?.notices as string[]).join('\n');
    expect(notices).toContain('旧项目层记忆未自动迁移');
    expect(notices).toContain(direct);
    expect(notices).toContain(nested);
    expect(snapshotTree(projectRoot)).toEqual(before);

    const second = await call(env.tools, env.ctx, 'memory_index', {});
    expect((second.json?.notices as string[]).join('\n')).not.toContain('旧项目层记忆未自动迁移');
    expect(snapshotTree(projectRoot)).toEqual(before);
  });

  it('回收站：项目层删除的文件名带项目根 slug 前缀，仍落在全局 <globalDir>/.trash', async () => {
    const env = setup();
    const projectDir = join(env.root, 'projects', 'projTrash');
    mkdirSync(projectDir, { recursive: true });
    const A = projectContext(env, projectDir);
    const added = await call(A.tools, A.ctx, 'memory_write', {
      items: [
        validItem({ scope: 'project', title: '待删除', content: 'trash-marker', topic: 'trash-me' }),
      ],
    });
    expect(added.isError).toBe(false);
    const deleted = await call(A.tools, A.ctx, 'memory_write', {
      items: [{ mode: 'delete', scope: 'project', topic: 'trash-me' }],
    });
    expect(deleted.isError).toBe(false);
    const trashDir = join(env.globalDir, '.trash');
    const trashNames = readdirSync(trashDir);
    expect(trashNames).toHaveLength(1);
    const trashName = trashNames[0] as string;
    expect(trashName).toContain('projTrash');
    expect(trashName.endsWith('-trash-me.md')).toBe(true);
    expect(existsSync(join(projectDir, '.memory', 'topics', 'trash-me.md'))).toBe(false);
  });

  it('一次性提示：忽略旧 pending/ 目录并提示清理，检测旧版记忆目录但不自动迁移', async () => {
    const { tools, ctx, globalDir, projectRoot } = setup();
    const pendingDir = join(globalDir, 'pending');
    mkdirSync(pendingDir, { recursive: true });
    writeFileSync(join(pendingDir, 'apr_demo.json'), '{"version":1}', 'utf8');
    const legacyProjectDir = join(projectRoot, 'resources', '文档汇总', 'memory');
    mkdirSync(legacyProjectDir, { recursive: true });
    const beforeLegacy = snapshotTree(legacyProjectDir);

    const first = await call(tools, ctx, 'memory_index', {});
    expect(first.isError).toBe(false);
    expect(first.json?.pending).toBeUndefined();
    const notices = first.json?.notices as string[];
    expect(notices).toHaveLength(2);
    expect(notices.join('\n')).toContain('pending');
    expect(notices.join('\n')).toContain('不会自动迁移');
    expect(notices.join('\n')).toContain(legacyProjectDir);
    expect((first.json?.warnings as string[]).join('\n')).toContain('pending');
    // pending 目录仅被忽略，不被自动删除；旧目录不被自动迁移。
    expect(existsSync(pendingDir)).toBe(true);
    expect(snapshotTree(legacyProjectDir)).toEqual(beforeLegacy);

    const second = await call(tools, ctx, 'memory_index', {});
    expect((second.json?.notices as string[]).length).toBe(0);
    expect((second.json?.warnings as string[]).join('\n')).not.toContain('pending');
  });

  it('独占锁：写入期间遇 .lock 拒绝并写审计；陈旧锁（>10 分钟）自动清理', async () => {
    const { tools, ctx, globalDir, auditPath } = setup();
    mkdirSync(globalDir, { recursive: true });
    const lockPath = lockPathOf(globalDir);

    // 陈旧锁清理函数直接验证。
    writeFileSync(lockPath, '{}', 'utf8');
    expect(cleanupStaleLock(globalDir)).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
    const oldTime = new Date(Date.now() - 11 * 60 * 1000);
    utimesSync(lockPath, oldTime, oldTime);
    expect(cleanupStaleLock(globalDir)).toBe(true);
    expect(existsSync(lockPath)).toBe(false);

    // 新锁存在时写入超时拒绝，不落盘并写 rejected 审计。
    writeFileSync(lockPath, '{"pid":1}', 'utf8');
    const blocked = await call(tools, ctx, 'memory_write', {
      items: [validItem({ title: '锁阻塞', content: 'locked-marker', topic: 'locked-topic' })],
    });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain('占用');
    expect(existsSync(join(globalDir, 'topics'))).toBe(false);
    expect(
      readAudit(auditPath).some(
        (record) => record.action === 'memory_write' && record.result === 'rejected',
      ),
    ).toBe(true);

    // 把锁改为陈旧后，写入自动清理陈旧锁并成功。
    utimesSync(lockPath, oldTime, oldTime);
    const wrote = await call(tools, ctx, 'memory_write', {
      items: [validItem({ title: '锁后写入', content: 'unlocked-marker', topic: 'unlocked-topic' })],
    });
    expect(wrote.isError).toBe(false);
    expect(existsSync(join(globalDir, 'topics', 'unlocked-topic.md'))).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  it('配置：零配置默认值、热加载生效、无效配置沿用上次有效配置', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mmcp-cfg-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const defaults = loadConfig({ MEMORY_MCP_CONFIG: join(root, 'missing.json') });
    expect(defaults.configured).toBe(true);
    expect(defaults.memory).toEqual({ maxLines: 300, maxBytes: 25600 });
    expect(defaults.projectSubdir).toBe('.memory');
    expect(defaults.globalDir.replace(/\\/g, '/')).toContain('/.memory-mcp/memory');
    expect(defaults.auditFile.replace(/\\/g, '/')).toContain('/.memory-mcp/audit.log');
    expect('proposalTtlHours' in defaults.memory).toBe(false);

    const invalid = loadConfig({ MEMORY_MCP_CONFIG: join(root, 'invalid.json') });
    expect(invalid.configured).toBe(true); // 文件不存在仍是零配置默认值
    writeFileSync(join(root, 'invalid.json'), JSON.stringify({ projectSubdir: '../escape' }), 'utf8');
    const bad = loadConfig({ MEMORY_MCP_CONFIG: join(root, 'invalid.json') });
    expect(bad.configured).toBe(false);
    expect(String(bad.error)).toContain('projectSubdir');

    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    mkdirSync(env.globalDir, { recursive: true });
    const globalIndexPath = join(env.globalDir, 'INDEX.md');
    // 预置 297 行 + 首次写入 1 条 = 298 行（默认上限 300 内）。
    writeFileSync(globalIndexPath, indexNoteLines(297), 'utf8');
    const first = await call(env.tools, env.ctx, 'memory_write', {
      items: [validItem({ title: '热加载一', content: 'hot-one', topic: 'hot-one' })],
    });
    expect(first.isError).toBe(false);
    expect(env.ctx.config.memory.maxLines).toBe(300);

    // 再写 2 条到 300 行；第 301 行在默认上限下被拒。
    const fill = await call(env.tools, env.ctx, 'memory_write', {
      items: [
        validItem({ title: '热加载填充甲', content: 'fill-a', topic: 'hot-fill-a' }),
        validItem({ title: '热加载填充乙', content: 'fill-b', topic: 'hot-fill-b' }),
      ],
    });
    expect(fill.isError).toBe(false);
    const capped = await call(env.tools, env.ctx, 'memory_write', {
      items: [validItem({ title: '热加载二', content: 'hot-two', topic: 'hot-two' })],
    });
    expect(capped.isError).toBe(true);
    expect(capped.text).toContain('超过上限');

    // 修改配置为 maxLines=350 并刷新 mtime：下一次调用自动热加载后放行第 301 行。
    const updatedConfig = {
      globalDir: env.globalDir,
      projectRoot: env.projectRoot,
      auditFile: env.auditPath,
      memory: { maxLines: 350, maxBytes: 25600 },
    };
    writeFileSync(env.configPath, JSON.stringify(updatedConfig, null, 2), 'utf8');
    const future = new Date(Date.now() + 5000);
    utimesSync(env.configPath, future, future);
    const indexRes = await call(env.tools, env.ctx, 'memory_index', {});
    expect(env.ctx.config.memory.maxLines).toBe(350);
    expect(indexRes.json?.limits?.lines).toBe(350);

    const unblocked = await call(env.tools, env.ctx, 'memory_write', {
      items: [validItem({ title: '热加载二', content: 'hot-two', topic: 'hot-two' })],
    });
    expect(unblocked.isError).toBe(false);
    expect(readFileSync(globalIndexPath, 'utf8')).toContain('热加载二');

    // 写入非法配置：热加载失败，沿用上次有效配置（maxLines 仍为 350）。
    writeFileSync(env.configPath, '{ not json', 'utf8');
    const later = new Date(Date.now() + 10000);
    utimesSync(env.configPath, later, later);
    const afterBad = await call(env.tools, env.ctx, 'memory_index', {});
    expect(afterBad.isError).toBe(false);
    expect(env.ctx.config.memory.maxLines).toBe(350);
    expect((afterBad.json?.warnings as string[]).join('\n')).toContain('配置未生效');
  });

  it('memory_compact：直接清理过期与重复条目，移入 .trash 并写审计，二次调用无操作', async () => {
    const { tools, ctx, globalDir, auditPath } = setup();
    const topicsDir = join(globalDir, 'topics');
    const sourcesDir = join(globalDir, 'sources');
    mkdirSync(topicsDir, { recursive: true });
    mkdirSync(sourcesDir, { recursive: true });
    const writeTopic = (
      fileName: string,
      params: {
        id: string;
        title: string;
        content: string;
        updatedAt: string;
        expiresAt: string;
        source?: '人工' | '邮件';
        sourcePath?: string;
      },
    ): void => {
      writeFileSync(
        join(topicsDir, fileName),
        buildTopicFile({
          id: params.id,
          title: params.title,
          content: params.content,
          type: '偏好',
          source: params.source ?? '人工',
          ...(params.sourcePath ? { sourcePath: params.sourcePath } : {}),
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
      source: '邮件',
      sourcePath: 'D:/mail/demo.md',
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
    writeFileSync(join(sourcesDir, 'old-item.md'), '旧指针', 'utf8');
    const indexLines = [
      '# 全局记忆索引',
      '',
      '- [偏好] 正式标题 — topics/demo.md',
      '- [偏好] 最新重复 — topics/demo-aaaaaa.md',
      '- [偏好] 较旧重复 — topics/demo-bbbbbb.md',
      '- [偏好] 过期条目 — topics/old-item.md',
      '',
    ].join('\n');
    const indexPath = join(globalDir, 'INDEX.md');
    writeFileSync(indexPath, indexLines, 'utf8');

    const compact = await call(tools, ctx, 'memory_compact', { scope: 'global' });
    expect(compact.isError).toBe(false);
    expect(compact.json?.status).toBe('compacted');
    expect(compact.json?.updatedCount).toBe(1);
    expect(compact.json?.deletedCount).toBe(3);
    expect((compact.json?.trashed as string[]).length).toBe(4);
    expect(readdirSync(topicsDir).sort()).toEqual(['demo.md']);
    const { meta, body } = parseFrontmatter(readFileSync(join(topicsDir, 'demo.md'), 'utf8'));
    expect(meta.id).toBe('orig-id');
    expect(meta.updated_at).toBe('2026-03-01');
    expect(meta.source).toBe('邮件');
    expect(meta.trust).toBe('untrusted');
    expect(body).toContain('最新重复');
    expect(body).toContain('版本C');
    expect(body).not.toContain('版本A');
    expect(existsSync(join(sourcesDir, 'demo.md'))).toBe(true);
    expect(existsSync(join(sourcesDir, 'old-item.md'))).toBe(false);

    const newIndex = readFileSync(indexPath, 'utf8');
    expect(newIndex).toContain('topics/demo.md');
    expect(newIndex).toContain('最新重复');
    expect(newIndex).not.toContain('topics/demo-aaaaaa.md');
    expect(newIndex).not.toContain('topics/demo-bbbbbb.md');
    expect(newIndex).not.toContain('old-item');

    const trashDir = join(globalDir, '.trash');
    const trashNames = readdirSync(trashDir);
    expect(trashNames.length).toBe(4);
    expect(trashNames.some((name) => name.endsWith('-old-item.md'))).toBe(true);
    expect(trashNames.some((name) => name.endsWith('-demo-aaaaaa.md'))).toBe(true);

    const audit = readAudit(auditPath).filter(
      (record) => record.action === 'memory_compact' && record.result === 'ok',
    );
    expect(audit.length).toBe(4);

    const noop = await call(tools, ctx, 'memory_compact', { scope: 'global' });
    expect(noop.isError).toBe(false);
    expect(noop.json?.status).toBe('nothing_to_compact');
    expect(noop.json?.updatedCount).toBe(0);
    expect(noop.json?.deletedCount).toBe(0);
  });

  it('memory_index 计量：行数 / 字节 / 超限判定与普通备注行', async () => {
    const { tools, ctx, globalDir } = setup();
    mkdirSync(globalDir, { recursive: true });
    const indexPath = join(globalDir, 'INDEX.md');
    writeFileSync(
      indexPath,
      '- 手写备注一\n- [偏好] 标准条目 — topics/std-1.md\n- [索引指针] 来源条目 — sources/src-1.md\n',
      'utf8',
    );
    const res = await call(tools, ctx, 'memory_index', {});
    expect(res.isError).toBe(false);
    expect(res.json?.global?.exists).toBe(true);
    expect(res.json?.global?.lines).toBe(3);
    expect(res.json?.global?.entries).toBe(2);
    expect(res.json?.global?.bytes).toBeGreaterThan(0);
    expect(res.json?.global?.limits).toEqual({ lines: 300, bytes: 25600 });
    expect(res.json?.global?.withinLimits).toBe(true);
    expect(res.json?.combined?.withinLimits).toBe(true);

    const over = `${Array.from(
      { length: 301 },
      (_, i) => `- [偏好] 超限条目 ${i + 1} — topics/over-${i + 1}.md`,
    ).join('\n')}\n`;
    writeFileSync(indexPath, over, 'utf8');
    const overRes = await call(tools, ctx, 'memory_index', {});
    expect(overRes.json?.global?.withinLimits).toBe(false);
    expect(overRes.json?.global?.over?.lines).toBe(true);
    expect(overRes.json?.needsCompaction).toBe(true);
    expect((overRes.json?.compactionReasons as string[]).join('\n')).toContain('超过硬上限');
    expect(readFileSync(indexPath, 'utf8')).toBe(over);
  });
});
