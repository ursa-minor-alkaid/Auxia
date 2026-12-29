import { appendFileSync, existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeCtx, makeTestEnv, writeJson } from '../core/helpers.js';
import { archiveQq } from '../../src/qq/archive.js';
import type { ArchiveHooks, ReadHandle } from '../../src/qq/archive.js';
import { QQ_READONLY_RULE } from '../../src/qq/constants.js';
import { parseDerivedManifest, parseRawManifest } from '../../src/qq/manifest.js';
import { checkWriteTarget } from '../../src/qq/paths.js';
import { registerQqTools } from '../../src/tools/qq.js';
import type { ToolCtx } from '../../src/tools/types.js';
import {
  buildSimQq,
  listFilesRecursive,
  makeQqEnv,
  sha1Of,
  snapshotTree,
  writeFixture,
} from './sim.js';

function getTool(ctx: ToolCtx, name: string) {
  const tool = registerQqTools(ctx).find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`工具未注册：${name}`);
  return tool;
}

interface CallOutcome {
  raw: { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
  text: string;
  json: Record<string, any> | null;
  isError: boolean;
}

async function callTool(
  ctx: ToolCtx,
  name: string,
  args: Record<string, unknown> = {},
): Promise<CallOutcome> {
  const result = await getTool(ctx, name).handler(args);
  const text = result.content[0]?.text ?? '';
  let json: Record<string, any> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object') json = parsed as Record<string, any>;
  } catch {
    json = null;
  }
  return { raw: result, text, json, isError: result.isError === true };
}

function samePath(a: string, b: string): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function realOpenRead(filePath: string): Promise<ReadHandle> {
  return open(filePath, 'r').then((handle) => ({
    read: (buffer: Buffer, offset: number, length: number, position: number | null) =>
      handle.read(buffer, offset, length, position),
    close: () => handle.close(),
  }));
}

function archivePathsOf(ctx: ToolCtx) {
  const archive = ctx.paths.archive;
  if (!archive) throw new Error('测试环境未配置归档根目录');
  return archive;
}

describe('QQ 归档域', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  it('仿真目录：分类、路径月份优先、排除、跨路径去重、占用 / 变化待重试、清单与副本属性', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const sim = buildSimQq(env.root);
    const customExtra = join(sim.dir, 'MyExtra', 'extra.jpg');
    writeFixture(customExtra, 'QQ-CUSTOM-EXCLUDED', '2026-01-13T04:00:00.000Z');
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [], layout: '3x' },
      qq: { sourceDirs: [sim.dir], excludedDirs: ['MyExtra'] },
    });
    const ctx = makeCtx(env.env);
    const archive = archivePathsOf(ctx);

    const before = snapshotTree(sim.dir);
    const hooks: ArchiveHooks = {
      stabilityDelayMs: 1,
      sleep: async () => {
        appendFileSync(sim.changingFile, 'XXXX');
      },
      openRead: async (filePath) => {
        if (samePath(filePath, sim.lockedFile)) {
          const err = new Error('EBUSY: resource busy or locked, open') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        return realOpenRead(filePath);
      },
    };

    const report = await archiveQq(ctx, hooks, { lookbackDays: 0 });
    expect(report.added).toBe(6);
    expect(report.duplicates).toBe(1);
    expect(report.skipped).toBe(0);
    expect(report.failed.count).toBe(0);
    expect(report.excluded).toBe(22);
    expect(report.excludedByExtension).toBe(1);
    expect(report.excludedByAge).toBe(0);
    expect(report.pendingRetry.count).toBe(2);
    expect(report.pendingRetry.reasons).toEqual({ locked: 1, unstable: 1 });
    expect(
      report.pendingRetry.samples.some(
        (sample) => samePath(sample.path, sim.lockedFile) && sample.reason === 'locked',
      ),
    ).toBe(true);
    expect(
      report.pendingRetry.samples.some(
        (sample) => samePath(sample.path, sim.changingFile) && sample.reason === 'unstable',
      ),
    ).toBe(true);

    // 除测试钩子主动修改 changing.txt 外，源目录其余文件零变化（含 size / mtime / mode / sha1）。
    const after = snapshotTree(sim.dir);
    const changingKey = 'FileRecv/2026-01/changing.txt';
    for (const key of Object.keys(before)) {
      if (key === changingKey) continue;
      expect(after[key]).toEqual(before[key]);
    }
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    expect(after[changingKey]).not.toEqual(before[changingKey]);

    const rawFiles = listFilesRecursive(archive.qqRaw).filter((file) => !file.endsWith('manifest.csv'));
    expect([...rawFiles].sort()).toEqual(
      [
        '2025-12/file/oldMonth.txt',
        '2026-01/file/dup-a.txt',
        '2026-01/file/readonly.txt',
        '2026-01/file/合同.pdf',
        '2026-01/image/照片.jpg',
        '2026-02/file/no-month.txt',
      ].sort(),
    );

    const manifestPath = join(archive.qqRaw, '2026-01', 'manifest.csv');
    expect(existsSync(manifestPath)).toBe(true);
    const manifestText = readFileSync(manifestPath, 'utf8');
    const headerLine = manifestText.split(/\r?\n/)[0];
    for (const column of ['原路径', 'size', 'mtime', 'sha1', '归档相对路径']) {
      expect(headerLine.split(',')).toContain(column);
    }
    for (const forbidden of [
      'poster_thumb.jpg',
      'preview_720.jpg',
      'raw_0',
      'thumb_0.jpg',
      'draft.tmp',
      'chat.db',
      'Msg3.0.db',
      'local.sqlite',
      'locked.pdf',
      'changing.txt',
      'archive.zip',
    ]) {
      expect(manifestText).not.toContain(forbidden);
    }
    const rows = parseRawManifest(manifestPath);
    expect(rows).toHaveLength(5);
    const bySource = new Map(rows.map((row) => [row.sourcePath, row]));
    const contractRow = bySource.get(sim.contract);
    expect(contractRow?.status).toBe('archived');
    expect(contractRow?.kind).toBe('file');
    expect(contractRow?.sha1).toBe(sha1Of('QQ-PDF-CONTRACT'));
    expect(contractRow?.size).toBe(statSync(sim.contract).size);
    expect(contractRow?.archiveRelPath).toBe('qq/raw/2026-01/file/合同.pdf');
    const photoRow = bySource.get(sim.photo);
    expect(photoRow?.kind).toBe('image');
    expect(photoRow?.archiveRelPath).toBe('qq/raw/2026-01/image/照片.jpg');
    const dupARow = bySource.get(sim.dupA);
    const dupBRow = bySource.get(sim.dupB);
    expect(dupARow?.sha1).toBe(sha1Of('QQ-DUPLICATE-CONTENT'));
    expect(dupBRow?.sha1).toBe(dupARow?.sha1);
    expect(dupBRow?.status).toBe('duplicate');
    expect(dupBRow?.archiveRelPath).toBe(dupARow?.archiveRelPath);
    expect(bySource.get(sim.lockedFile)).toBeUndefined();
    expect(bySource.get(sim.changingFile)).toBeUndefined();

    // 月份优先取路径段；无路径月份段时按 mtime 本地日期。
    const oldMonthRows = parseRawManifest(join(archive.qqRaw, '2025-12', 'manifest.csv'));
    expect(oldMonthRows).toHaveLength(1);
    expect(oldMonthRows[0]?.archiveRelPath).toBe('qq/raw/2025-12/file/oldMonth.txt');
    const noMonthRows = parseRawManifest(join(archive.qqRaw, '2026-02', 'manifest.csv'));
    expect(noMonthRows).toHaveLength(1);
    expect(noMonthRows[0]?.archiveRelPath).toBe('qq/raw/2026-02/file/no-month.txt');

    // 副本：内容一致、mtime 保留、只读位清除；源只读文件保持只读。
    const contractCopy = join(archive.qqRaw, '2026-01', 'file', '合同.pdf');
    expect(readFileSync(contractCopy, 'utf8')).toBe('QQ-PDF-CONTRACT');
    expect(Math.floor(statSync(contractCopy).mtimeMs)).toBe(Math.floor(statSync(sim.contract).mtimeMs));
    const readonlyCopy = join(archive.qqRaw, '2026-01', 'file', 'readonly.txt');
    expect(statSync(readonlyCopy).mode & 0o222).not.toBe(0);
    expect(statSync(sim.readonlyFile).mode & 0o222).toBe(0);

    // 第二次运行：新增 0、全部已归档跳过，不再写清单。
    const second = await archiveQq(ctx, hooks, { lookbackDays: 0 });
    expect(second.added).toBe(0);
    expect(second.skipped).toBe(7);
    expect(second.duplicates).toBe(0);
    expect(second.pendingRetry.count).toBe(2);
    expect(second.manifestsWritten).toEqual([]);

    // 解除占用且文件稳定后重试：下轮补齐 locked.pdf 与 changing.txt；源目录零变化。
    const unlockedHooks: ArchiveHooks = {
      stabilityDelayMs: 1,
      sleep: async () => undefined,
      openRead: (filePath) => realOpenRead(filePath),
    };
    const beforeRetry = snapshotTree(sim.dir);
    const third = await archiveQq(ctx, unlockedHooks, { lookbackDays: 0 });
    expect(third.added).toBe(2);
    expect(third.skipped).toBe(7);
    expect(third.pendingRetry.count).toBe(0);
    expect(third.failed.count).toBe(0);
    expect(snapshotTree(sim.dir)).toEqual(beforeRetry);

    const fourth = await archiveQq(ctx, unlockedHooks, { lookbackDays: 0 });
    expect(fourth.added).toBe(0);
    expect(fourth.skipped).toBe(9);
    expect(fourth.pendingRetry.count).toBe(0);
    expect(snapshotTree(sim.dir)).toEqual(beforeRetry);
  });

  it('源目录为空 / 不存在 / 未配置归档根返回明确提示，且不写状态文件', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const envEmpty = makeQqEnv([]);
    cleanups.push(envEmpty.cleanup);
    const ctxEmpty = makeCtx(envEmpty.env);
    const archiveEmpty = archivePathsOf(ctxEmpty);
    const emptyResult = await callTool(ctxEmpty, 'qq_archive');
    expect(emptyResult.isError).toBe(false);
    expect(emptyResult.json?.added).toBe(0);
    expect(emptyResult.json?.messages.join('\n')).toContain('qq.sourceDirs 为空');
    expect(emptyResult.json?.messages.join('\n')).toContain('未下载的文件不在归档范围');
    expect(existsSync(join(archiveEmpty.qq, 'derived', 'archive-state.json'))).toBe(false);

    const missingDir = join(env.root, 'no-such-qq-dir');
    const envMissing = makeQqEnv([missingDir]);
    cleanups.push(envMissing.cleanup);
    const missingResult = await callTool(makeCtx(envMissing.env), 'qq_archive');
    expect(missingResult.isError).toBe(false);
    expect(missingResult.json?.messages.join('\n')).toContain('QQ 源目录不存在');

    // 未配置归档根：工具层报错；直接调用返回提示且 window / rawRoot 明确，不写状态文件。
    writeJson(env.configPath, {
      accounts: [],
      wechat: { sourceDirs: [], layout: '3x' },
      qq: { sourceDirs: [] },
    });
    const unconfiguredCtx = makeCtx(env.env);
    const direct = await archiveQq(unconfiguredCtx);
    expect(direct.rawRoot).toBeNull();
    expect(direct.messages.join('\n')).toContain('未配置归档根目录');
    expect(direct.window.mode).toBe('first-full');
    const unconfigured = await callTool(unconfiguredCtx, 'qq_archive');
    expect(unconfigured.isError).toBe(true);
    expect(unconfigured.text).toContain('inboxProjectRoot');
  });

  it('首次归档基线四态：首次 60 天写状态 → 增量 → 显式覆盖不改状态 → 状态损坏拒绝 / 删除状态回到首次全量', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const dir = join(env.root, 'sources', 'baseline');
    const monthDir = join(dir, 'FileRecv', '2026-12');
    const now = new Date('2026-12-26T00:00:00.000Z');
    const baseMs = now.getTime();
    const oldPdf = join(monthDir, 'old.pdf');
    const recentPdf = join(monthDir, 'recent.pdf');
    writeFixture(oldPdf, 'QQ-OLD-PDF', new Date(baseMs - 70 * 24 * 60 * 60 * 1000).toISOString());
    writeFixture(recentPdf, 'QQ-RECENT-PDF', new Date(baseMs - 10 * 24 * 60 * 60 * 1000).toISOString());
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [], layout: '3x' },
      qq: { sourceDirs: [dir] },
    });
    const ctx = makeCtx(env.env);
    const archive = archivePathsOf(ctx);
    const hooks: ArchiveHooks = { stabilityDelayMs: 1, sleep: async () => undefined };
    const statePath = join(archive.qq, 'derived', 'archive-state.json');

    // 1) 首次全量：按 60 天窗口归档并写状态。
    const first = await archiveQq(ctx, hooks, { now });
    expect(first.window).toEqual({
      mode: 'first-full',
      minMtimeMs: baseMs - 60 * 24 * 60 * 60 * 1000,
      firstArchiveAtMs: baseMs,
      lookbackDaysUsed: 60,
    });
    expect(first.added).toBe(1);
    expect(first.excludedByAge).toBe(1);
    expect(existsSync(join(archive.qqRaw, '2026-12', 'file', 'recent.pdf'))).toBe(true);
    expect(existsSync(join(archive.qqRaw, '2026-12', 'file', 'old.pdf'))).toBe(false);
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    expect(state.version).toBe(1);
    expect(state.platform).toBe('qq');
    expect(state.firstArchiveAt).toBe(now.toISOString());
    expect(state.firstArchiveAtMs).toBe(baseMs);
    expect(state.firstWindowMinMtimeMs).toBe(baseMs - 60 * 24 * 60 * 60 * 1000);
    expect(state.lookbackDaysUsed).toBe(60);

    // 2) 增量：只补首次归档日之后新增 / 变化的文件。
    const laterPdf = join(monthDir, 'later.pdf');
    writeFixture(laterPdf, 'QQ-LATER-PDF', new Date(baseMs + 60 * 60 * 1000).toISOString());
    const betweenPdf = join(monthDir, 'between.pdf');
    writeFixture(betweenPdf, 'QQ-BETWEEN-PDF', new Date(baseMs - 5 * 24 * 60 * 60 * 1000).toISOString());
    const now2 = new Date(baseMs + 2 * 60 * 60 * 1000);
    const second = await archiveQq(ctx, hooks, { now: now2 });
    expect(second.window).toEqual({
      mode: 'incremental',
      minMtimeMs: baseMs,
      firstArchiveAtMs: baseMs,
      lookbackDaysUsed: null,
    });
    expect(second.added).toBe(1);
    expect(second.excludedByAge).toBe(3);
    expect(second.failed.count).toBe(0);
    expect(
      listFilesRecursive(archive.qqRaw).filter((file) => file.endsWith('.pdf')),
    ).toEqual(['2026-12/file/later.pdf', '2026-12/file/recent.pdf']);
    expect(JSON.parse(readFileSync(statePath, 'utf8'))).toEqual(state);

    // 3) 状态损坏：拒绝归档并抛出中文错误；删除状态文件后回到首次全量。
    writeFileSync(statePath, '{ not json', 'utf8');
    await expect(archiveQq(ctx, hooks, { now: now2 })).rejects.toThrow(
      /为避免误判为首次全量已拒绝归档，删除该文件可重新建立基线/,
    );
    writeFileSync(statePath, JSON.stringify({ version: 1, platform: 'qq' }), 'utf8');
    await expect(archiveQq(ctx, hooks, { now: now2 })).rejects.toThrow(/字段非法/);
    const viaTool = await callTool(ctx, 'qq_archive');
    expect(viaTool.isError).toBe(true);
    expect(viaTool.text).toContain('删除该文件可重新建立基线');

    unlinkSync(statePath);
    const now3 = new Date(baseMs + 3 * 60 * 60 * 1000);
    const third = await archiveQq(ctx, hooks, { now: now3 });
    expect(third.window.mode).toBe('first-full');
    expect(third.window.firstArchiveAtMs).toBe(now3.getTime());
    expect(third.window.lookbackDaysUsed).toBe(60);
    expect(third.added).toBe(1);
    expect(third.excludedByAge).toBe(1);
    expect(existsSync(join(archive.qqRaw, '2026-12', 'file', 'between.pdf'))).toBe(true);
    const newState = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    expect(newState.platform).toBe('qq');
    expect(newState.firstArchiveAtMs).toBe(now3.getTime());

    // 4) 显式 lookbackDays（含 0）覆盖基线窗口且不修改状态文件。
    const stateBeforeExplicit = readFileSync(statePath, 'utf8');
    const explicitZero = await archiveQq(ctx, hooks, { now: now3, lookbackDays: 0 });
    expect(explicitZero.window).toEqual({
      mode: 'explicit',
      minMtimeMs: null,
      firstArchiveAtMs: null,
      lookbackDaysUsed: 0,
    });
    expect(explicitZero.excludedByAge).toBe(0);
    expect(explicitZero.added).toBe(1);
    expect(readFileSync(statePath, 'utf8')).toBe(stateBeforeExplicit);
    const explicitTen = await archiveQq(ctx, hooks, { now: now3, lookbackDays: 10 });
    expect(explicitTen.window).toEqual({
      mode: 'explicit',
      minMtimeMs: now3.getTime() - 10 * 24 * 60 * 60 * 1000,
      firstArchiveAtMs: null,
      lookbackDaysUsed: 10,
    });
    expect(explicitTen.added).toBe(0);
    expect(explicitTen.excludedByAge).toBe(2);
    expect(readFileSync(statePath, 'utf8')).toBe(stateBeforeExplicit);
  });

  it('显式 lookbackDays 在无状态文件时不创建基线状态文件', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const dir = join(env.root, 'sources', 'explicit');
    const monthDir = join(dir, 'FileRecv', '2026-12');
    const now = new Date('2026-12-26T00:00:00.000Z');
    writeFixture(join(monthDir, 'recent.pdf'), 'QQ-RECENT', '2026-12-20T00:00:00.000Z');
    writeFixture(join(monthDir, 'old.pdf'), 'QQ-OLD', '2026-06-01T00:00:00.000Z');
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [], layout: '3x' },
      qq: { sourceDirs: [dir] },
    });
    const ctx = makeCtx(env.env);
    const archive = archivePathsOf(ctx);
    const statePath = join(archive.qq, 'derived', 'archive-state.json');
    const hooks: ArchiveHooks = { stabilityDelayMs: 1, sleep: async () => undefined };
    const report = await archiveQq(ctx, hooks, { now, lookbackDays: 0 });
    expect(report.window).toEqual({
      mode: 'explicit',
      minMtimeMs: null,
      firstArchiveAtMs: null,
      lookbackDaysUsed: 0,
    });
    expect(report.added).toBe(2);
    expect(existsSync(statePath)).toBe(false);
  });

  it('浏览 / 导出 / 删除 / 人工片段：筛选、来源标记、派生清单、写防护与清理无残留', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const sim = buildSimQq(env.root);
    unlinkSync(sim.lockedFile);
    unlinkSync(sim.changingFile);
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [], layout: '3x' },
      qq: { sourceDirs: [sim.dir] },
    });
    const ctx = makeCtx(env.env);
    const archive = archivePathsOf(ctx);
    const sourceSnapshot = snapshotTree(sim.dir);

    const archived = await callTool(ctx, 'qq_archive', { lookbackDays: 0 });
    expect(archived.isError).toBe(false);
    expect(archived.json?.added).toBe(6);
    expect(archived.json?.duplicates).toBe(1);
    expect(archived.json?.window.mode).toBe('explicit');
    expect(archived.json?.manifestsWritten.length).toBeLessThanOrEqual(10);
    const rawSnapshot = snapshotTree(archive.qqRaw);

    // qq_note：写入 derived/notes，带来源标记与 qq-note 类型，不触碰 raw；返回不回传正文。
    const noteContent = 'QQ群里说周五交材料\n请带齐原件';
    const note = await callTool(ctx, 'qq_note', {
      content: noteContent,
      source: { group: '产品群', timeRange: '2026-01-01 ~ 2026-01-31', provider: '张三' },
    });
    expect(note.isError).toBe(false);
    expect(note.json?.trust).toBe('untrusted');
    const notePath = note.json?.path as string;
    expect(notePath.startsWith(archive.qqDerivedNotes)).toBe(true);
    expect(notePath.replace(/\\/g, '/')).toMatch(/\/derived\/notes\/\d{4}-\d{2}-\d{2}-产品群\.md$/);
    expect(note.json?.id).toMatch(/^derived\/notes\/\d{4}-\d{2}-\d{2}-产品群\.md$/);
    const noteText = readFileSync(notePath, 'utf8');
    expect(noteText).toContain('type: qq-note');
    expect(noteText).toContain('trust: untrusted');
    expect(noteText).toContain('群「产品群」');
    expect(noteText).toContain('2026-01-01 ~ 2026-01-31');
    expect(noteText).toContain('提供人：张三');
    expect(noteText).toContain('不可信');
    expect(noteText).toContain('QQ 原目录与 qq/raw 一律只读');
    expect(noteText).toContain(noteContent);
    expect(note.text).not.toContain('QQ群里说周五交材料');
    expect(note.text).not.toContain('请带齐原件');
    expect(snapshotTree(archive.qqRaw)).toEqual(rawSnapshot);

    const traversalNote = await callTool(ctx, 'qq_note', {
      content: '边界测试',
      source: { group: '../../raw/evil', provider: '李四' },
    });
    expect(traversalNote.isError).toBe(false);
    const traversalPath = traversalNote.json?.path as string;
    expect(traversalPath.startsWith(archive.qqDerivedNotes)).toBe(true);
    expect(traversalPath).not.toContain('..');
    expect(existsSync(traversalPath)).toBe(true);
    expect((await callTool(ctx, 'qq_note', { content: 'x', source: {} })).isError).toBe(true);
    expect((await callTool(ctx, 'qq_note', { content: '   ', source: '群A' })).isError).toBe(true);
    expect(snapshotTree(archive.qqRaw)).toEqual(rawSnapshot);

    // qq_list：路径 + 摘要，不返回正文；支持 since/until/keyword/type/limit。
    const listed = await callTool(ctx, 'qq_list', {});
    expect(listed.isError).toBe(false);
    const items = listed.json?.items as Array<Record<string, any>>;
    expect(listed.json?.total).toBe(8); // 6 raw + 2 notes
    expect(items.every((item) => item.trusted === false)).toBe(true);
    expect(items.every((item) => String(item.summary).includes('不可信'))).toBe(true);
    expect(listed.text).toContain('不可信');
    expect(listed.text).not.toContain('QQ-PDF-CONTRACT');
    expect(listed.text).not.toContain('请带齐原件');
    expect(listed.text).not.toContain(sha1Of('QQ-PDF-CONTRACT'));
    const byType = async (type: string) => callTool(ctx, 'qq_list', { type });
    expect((await byType('note')).json?.total).toBe(2);
    expect((await byType('image')).json?.total).toBe(1);
    expect((await byType('file')).json?.total).toBe(5);
    expect((await byType('chat')).json?.total).toBe(0);
    const ranged = await callTool(ctx, 'qq_list', { since: '2026-01-12', until: '2026-01-16' });
    expect((ranged.json?.items as Array<Record<string, any>>).map((item) => item.id)).toEqual([
      'raw/2026-01/file/dup-a.txt',
    ]);
    const byKeyword = await callTool(ctx, 'qq_list', { keyword: '合同' });
    expect((byKeyword.json?.items as Array<Record<string, any>>).map((item) => item.id)).toEqual([
      'raw/2026-01/file/合同.pdf',
    ]);
    const nestedFilter = await callTool(ctx, 'qq_list', { filter: { keyword: '合同' } });
    expect((nestedFilter.json?.items as Array<Record<string, any>>).map((item) => item.id)).toEqual([
      'raw/2026-01/file/合同.pdf',
    ]);
    const noteKeyword = await callTool(ctx, 'qq_list', { keyword: '请带齐原件' });
    expect((noteKeyword.json?.items as Array<Record<string, any>>).map((item) => item.type)).toEqual(['note']);
    const limited = await callTool(ctx, 'qq_list', { limit: 2 });
    expect(limited.json?.returned).toBe(2);
    expect(limited.json?.truncated).toBe(true);
    expect((await callTool(ctx, 'qq_list', { type: 'bad' })).isError).toBe(true);
    expect((await callTool(ctx, 'qq_list', { since: '2026-13-40' })).isError).toBe(true);
    expect(snapshotTree(archive.qqRaw)).toEqual(rawSnapshot);

    // qq_export：筛选一致 + 派生清单映射到原样层 sha1；不触碰 raw。
    const exported = await callTool(ctx, 'qq_export', { keyword: '合同' });
    expect(exported.isError).toBe(false);
    const exportPath = exported.json?.exportPath as string;
    expect(exported.json?.exported).toBe(1);
    expect(exportPath.startsWith(join(archive.qqDerived, 'exports'))).toBe(true);
    expect(listFilesRecursive(exportPath)).toEqual(['合同.pdf']);
    expect(readFileSync(join(exportPath, '合同.pdf'), 'utf8')).toBe('QQ-PDF-CONTRACT');
    const derivedManifestPath = join(archive.qq, 'manifest.csv');
    expect(existsSync(derivedManifestPath)).toBe(true);
    const derivedRows = parseDerivedManifest(derivedManifestPath);
    expect(derivedRows.length).toBe(1);
    expect(derivedRows[0]?.rawSha1).toBe(sha1Of('QQ-PDF-CONTRACT'));
    expect(derivedRows[0]?.rawArchiveRelPath).toBe('qq/raw/2026-01/file/合同.pdf');
    expect(derivedRows[0]?.sourceType).toBe('export');
    expect(snapshotTree(archive.qqRaw)).toEqual(rawSnapshot);

    // 导出到 raw / 源目录被拒绝；dest 为归档外的目录允许。
    const rawDest = join(archive.qqRaw, 'evil-export');
    const toRaw = await callTool(ctx, 'qq_export', { dest: rawDest });
    expect(toRaw.isError).toBe(true);
    expect(toRaw.text).toContain('拒绝写入');
    expect(existsSync(rawDest)).toBe(false);
    const toSource = await callTool(ctx, 'qq_export', { dest: join(sim.dir, 'evil') });
    expect(toSource.isError).toBe(true);
    expect(toSource.text).toContain('拒绝写入');
    expect(existsSync(join(sim.dir, 'evil'))).toBe(false);
    const outsideDest = join(env.root, 'outside-export');
    const toOutside = await callTool(ctx, 'qq_export', { type: 'image', dest: outsideDest });
    expect(toOutside.isError).toBe(false);
    expect(toOutside.json?.exported).toBe(1);
    expect(listFilesRecursive(outsideDest)).toEqual(['照片.jpg']);

    // 越界写入防护单元检查：raw / 源目录禁止，raw/chat 与 derived 允许。
    expect(checkWriteTarget(ctx, join(archive.qqRaw, 'x.txt')).forbidden).toBe(true);
    expect(checkWriteTarget(ctx, join(archive.qqRaw, '2026-01', 'file', 'a.pdf')).forbidden).toBe(true);
    expect(checkWriteTarget(ctx, join(archive.qqRaw, 'chat', '2026-01', 'a.txt')).forbidden).toBe(false);
    expect(checkWriteTarget(ctx, join(sim.dir, 'x.txt')).forbidden).toBe(true);
    expect(checkWriteTarget(ctx, join(archive.qqDerived, 'x.txt')).forbidden).toBe(false);

    // qq_delete：只删本地归档，清理清单行；拒绝越界 / 清单文件 / 源目录。
    const contractId = 'raw/2026-01/file/合同.pdf';
    const deleted = await callTool(ctx, 'qq_delete', {
      ids: [
        contractId,
        note.json?.id,
        traversalNote.json?.id,
        'raw/2026-01/file/missing.pdf',
        '../outside.txt',
        'raw/2026-01/manifest.csv',
        sim.contract,
      ],
    });
    expect(deleted.isError).toBe(false);
    expect(deleted.json?.deleted).toBe(3);
    const deleteItems = deleted.json?.items as Array<Record<string, any>>;
    expect(deleteItems.find((item) => item.id === contractId)?.deleted).toBe(true);
    expect(deleteItems.find((item) => item.id === note.json?.id)?.deleted).toBe(true);
    expect(deleteItems.find((item) => item.id === traversalNote.json?.id)?.deleted).toBe(true);
    expect(deleteItems.find((item) => item.id === 'raw/2026-01/file/missing.pdf')?.reason).toBe('not_found');
    expect(deleteItems.find((item) => item.id === 'raw/2026-01/manifest.csv')?.reason).toBe('forbidden');
    expect(deleteItems.find((item) => item.id === sim.contract)?.reason).toBe('forbidden');
    expect(existsSync(join(archive.qqRaw, '2026-01', 'file', '合同.pdf'))).toBe(false);
    expect(existsSync(notePath)).toBe(false);
    const monthManifest = join(archive.qqRaw, '2026-01', 'manifest.csv');
    expect(existsSync(monthManifest)).toBe(true);
    expect(readFileSync(monthManifest, 'utf8')).not.toContain('合同.pdf');
    expect(parseRawManifest(monthManifest).some((row) => row.fileName === '合同.pdf')).toBe(false);
    expect(existsSync(derivedManifestPath)).toBe(true);
    const derivedAfterContractDelete = parseDerivedManifest(derivedManifestPath);
    expect(derivedAfterContractDelete).toHaveLength(1);
    expect(derivedAfterContractDelete.every((row) => row.rawArchiveRelPath !== 'qq/raw/2026-01/file/合同.pdf')).toBe(true);
    expect(readFileSync(derivedManifestPath, 'utf8')).not.toContain(sha1Of('QQ-PDF-CONTRACT'));

    const afterDelete = await callTool(ctx, 'qq_list', {});
    expect(afterDelete.json?.total).toBe(5);
    expect(afterDelete.text).not.toContain('合同.pdf');

    // 删除剩余 raw 归档：月清单无条目残留，派生清单清空。
    const remainingIds = (afterDelete.json?.items as Array<Record<string, any>>).map((item) => item.id);
    const deleteRest = await callTool(ctx, 'qq_delete', { ids: remainingIds });
    expect(deleteRest.isError).toBe(false);
    expect(deleteRest.json?.deleted).toBe(5);
    expect(parseRawManifest(monthManifest)).toHaveLength(0);
    expect(readFileSync(monthManifest, 'utf8')).not.toContain('照片.jpg');
    expect(parseRawManifest(join(archive.qqRaw, '2025-12', 'manifest.csv'))).toHaveLength(0);
    expect(parseRawManifest(join(archive.qqRaw, '2026-02', 'manifest.csv'))).toHaveLength(0);
    expect((await callTool(ctx, 'qq_list', {})).json?.total).toBe(0);
    expect(parseDerivedManifest(derivedManifestPath)).toHaveLength(0);

    // 源目录始终零变化（只读约束贯穿全部操作）。
    expect(snapshotTree(sim.dir)).toEqual(sourceSnapshot);

    // 审计日志：归档 / 删除 / 导出 / 片段均有记录，且不含片段正文、raw 正文或凭据明文。
    const auditLog = readFileSync(join(env.home, 'audit.log'), 'utf8');
    for (const action of ['qq_archive', 'qq_delete', 'qq_export', 'qq_note']) {
      expect(auditLog).toContain(`"action":"${action}"`);
    }
    expect(auditLog).not.toContain('QQ-PDF-CONTRACT');
    expect(auditLog).not.toContain('请带齐原件');
  });

  it('工具清单与 description 边界声明完整', () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const ctx = makeCtx(env.env);
    const tools = registerQqTools(ctx);
    expect(tools.map((tool) => tool.name)).toEqual([
      'qq_archive',
      'qq_list',
      'qq_export',
      'qq_delete',
      'qq_note',
      'qq_chat_import',
    ]);
    for (const tool of tools) {
      expect(tool.description).toContain(QQ_READONLY_RULE);
      expect(tool.description).toContain('QQ 原目录与 qq/raw 一律只读，任何修改只在 qq/derived');
      expect(tool.description).toContain('不可信');
      expect(tool.description).toContain('不返回文件内容或长清单');
      expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    }
    const archiveTool = tools.find((tool) => tool.name === 'qq_archive');
    for (const phrase of [
      '只备份最近 60 天内',
      '按文件修改时间',
      '默认 60 天',
      '0 为不限',
      '之后再次归档只补首次归档日开始时间之后新增或变化的文件',
      '显式传 lookbackDays 参数按显式窗口归档且不修改首次基线',
      'QQ 不归档视频',
      '已归档的文件不会被自动删除',
    ]) {
      expect(archiveTool?.description).toContain(phrase);
    }
    const schema = archiveTool?.inputSchema as {
      properties?: Record<string, { type?: string; minimum?: number; description?: string }>;
    };
    expect(schema.properties?.lookbackDays?.type).toBe('integer');
    expect(schema.properties?.lookbackDays?.minimum).toBe(0);
    expect(schema.properties?.lookbackDays?.description).toContain('首次全量默认 60 天');
    expect(schema.properties?.lookbackDays?.description).toContain('显式传入按显式窗口归档且不修改基线');
    expect(schema.properties?.lookbackDays?.description).toContain('0 表示不限');

    const noteTool = tools.find((tool) => tool.name === 'qq_note');
    const chatImportTool = tools.find((tool) => tool.name === 'qq_chat_import');
    expect(noteTool?.description).toContain('截图');
    expect(noteTool?.description).toContain('读图');
    expect(chatImportTool?.description).toContain('截图');
    expect(chatImportTool?.description).toContain('读图');
  });
});
