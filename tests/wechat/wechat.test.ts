import { spawn } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  readFileSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeCtx, makeTestEnv, writeJson } from '../core/helpers.js';
import { DEFAULT_ALLOWED_EXTENSIONS } from '../../src/core/config.js';
import { archiveWechat } from '../../src/wechat/archive.js';
import type { ArchiveHooks, ReadHandle } from '../../src/wechat/archive.js';
import { parseDerivedManifest, parseRawManifest } from '../../src/wechat/manifest.js';
import { checkWriteTarget } from '../../src/wechat/paths.js';
import { registerWechatTools } from '../../src/tools/wechat.js';
import type { ToolCtx } from '../../src/tools/types.js';
import {
  buildSim3x,
  buildSim4x,
  listFilesRecursive,
  makeWechatEnv,
  sha1Of,
  snapshotTree,
  writeFixture,
} from './sim.js';

/** 既有夹具含 .bin / .mp4 且 mtime 固定在 2026-01..04：显式放开窗口与扩展名，保留原断言不变。 */
const LEGACY_BACKUP_POLICY = {
  lookbackDays: 0,
  allowedExtensions: [...DEFAULT_ALLOWED_EXTENSIONS, '.bin', '.mp4'],
};

function getTool(ctx: ToolCtx, name: string) {
  const tool = registerWechatTools(ctx).find((candidate) => candidate.name === name);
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

describe('微信归档域', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  it('3x 仿真目录：排除、跨路径 sha1 去重、占用 / 变化中文件待重试、清单与副本属性', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const sim = buildSim3x(env.root);
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [sim.dir], layout: '3x', backupPolicy: LEGACY_BACKUP_POLICY },
    });
    const ctx = makeCtx(env.env);
    const archive = archivePathsOf(ctx);
    const rawLane = join(archive.wechatRaw, '3x');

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

    const report = await archiveWechat(ctx, hooks, { lookbackDays: 0 });
    // 首次：4 个唯一内容归档（合同、dup-a、readonly、视频）；dup-b 跨路径同内容去重。
    expect(report.added).toBe(4);
    expect(report.duplicates).toBe(1);
    expect(report.skipped).toBe(0);
    expect(report.failed.count).toBe(0);
    expect(report.excluded).toBe(7);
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
    const changingKey = 'FileStorage/File/2026-01/changing.txt';
    for (const key of Object.keys(before)) {
      if (key === changingKey) continue;
      expect(after[key]).toEqual(before[key]);
    }
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    expect(after[changingKey]).not.toEqual(before[changingKey]);

    // 归档文件与清单：排除项未进入 raw 与 manifest，跨路径同内容只留一份物理副本。
    const rawFiles = listFilesRecursive(archive.wechatRaw).filter((file) => !file.endsWith('manifest.csv'));
    expect(rawFiles).toEqual([
      '3x/2026-01/file/合同.pdf',
      '3x/2026-01/file/dup-a.bin',
      '3x/2026-01/file/readonly.txt',
      '3x/2026-01/video/演示.mp4',
    ]);
    const manifestPath = join(rawLane, '2026-01', 'manifest.csv');
    expect(existsSync(manifestPath)).toBe(true);
    const manifestText = readFileSync(manifestPath, 'utf8');
    const headerLine = manifestText.split(/\r?\n/)[0];
    for (const column of ['原路径', 'size', 'mtime', 'sha1', '归档相对路径']) {
      expect(headerLine.split(',')).toContain(column);
    }
    for (const forbidden of [
      'poster_thumb.jpg',
      'draft.tmp',
      'chat.db',
      'Cache',
      'db_storage',
      'locked.pdf',
      'changing.txt',
    ]) {
      expect(manifestText).not.toContain(forbidden);
    }
    const rows = parseRawManifest(manifestPath);
    expect(rows).toHaveLength(5);
    const bySource = new Map(rows.map((row) => [row.sourcePath, row]));
    const contractRow = bySource.get(sim.contract);
    expect(contractRow?.status).toBe('archived');
    expect(contractRow?.sha1).toBe(sha1Of('PDF-CONTRACT-CONTENT-RAW-MARKER'));
    expect(contractRow?.size).toBe(statSync(sim.contract).size);
    expect(contractRow?.archiveRelPath).toBe('wechat/raw/3x/2026-01/file/合同.pdf');
    const dupARow = bySource.get(sim.dupA);
    const dupBRow = bySource.get(sim.dupB);
    expect(dupARow?.sha1).toBe(sha1Of('DUPLICATE-CONTENT-SAME'));
    expect(dupBRow?.sha1).toBe(dupARow?.sha1);
    expect(dupBRow?.status).toBe('duplicate');
    expect(dupBRow?.archiveRelPath).toBe(dupARow?.archiveRelPath);
    expect(bySource.get(sim.lockedFile)).toBeUndefined();
    expect(bySource.get(sim.changingFile)).toBeUndefined();

    // 副本：内容一致、mtime 保留、只读位清除；源只读文件保持只读。
    const contractCopy = join(rawLane, '2026-01', 'file', '合同.pdf');
    expect(readFileSync(contractCopy, 'utf8')).toBe('PDF-CONTRACT-CONTENT-RAW-MARKER');
    expect(Math.floor(statSync(contractCopy).mtimeMs)).toBe(Math.floor(statSync(sim.contract).mtimeMs));
    const readonlyCopy = join(rawLane, '2026-01', 'file', 'readonly.txt');
    expect(statSync(readonlyCopy).mode & 0o222).not.toBe(0);
    expect(statSync(sim.readonlyFile).mode & 0o222).toBe(0);

    // 第二次运行：新增 0、全部跳过，不再计算 sha1 / 写清单。
    const second = await archiveWechat(ctx, hooks, { lookbackDays: 0 });
    expect(second.added).toBe(0);
    expect(second.skipped).toBe(5);
    expect(second.duplicates).toBe(0);
    expect(second.pendingRetry.count).toBe(2);
    expect(second.manifestsWritten).toEqual([]);
    expect(listFilesRecursive(archive.wechatRaw).filter((file) => !file.endsWith('manifest.csv'))).toEqual(rawFiles);

    // 解除占用且文件稳定后重试：下轮补齐 locked.pdf 与 changing.txt；源目录零变化。
    const unlockedHooks: ArchiveHooks = {
      stabilityDelayMs: 1,
      sleep: async () => undefined,
      openRead: (filePath) => realOpenRead(filePath),
    };
    const beforeRetry = snapshotTree(sim.dir);
    const third = await archiveWechat(ctx, unlockedHooks, { lookbackDays: 0 });
    expect(third.added).toBe(2);
    expect(third.skipped).toBe(5);
    expect(third.pendingRetry.count).toBe(0);
    expect(third.failed.count).toBe(0);
    expect(snapshotTree(sim.dir)).toEqual(beforeRetry);

    const fourth = await archiveWechat(ctx, unlockedHooks, { lookbackDays: 0 });
    expect(fourth.added).toBe(0);
    expect(fourth.skipped).toBe(7);
    expect(fourth.pendingRetry.count).toBe(0);
    expect(snapshotTree(sim.dir)).toEqual(beforeRetry);
  });

  it('4x 仿真目录（工具级）：源目录零变化、排除规则、第二次新增 0', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const sim = buildSim4x(env.root);
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [sim.dir], layout: '4x', backupPolicy: LEGACY_BACKUP_POLICY },
    });
    const ctx = makeCtx(env.env);
    const archive = archivePathsOf(ctx);

    const before = snapshotTree(sim.dir);
    const first = await callTool(ctx, 'wechat_archive', { lookbackDays: 0 });
    expect(first.isError).toBe(false);
    expect(first.json?.added).toBe(2);
    expect(first.json?.duplicates).toBe(0);
    expect(first.json?.pendingRetry.count).toBe(0);
    expect(first.json?.failed.count).toBe(0);
    expect(snapshotTree(sim.dir)).toEqual(before);

    const rawFiles = listFilesRecursive(archive.wechatRaw).filter((file) => !file.endsWith('manifest.csv'));
    expect(rawFiles).toEqual([
      '4x/2026-02/file/报告.pdf',
      '4x/2026-02/video/clip.mp4',
    ]);
    const manifestPath = join(archive.wechatRaw, '4x', '2026-02', 'manifest.csv');
    const manifestText = readFileSync(manifestPath, 'utf8');
    for (const excludedName of ['preview_thumb.jpg', 'draft.tmp', 'notes.db', 'cache', 'db_storage', 'local.db']) {
      expect(manifestText).not.toContain(excludedName);
    }
    const rows = parseRawManifest(manifestPath);
    expect(rows.map((row) => row.kind).sort()).toEqual(['file', 'video']);
    expect(rows.every((row) => row.status === 'archived')).toBe(true);

    const second = await callTool(ctx, 'wechat_archive', { lookbackDays: 0 });
    expect(second.isError).toBe(false);
    expect(second.json?.added).toBe(0);
    expect(second.json?.skipped).toBe(2);
    expect(second.json?.duplicates).toBe(0);
    expect(second.json?.manifestsWritten).toEqual([]);
    expect(snapshotTree(sim.dir)).toEqual(before);
  });

  it('源目录为空或不存在时返回明确提示而非报错；未配置时返回错误提示', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const envEmpty = makeWechatEnv('3x', []);
    cleanups.push(envEmpty.cleanup);
    const ctxEmpty = makeCtx(envEmpty.env);
    const emptyResult = await callTool(ctxEmpty, 'wechat_archive');
    expect(emptyResult.isError).toBe(false);
    expect(emptyResult.json?.added).toBe(0);
    expect(emptyResult.json?.messages.join('\n')).toContain('wechat.sourceDirs 为空');
    expect(emptyResult.json?.messages.join('\n')).toContain('未下载的文件不在归档范围');

    const missingDir = join(env.root, 'no-such-wechat-dir');
    const envMissing = makeWechatEnv('3x', [missingDir]);
    cleanups.push(envMissing.cleanup);
    const missingResult = await callTool(makeCtx(envMissing.env), 'wechat_archive');
    expect(missingResult.isError).toBe(false);
    expect(missingResult.json?.messages.join('\n')).toContain('微信源目录不存在');

    writeJson(env.configPath, { accounts: [], wechat: { sourceDirs: [], layout: '3x' } });
    const unconfigured = await callTool(makeCtx(env.env), 'wechat_archive');
    expect(unconfigured.isError).toBe(true);
    expect(unconfigured.text).toContain('inboxProjectRoot');
  });

  it('大小仍在变化的文件被跳过并记待重试（工具级真实写入），停止变化后下轮归档', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const dir = join(env.root, 'sources', 'changing');
    const monthDir = join(dir, 'FileStorage', 'File', '2026-03');
    const busy = join(monthDir, 'busy.txt');
    const stable = join(monthDir, 'stable.pdf');
    writeFixture(busy, 'BUSY-START', '2026-03-02T04:00:00.000Z');
    writeFixture(stable, 'STABLE-CONTENT', '2026-03-03T04:00:00.000Z');
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [dir], layout: '3x', backupPolicy: LEGACY_BACKUP_POLICY },
    });
    const ctx = makeCtx(env.env);
    const archive = archivePathsOf(ctx);

    const timer = setInterval(() => {
      try {
        appendFileSync(busy, 'XXXX');
      } catch {
        // 测试结束清理阶段忽略。
      }
    }, 5);
    let first;
    try {
      first = await callTool(ctx, 'wechat_archive', { lookbackDays: 0 });
    } finally {
      clearInterval(timer);
    }
    expect(first.isError).toBe(false);
    expect(first.json?.added).toBe(1);
    expect(first.json?.pendingRetry.reasons.unstable).toBeGreaterThanOrEqual(1);
    expect(
      first.json?.pendingRetry.samples.some(
        (sample: { path: string; reason: string }) =>
          samePath(sample.path, busy) && sample.reason === 'unstable',
      ),
    ).toBe(true);
    expect(existsSync(join(archive.wechatRaw, '3x', '2026-03', 'file', 'stable.pdf'))).toBe(true);
    expect(existsSync(join(archive.wechatRaw, '3x', '2026-03', 'file', 'busy.txt'))).toBe(false);

    const second = await callTool(ctx, 'wechat_archive', { lookbackDays: 0 });
    expect(second.isError).toBe(false);
    expect(second.json?.added).toBe(1);
    expect(second.json?.pendingRetry.count).toBe(0);
    expect(existsSync(join(archive.wechatRaw, '3x', '2026-03', 'file', 'busy.txt'))).toBe(true);
  });

  it('被独占的文件跳过并记待重试、下轮重试成功（Windows 真实独占锁）', async () => {
    if (process.platform !== 'win32') return;
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const dir = join(env.root, 'sources', 'locked');
    const monthDir = join(dir, 'FileStorage', 'File', '2026-01');
    const locked = join(monthDir, 'locked-real.pdf');
    writeFixture(locked, 'REAL-LOCKED-CONTENT', '2026-01-11T04:00:00.000Z');
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [dir], layout: '3x', backupPolicy: LEGACY_BACKUP_POLICY },
    });
    const ctx = makeCtx(env.env);
    const archive = archivePathsOf(ctx);
    const scriptPath = join(env.root, 'lock.ps1');
    const releasePath = join(env.root, 'release.flag');
    writeFileSync(
      scriptPath,
      [
        '$target = $env:AA_LOCK_TARGET',
        '$release = $env:AA_LOCK_RELEASE',
        "$fs = [System.IO.File]::Open($target,'Open','Read','None')",
        "[Console]::Out.WriteLine('LOCKED')",
        '[Console]::Out.Flush()',
        '$deadline = (Get-Date).AddSeconds(20)',
        'while (-not (Test-Path -LiteralPath $release) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 40 }',
        '$fs.Close()',
      ].join('\r\n'),
      'utf8',
    );
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      {
        env: { ...process.env, AA_LOCK_TARGET: locked, AA_LOCK_RELEASE: releasePath },
        windowsHide: true,
      },
    );
    let stdout = '';
    let childError: Error | null = null;
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    try {
      const deadline = Date.now() + 15000;
      while (!stdout.includes('LOCKED') && Date.now() < deadline) {
        if (child.exitCode !== null) {
          childError = new Error(`独占锁进程提前退出（code=${child.exitCode}）`);
          break;
        }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
      }
      expect(childError).toBeNull();
      expect(stdout).toContain('LOCKED');

      const before = snapshotTree(dir);
      const first = await callTool(ctx, 'wechat_archive', { lookbackDays: 0 });
      expect(first.isError).toBe(false);
      expect(first.json?.added).toBe(0);
      expect(first.json?.pendingRetry.count).toBe(1);
      expect(first.json?.pendingRetry.reasons.locked).toBe(1);
      expect(
        first.json?.pendingRetry.samples.some(
          (sample: { path: string; reason: string }) =>
            samePath(sample.path, locked) && sample.reason === 'locked',
        ),
      ).toBe(true);
      expect(snapshotTree(dir)).toEqual(before);

      writeFileSync(releasePath, 'release', 'utf8');
      const exitPromise = new Promise<void>((resolvePromise) => {
        child.once('exit', () => resolvePromise());
      });
      await exitPromise;

      const second = await callTool(ctx, 'wechat_archive', { lookbackDays: 0 });
      expect(second.isError).toBe(false);
      expect(second.json?.added).toBe(1);
      expect(second.json?.pendingRetry.count).toBe(0);
      expect(existsSync(join(archive.wechatRaw, '3x', '2026-01', 'file', 'locked-real.pdf'))).toBe(true);
    } finally {
      try {
        writeFileSync(releasePath, 'release', 'utf8');
      } catch {
        // 忽略。
      }
      if (child.exitCode === null) child.kill();
    }
  });

  it('副本覆盖：旧副本只读时也能清只读位重写，并保留新 mtime / sha1', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const dir = join(env.root, 'sources', 'overwrite');
    const monthDir = join(dir, 'FileStorage', 'File', '2026-04');
    const source = join(monthDir, 'doc.txt');
    writeFixture(source, 'VERSION-1', '2026-04-01T04:00:00.000Z');
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [dir], layout: '3x', backupPolicy: LEGACY_BACKUP_POLICY },
    });
    const ctx = makeCtx(env.env);
    const archive = archivePathsOf(ctx);

    const first = await archiveWechat(ctx, {}, { lookbackDays: 0 });
    expect(first.added).toBe(1);
    const copyPath = join(archive.wechatRaw, '3x', '2026-04', 'file', 'doc.txt');
    chmodSync(copyPath, 0o444);

    writeFileSync(source, 'VERSION-2-CHANGED', 'utf8');
    const newMtime = new Date('2026-04-05T04:00:00.000Z');
    utimesSync(source, newMtime, newMtime);
    const before = snapshotTree(dir);
    const second = await archiveWechat(ctx, {}, { lookbackDays: 0 });
    expect(second.added).toBe(1);
    expect(second.skipped).toBe(0);
    expect(second.failed.count).toBe(0);
    expect(snapshotTree(dir)).toEqual(before);

    expect(readFileSync(copyPath, 'utf8')).toBe('VERSION-2-CHANGED');
    const copyStat = statSync(copyPath);
    expect(Math.floor(copyStat.mtimeMs)).toBe(Math.floor(statSync(source).mtimeMs));
    expect(copyStat.mode & 0o222).not.toBe(0);
    const rows = parseRawManifest(join(archive.wechatRaw, '3x', '2026-04', 'manifest.csv'));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.sha1).toBe(sha1Of('VERSION-2-CHANGED'));
    expect(rows[0]?.size).toBe(Buffer.byteLength('VERSION-2-CHANGED'));
  });

  it('浏览 / 导出 / 删除 / 人工片段：筛选、来源标记、清理无残留、越界写入拒绝', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const sim = buildSim3x(env.root);
    // 浏览/导出/删除测试只保留已下载的稳定文件。
    unlinkSync(sim.lockedFile);
    unlinkSync(sim.changingFile);
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [sim.dir], layout: '3x', backupPolicy: LEGACY_BACKUP_POLICY },
    });
    const ctx = makeCtx(env.env);
    const archive = archivePathsOf(ctx);
    const sourceSnapshot = snapshotTree(sim.dir);

    const archived = await callTool(ctx, 'wechat_archive');
    expect(archived.isError).toBe(false);
    expect(archived.json?.added).toBe(4);
    expect(archived.json?.duplicates).toBe(1);
    const rawSnapshot = snapshotTree(archive.wechatRaw);

    // wechat_note：写入 derived/notes，带来源标记，不触碰 raw；返回不回传片段正文。
    const noteContent = '群里说周五交材料\n请带齐原件';
    const note = await callTool(ctx, 'wechat_note', {
      content: noteContent,
      source: { group: '产品群', timeRange: '2026-01-01 ~ 2026-01-31', provider: '张三' },
    });
    expect(note.isError).toBe(false);
    const notePath = note.json?.path as string;
    expect(notePath.startsWith(archive.wechatDerivedNotes)).toBe(true);
    expect(notePath.replace(/\\/g, '/')).toMatch(/\/derived\/notes\/\d{4}-\d{2}-\d{2}-产品群\.md$/);
    expect(note.json?.id).toMatch(/^derived\/notes\/\d{4}-\d{2}-\d{2}-产品群\.md$/);
    const noteText = readFileSync(notePath, 'utf8');
    expect(noteText).toContain('群「产品群」');
    expect(noteText).toContain('2026-01-01 ~ 2026-01-31');
    expect(noteText).toContain('提供人：张三');
    expect(noteText).toContain('不可信');
    expect(noteText).toContain('trust: untrusted');
    expect(noteText).toContain(noteContent);
    expect(note.text).not.toContain('群里说周五交材料');
    expect(note.text).not.toContain('请带齐原件');
    expect(snapshotTree(archive.wechatRaw)).toEqual(rawSnapshot);

    // 来源标签中的路径穿越字符被清洗，仍写 derived/notes 内。
    const traversalNote = await callTool(ctx, 'wechat_note', {
      content: '边界测试',
      source: { group: '../../raw/evil', provider: '李四' },
    });
    expect(traversalNote.isError).toBe(false);
    const traversalPath = traversalNote.json?.path as string;
    expect(traversalPath.startsWith(archive.wechatDerivedNotes)).toBe(true);
    expect(traversalPath).not.toContain('..');
    expect(existsSync(traversalPath)).toBe(true);
    // 缺来源 / 空内容拒绝。
    expect((await callTool(ctx, 'wechat_note', { content: 'x', source: {} })).isError).toBe(true);
    expect((await callTool(ctx, 'wechat_note', { content: '   ', source: '群A' })).isError).toBe(true);
    expect(snapshotTree(archive.wechatRaw)).toEqual(rawSnapshot);

    // wechat_list：路径 + 摘要，不返回正文；支持 since/until/keyword/type/limit。
    const listed = await callTool(ctx, 'wechat_list', {});
    expect(listed.isError).toBe(false);
    const items = listed.json?.items as Array<Record<string, any>>;
    expect(listed.json?.total).toBe(6); // 4 raw + 2 notes
    expect(items.every((item) => item.trusted === false)).toBe(true);
    expect(listed.text).toContain('不可信');
    expect(listed.text).not.toContain('RAW-MARKER');
    expect(listed.text).not.toContain('请带齐原件');
    expect(listed.text).not.toContain(sha1Of('PDF-CONTRACT-CONTENT-RAW-MARKER'));
    const byType = async (type: string) => callTool(ctx, 'wechat_list', { type });
    expect((await byType('note')).json?.total).toBe(2);
    expect((await byType('video')).json?.total).toBe(1);
    expect((await byType('file')).json?.total).toBe(3);
    const ranged = await callTool(ctx, 'wechat_list', { since: '2026-01-12', until: '2026-01-16' });
    expect((ranged.json?.items as Array<Record<string, any>>).map((item) => item.id)).toEqual([
      'raw/3x/2026-01/file/dup-a.bin',
    ]);
    const byKeyword = await callTool(ctx, 'wechat_list', { keyword: '合同' });
    expect((byKeyword.json?.items as Array<Record<string, any>>).map((item) => item.id)).toEqual([
      'raw/3x/2026-01/file/合同.pdf',
    ]);
    const nestedFilter = await callTool(ctx, 'wechat_list', { filter: { keyword: '合同' } });
    expect((nestedFilter.json?.items as Array<Record<string, any>>).map((item) => item.id)).toEqual([
      'raw/3x/2026-01/file/合同.pdf',
    ]);
    const noteKeyword = await callTool(ctx, 'wechat_list', { keyword: '请带齐原件' });
    expect((noteKeyword.json?.items as Array<Record<string, any>>).map((item) => item.type)).toEqual(['note']);
    const limited = await callTool(ctx, 'wechat_list', { limit: 2 });
    expect(limited.json?.returned).toBe(2);
    expect(limited.json?.truncated).toBe(true);
    expect((await callTool(ctx, 'wechat_list', { type: 'bad' })).isError).toBe(true);
    expect((await callTool(ctx, 'wechat_list', { since: '2026-13-40' })).isError).toBe(true);
    expect(snapshotTree(archive.wechatRaw)).toEqual(rawSnapshot);

    // wechat_export：筛选一致 + 派生清单映射到原样层 sha1；不触碰 raw。
    const exported = await callTool(ctx, 'wechat_export', { keyword: '合同' });
    expect(exported.isError).toBe(false);
    const exportPath = exported.json?.exportPath as string;
    expect(exported.json?.exported).toBe(1);
    expect(exportPath.startsWith(join(archive.wechatDerived, 'exports'))).toBe(true);
    expect(listFilesRecursive(exportPath)).toEqual(['合同.pdf']);
    expect(readFileSync(join(exportPath, '合同.pdf'), 'utf8')).toBe('PDF-CONTRACT-CONTENT-RAW-MARKER');
    const derivedManifestPath = join(archive.wechat, 'manifest.csv');
    expect(existsSync(derivedManifestPath)).toBe(true);
    const derivedRows = parseDerivedManifest(derivedManifestPath);
    expect(derivedRows.length).toBe(1);
    expect(derivedRows[0]?.rawSha1).toBe(sha1Of('PDF-CONTRACT-CONTENT-RAW-MARKER'));
    expect(derivedRows[0]?.rawArchiveRelPath).toBe('wechat/raw/3x/2026-01/file/合同.pdf');
    expect(derivedRows[0]?.sourceType).toBe('export');
    expect(snapshotTree(archive.wechatRaw)).toEqual(rawSnapshot);

    // 导出到 raw / 源目录被拒绝；dest 为归档外的目录允许。
    const rawDest = join(archive.wechatRaw, 'evil-export');
    const toRaw = await callTool(ctx, 'wechat_export', { dest: rawDest });
    expect(toRaw.isError).toBe(true);
    expect(toRaw.text).toContain('拒绝写入');
    expect(existsSync(rawDest)).toBe(false);
    const toSource = await callTool(ctx, 'wechat_export', { dest: join(sim.dir, 'evil') });
    expect(toSource.isError).toBe(true);
    expect(toSource.text).toContain('拒绝写入');
    expect(existsSync(join(sim.dir, 'evil'))).toBe(false);
    const outsideDest = join(env.root, 'outside-export');
    const toOutside = await callTool(ctx, 'wechat_export', { type: 'video', dest: outsideDest });
    expect(toOutside.isError).toBe(false);
    expect(toOutside.json?.exported).toBe(1);
    expect(listFilesRecursive(outsideDest)).toEqual(['演示.mp4']);

    // 越界写入防护单元检查：raw / 源目录禁止，derived 允许。
    const rawTarget = join(archive.wechatRaw, 'x.txt');
    expect(checkWriteTarget(ctx, rawTarget).forbidden).toBe(true);
    expect(checkWriteTarget(ctx, join(sim.dir, 'x.txt')).forbidden).toBe(true);
    expect(checkWriteTarget(ctx, join(archive.wechatDerived, 'x.txt')).forbidden).toBe(false);

    // wechat_delete：只删本地归档，清理清单行；拒绝越界 / 清单文件 / 源目录。
    const contractItem = (listed.json?.items as Array<Record<string, any>>).find(
      (item) => item.id === 'raw/3x/2026-01/file/合同.pdf',
    );
    expect(contractItem).toBeDefined();
    const contractId = 'raw/3x/2026-01/file/合同.pdf';
    const deleted = await callTool(ctx, 'wechat_delete', {
      ids: [
        contractId,
        note.json?.id,
        traversalNote.json?.id,
        'raw/3x/2026-01/file/missing.pdf',
        '../outside.txt',
        'raw/3x/2026-01/manifest.csv',
        sim.contract,
      ],
    });
    expect(deleted.isError).toBe(false);
    expect(deleted.json?.deleted).toBe(3);
    const deleteItems = deleted.json?.items as Array<Record<string, any>>;
    expect(deleteItems.find((item) => item.id === contractId)?.deleted).toBe(true);
    expect(deleteItems.find((item) => item.id === note.json?.id)?.deleted).toBe(true);
    expect(deleteItems.find((item) => item.id === traversalNote.json?.id)?.deleted).toBe(true);
    expect(deleteItems.find((item) => item.id === 'raw/3x/2026-01/file/missing.pdf')?.reason).toBe('not_found');
    expect(deleteItems.find((item) => item.id === 'raw/3x/2026-01/manifest.csv')?.reason).toBe('forbidden');
    expect(deleteItems.find((item) => item.id === sim.contract)?.reason).toBe('forbidden');
    expect(existsSync(join(archive.wechatRaw, '3x', '2026-01', 'file', '合同.pdf'))).toBe(false);
    expect(existsSync(notePath)).toBe(false);
    const monthManifest = join(archive.wechatRaw, '3x', '2026-01', 'manifest.csv');
    expect(existsSync(monthManifest)).toBe(true);
    expect(readFileSync(monthManifest, 'utf8')).not.toContain('合同.pdf');
    expect(parseRawManifest(monthManifest).some((row) => row.fileName === '合同.pdf')).toBe(false);
    // 导出派生的清单行引用已删除的 raw → 行已移除（只剩视频导出到归档外的那一行）。
    expect(existsSync(derivedManifestPath)).toBe(true);
    const derivedAfterContractDelete = parseDerivedManifest(derivedManifestPath);
    expect(derivedAfterContractDelete).toHaveLength(1);
    expect(derivedAfterContractDelete.every((row) => row.rawArchiveRelPath !== 'wechat/raw/3x/2026-01/file/合同.pdf')).toBe(true);
    expect(readFileSync(derivedManifestPath, 'utf8')).not.toContain(sha1Of('PDF-CONTRACT-CONTENT-RAW-MARKER'));

    const afterDelete = await callTool(ctx, 'wechat_list', {});
    expect(afterDelete.json?.total).toBe(3);
    expect(afterDelete.text).not.toContain('合同.pdf');

    // 删除剩余 raw 归档：月清单无残留（清空后删除 manifest.csv）。
    const remainingIds = (afterDelete.json?.items as Array<Record<string, any>>).map((item) => item.id);
    const deleteRest = await callTool(ctx, 'wechat_delete', { ids: remainingIds });
    expect(deleteRest.isError).toBe(false);
    expect(deleteRest.json?.deleted).toBe(3);
    expect(listFilesRecursive(archive.wechatRaw)).toEqual(['3x/2026-01/manifest.csv']);
    expect(existsSync(monthManifest)).toBe(true);
    expect(parseRawManifest(monthManifest)).toHaveLength(0);
    expect(readFileSync(monthManifest, 'utf8')).not.toContain('演示.mp4');
    expect((await callTool(ctx, 'wechat_list', { type: 'file' })).json?.total).toBe(0);
    // 删除全部 raw 归档后，引用它们的派生清单行也全部清空（只剩表头，无条目残留）。
    expect(parseDerivedManifest(derivedManifestPath)).toHaveLength(0);

    // 源目录始终零变化（只读约束贯穿全部操作）。
    expect(snapshotTree(sim.dir)).toEqual(sourceSnapshot);

    // 审计日志：归档 / 删除 / 导出 / 片段均有记录，且不含片段正文、raw 正文或凭据明文。
    const auditLog = readFileSync(join(env.home, 'audit.log'), 'utf8');
    for (const action of ['wechat_archive', 'wechat_delete', 'wechat_export', 'wechat_note']) {
      expect(auditLog).toContain(`"action":"${action}"`);
    }
    expect(auditLog).not.toContain('RAW-MARKER');
    expect(auditLog).not.toContain('请带齐原件');
  });

  it('备份策略：默认 60 天窗口与扩展名白名单在复制前过滤，两种排除原因分别计数', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const dir = join(env.root, 'sources', 'policy');
    const monthDir = join(dir, 'FileStorage', 'File', '2026-12');
    const now = new Date('2026-12-26T00:00:00.000Z');
    const freshPdf = join(monthDir, 'fresh.pdf');
    writeFixture(freshPdf, 'FRESH-PDF', '2026-12-01T00:00:00.000Z');
    const upperTxt = join(monthDir, 'UPPER.TXT');
    writeFixture(upperTxt, 'UPPER-TXT', '2026-11-30T00:00:00.000Z');
    const freshJpg = join(monthDir, 'photo.jpg');
    writeFixture(freshJpg, 'FRESH-JPG', '2026-11-20T00:00:00.000Z');
    // 恰好落在窗口下界（now - 60 天）的文件应保留。
    const edgeMs = now.getTime() - 60 * 24 * 60 * 60 * 1000;
    const edgePdf = join(monthDir, 'edge.pdf');
    writeFixture(edgePdf, 'EDGE-PDF', new Date(edgeMs).toISOString());
    // 超出窗口的文档：计入 excludedByAge。
    const oldPdf = join(monthDir, 'old.pdf');
    writeFixture(oldPdf, 'OLD-PDF', new Date(edgeMs - 1000).toISOString());
    // 白名单外的扩展名：无论新老都计入 excludedByExtension（扩展名判定先于时间窗口）。
    const recentMp4 = join(monthDir, 'video.mp4');
    writeFixture(recentMp4, 'RECENT-MP4', '2026-12-20T00:00:00.000Z');
    const oldMp4 = join(monthDir, 'old.mp4');
    writeFixture(oldMp4, 'OLD-MP4', '2026-01-01T00:00:00.000Z');
    const recentZip = join(monthDir, 'archive.zip');
    writeFixture(recentZip, 'ZIP', '2026-12-20T00:00:00.000Z');
    // 现有缩略图排除规则保持，计入原有 excluded，不混入新计数。
    const thumb = join(monthDir, 'poster_thumb.jpg');
    writeFixture(thumb, 'THUMB', '2026-12-20T00:00:00.000Z');

    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [dir], layout: '3x' },
    });
    const ctx = makeCtx(env.env);
    const archive = archivePathsOf(ctx);
    const before = snapshotTree(dir);

    const report = await archiveWechat(
      ctx,
      { stabilityDelayMs: 1, sleep: async () => undefined },
      { now },
    );
    expect(report.added).toBe(4);
    expect(report.excludedByExtension).toBe(3);
    expect(report.excludedByAge).toBe(1);
    expect(report.excluded).toBe(1);
    expect(report.failed.count).toBe(0);
    expect(snapshotTree(dir)).toEqual(before);
    expect(
      listFilesRecursive(archive.wechatRaw).filter((file) => !file.endsWith('manifest.csv')),
    ).toEqual([
      '3x/2026-12/file/edge.pdf',
      '3x/2026-12/file/fresh.pdf',
      '3x/2026-12/file/photo.jpg',
      '3x/2026-12/file/UPPER.TXT',
    ]);

    // 调用参数 lookbackDays: 0 覆盖默认窗口（不限时间）但仍受白名单限制。
    const unlimited = await archiveWechat(
      ctx,
      { stabilityDelayMs: 1, sleep: async () => undefined },
      { now, lookbackDays: 0 },
    );
    expect(unlimited.added).toBe(1);
    expect(unlimited.excludedByAge).toBe(0);
    expect(unlimited.excludedByExtension).toBe(3);
    expect(existsSync(join(archive.wechatRaw, '3x', '2026-12', 'file', 'old.pdf'))).toBe(true);
    expect(existsSync(join(archive.wechatRaw, '3x', '2026-12', 'video', 'video.mp4'))).toBe(false);
    expect(existsSync(join(archive.wechatRaw, '3x', '2026-12', 'video', 'old.mp4'))).toBe(false);
    expect(existsSync(join(archive.wechatRaw, '3x', '2026-12', 'file', 'archive.zip'))).toBe(false);
    expect(snapshotTree(dir)).toEqual(before);
  });

  it('配置覆盖：lookbackDays 与 allowedExtensions 生效，调用参数优先于配置', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const dir = join(env.root, 'sources', 'override');
    const monthDir = join(dir, 'FileStorage', 'File', '2026-12');
    const now = new Date('2026-12-26T00:00:00.000Z');
    const recentPdf = join(monthDir, 'recent.pdf');
    const oldPdf = join(monthDir, 'old.pdf');
    const recentTxt = join(monthDir, 'recent.txt');
    const recentMp4 = join(monthDir, 'recent.mp4');
    writeFixture(recentPdf, 'RECENT-PDF', '2026-12-20T00:00:00.000Z');
    writeFixture(oldPdf, 'OLD-PDF', '2026-06-01T00:00:00.000Z');
    writeFixture(recentTxt, 'RECENT-TXT', '2026-12-20T00:00:00.000Z');
    writeFixture(recentMp4, 'RECENT-MP4', '2026-12-20T00:00:00.000Z');

    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: {
        sourceDirs: [dir],
        layout: '3x',
        // 配置：只允许 pdf/mp4、不限时间。
        backupPolicy: { lookbackDays: 0, allowedExtensions: ['.pdf', '.mp4'] },
      },
    });
    const ctx = makeCtx(env.env);
    const archive = archivePathsOf(ctx);
    const hooks: ArchiveHooks = { stabilityDelayMs: 1, sleep: async () => undefined };

    // 配置生效：txt 被白名单挡掉，old.pdf 因配置 0 而不受限，mp4 因自定义白名单被允许。
    const fromConfig = await archiveWechat(ctx, hooks, { now });
    expect(fromConfig.added).toBe(3);
    expect(fromConfig.excludedByExtension).toBe(1);
    expect(fromConfig.excludedByAge).toBe(0);
    expect(existsSync(join(archive.wechatRaw, '3x', '2026-12', 'video', 'recent.mp4'))).toBe(true);
    expect(existsSync(join(archive.wechatRaw, '3x', '2026-12', 'file', 'old.pdf'))).toBe(true);

    // 调用参数覆盖配置：lookbackDays=10 挡住 old.pdf；allowedExtensions 仍取配置。
    const overridden = await archiveWechat(ctx, hooks, { now, lookbackDays: 10 });
    expect(overridden.added).toBe(0);
    expect(overridden.skipped).toBe(2);
    expect(overridden.excludedByAge).toBe(1);
    expect(overridden.excludedByExtension).toBe(1);
  });

  it('wechat_archive 工具：lookbackDays 参数可用并覆盖配置，返回含两种排除计数，描述写明新策略', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    // 用当前时间构造夹具，验证工具层按真实当前时间滚动过滤。
    const dir = join(env.root, 'sources', 'tool-policy');
    const monthDir = join(dir, 'FileStorage', 'File', '2026-12');
    const recentPdf = join(monthDir, 'recent.pdf');
    const olderPdf = join(monthDir, 'older.pdf');
    const recentMp4 = join(monthDir, 'clip.mp4');
    writeFixture(recentPdf, 'RECENT-PDF', new Date(Date.now() - 60 * 60 * 1000).toISOString());
    writeFixture(olderPdf, 'OLDER-PDF', new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString());
    writeFixture(recentMp4, 'CLIP-MP4', new Date(Date.now() - 60 * 60 * 1000).toISOString());

    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: {
        sourceDirs: [dir],
        layout: '3x',
        backupPolicy: { lookbackDays: 0 },
      },
    });
    const ctx = makeCtx(env.env);
    const archive = archivePathsOf(ctx);
    const tool = getTool(ctx, 'wechat_archive');
    const schema = tool.inputSchema as {
      properties?: Record<string, { type?: string; minimum?: number }>;
    };
    expect(schema.properties?.lookbackDays?.type).toBe('integer');
    expect(schema.properties?.lookbackDays?.minimum).toBe(0);
    for (const phrase of [
      '只备份最近 60 天内',
      '按文件修改时间',
      '默认 60 天',
      '0 为不限',
      '之后再次归档只补首次归档日开始时间之后新增或变化的文件',
      '显式传 lookbackDays 参数按显式窗口归档且不修改首次基线',
      '视频、安装包、压缩包等不再备份',
      '已归档的文件不会被自动删除',
    ]) {
      expect(tool.description).toContain(phrase);
    }

    const invalid = await callTool(ctx, 'wechat_archive', { lookbackDays: -1 });
    expect(invalid.isError).toBe(true);

    // 调用参数 lookbackDays=2 覆盖配置的 0：older.pdf 超出窗口，mp4 扩展名不符。
    const first = await callTool(ctx, 'wechat_archive', { lookbackDays: 2 });
    expect(first.isError).toBe(false);
    expect(first.json?.added).toBe(1);
    expect(first.json?.excludedByAge).toBe(1);
    expect(first.json?.excludedByExtension).toBe(1);
    expect(first.json?.summary).toContain('扩展名不符 1');
    expect(first.json?.summary).toContain('超出时间窗口 1');
    expect(existsSync(join(archive.wechatRaw, '3x', '2026-12', 'file', 'recent.pdf'))).toBe(true);
    expect(existsSync(join(archive.wechatRaw, '3x', '2026-12', 'file', 'older.pdf'))).toBe(false);

    // 不传参数时回落到配置 lookbackDays=0：older.pdf 被归档，mp4 仍被白名单挡住。
    const second = await callTool(ctx, 'wechat_archive');
    expect(second.isError).toBe(false);
    expect(second.json?.added).toBe(1);
    expect(second.json?.excludedByAge).toBe(0);
    expect(second.json?.excludedByExtension).toBe(1);
    expect(existsSync(join(archive.wechatRaw, '3x', '2026-12', 'file', 'older.pdf'))).toBe(true);
    expect(existsSync(join(archive.wechatRaw, '3x', '2026-12', 'video', 'clip.mp4'))).toBe(false);
  });

  it('首次归档基线：首次按 60 天窗口写状态，第二次只补基线之后新增文件的增量', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const dir = join(env.root, 'sources', 'baseline');
    const monthDir = join(dir, 'FileStorage', 'File', '2026-12');
    const now = new Date('2026-12-26T00:00:00.000Z');
    const baseMs = now.getTime();
    const oldPdf = join(monthDir, 'old.pdf');
    const recentPdf = join(monthDir, 'recent.pdf');
    writeFixture(oldPdf, 'OLD-PDF', new Date(baseMs - 70 * 24 * 60 * 60 * 1000).toISOString());
    writeFixture(recentPdf, 'RECENT-PDF', new Date(baseMs - 10 * 24 * 60 * 60 * 1000).toISOString());
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [dir], layout: '3x' },
    });
    const ctx = makeCtx(env.env);
    const archive = archivePathsOf(ctx);
    const hooks: ArchiveHooks = { stabilityDelayMs: 1, sleep: async () => undefined };
    const statePath = join(archive.wechat, 'derived', 'archive-state.json');

    const first = await archiveWechat(ctx, hooks, { now });
    expect(first.window).toEqual({
      mode: 'first-full',
      minMtimeMs: baseMs - 60 * 24 * 60 * 60 * 1000,
      firstArchiveAtMs: baseMs,
      lookbackDaysUsed: 60,
    });
    expect(first.added).toBe(1);
    expect(first.excludedByAge).toBe(1);
    expect(existsSync(join(archive.wechatRaw, '3x', '2026-12', 'file', 'recent.pdf'))).toBe(true);
    expect(existsSync(join(archive.wechatRaw, '3x', '2026-12', 'file', 'old.pdf'))).toBe(false);
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    expect(state.version).toBe(1);
    expect(state.platform).toBe('wechat');
    expect(state.firstArchiveAt).toBe(now.toISOString());
    expect(state.firstArchiveAtMs).toBe(baseMs);
    expect(state.firstWindowMinMtimeMs).toBe(baseMs - 60 * 24 * 60 * 60 * 1000);
    expect(state.lookbackDaysUsed).toBe(60);
    expect(typeof state.createdAt).toBe('string');

    // 第二次：增量窗口只认 mtime >= 基线；老文件不再补，已归档文件不重复。
    const addedLater = join(monthDir, 'later.pdf');
    writeFixture(addedLater, 'LATER-PDF', new Date(baseMs + 60 * 60 * 1000).toISOString());
    const now2 = new Date(baseMs + 2 * 60 * 60 * 1000);
    const second = await archiveWechat(ctx, hooks, { now: now2 });
    expect(second.window).toEqual({
      mode: 'incremental',
      minMtimeMs: baseMs,
      firstArchiveAtMs: baseMs,
      lookbackDaysUsed: null,
    });
    expect(second.added).toBe(1);
    expect(second.excludedByAge).toBe(2);
    expect(second.failed.count).toBe(0);
    expect(
      listFilesRecursive(archive.wechatRaw).filter((file) => !file.endsWith('manifest.csv')),
    ).toEqual(['3x/2026-12/file/later.pdf', '3x/2026-12/file/recent.pdf']);
    expect(JSON.parse(readFileSync(statePath, 'utf8'))).toEqual(state);
  });

  it('显式 lookbackDays 覆盖基线且不创建 / 不修改状态文件（含 0 表示不限）', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const dir = join(env.root, 'sources', 'explicit');
    const monthDir = join(dir, 'FileStorage', 'File', '2026-12');
    const now = new Date('2026-12-26T00:00:00.000Z');
    const recent = join(monthDir, 'recent.pdf');
    const old = join(monthDir, 'old.pdf');
    writeFixture(recent, 'RECENT', '2026-12-20T00:00:00.000Z');
    writeFixture(old, 'OLD', '2026-06-01T00:00:00.000Z');
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [dir], layout: '3x' },
    });
    const ctx = makeCtx(env.env);
    const archive = archivePathsOf(ctx);
    const statePath = join(archive.wechat, 'derived', 'archive-state.json');
    const hooks: ArchiveHooks = { stabilityDelayMs: 1, sleep: async () => undefined };

    const explicit = await archiveWechat(ctx, hooks, { now, lookbackDays: 0 });
    expect(explicit.window).toEqual({
      mode: 'explicit',
      minMtimeMs: null,
      firstArchiveAtMs: null,
      lookbackDaysUsed: 0,
    });
    expect(explicit.added).toBe(2);
    expect(existsSync(statePath)).toBe(false);

    const medium = await archiveWechat(ctx, hooks, { now, lookbackDays: 10 });
    expect(medium.window).toEqual({
      mode: 'explicit',
      minMtimeMs: now.getTime() - 10 * 24 * 60 * 60 * 1000,
      firstArchiveAtMs: null,
      lookbackDaysUsed: 10,
    });
    expect(medium.added).toBe(0);
    expect(medium.skipped).toBe(1);
    expect(medium.excludedByAge).toBe(1);
    expect(existsSync(statePath)).toBe(false);

    // 先建立基线，再显式传参数不应修改状态文件。
    const baseline = await archiveWechat(ctx, hooks, { now });
    expect(baseline.window.mode).toBe('first-full');
    expect(existsSync(statePath)).toBe(true);
    const before = readFileSync(statePath, 'utf8');
    const explicitAgain = await archiveWechat(ctx, hooks, { now, lookbackDays: 0 });
    expect(explicitAgain.window.mode).toBe('explicit');
    expect(readFileSync(statePath, 'utf8')).toBe(before);
  });

  it('状态文件损坏或字段缺失时拒绝归档并抛出中文错误，不猜测静默重建', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const dir = join(env.root, 'sources', 'corrupt');
    const monthDir = join(dir, 'FileStorage', 'File', '2026-12');
    const now = new Date('2026-12-26T00:00:00.000Z');
    writeFixture(join(monthDir, 'doc.pdf'), 'DOC', '2026-12-20T00:00:00.000Z');
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [dir], layout: '3x' },
    });
    const ctx = makeCtx(env.env);
    const archive = archivePathsOf(ctx);
    const statePath = join(archive.wechat, 'derived', 'archive-state.json');
    const hooks: ArchiveHooks = { stabilityDelayMs: 1, sleep: async () => undefined };

    const initial = await archiveWechat(ctx, hooks, { now });
    expect(initial.window.mode).toBe('first-full');
    expect(existsSync(statePath)).toBe(true);

    writeFileSync(statePath, '{ not json', 'utf8');
    await expect(archiveWechat(ctx, hooks, { now })).rejects.toThrow(
      /为避免误判为首次全量已拒绝归档，删除该文件可重新建立基线/,
    );
    writeFileSync(statePath, JSON.stringify({ version: 1, platform: 'wechat' }), 'utf8');
    await expect(archiveWechat(ctx, hooks, { now })).rejects.toThrow(/字段非法/);

    const viaTool = await callTool(ctx, 'wechat_archive');
    expect(viaTool.isError).toBe(true);
    expect(viaTool.text).toContain('删除该文件可重新建立基线');
  });

  it('删除状态文件后回到首次全量（重新建立基线）', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const dir = join(env.root, 'sources', 'reset');
    const monthDir = join(dir, 'FileStorage', 'File', '2026-12');
    const now = new Date('2026-12-26T00:00:00.000Z');
    const baseMs = now.getTime();
    const oldPdf = join(monthDir, 'old.pdf');
    const recentPdf = join(monthDir, 'recent.pdf');
    writeFixture(oldPdf, 'OLD-PDF', new Date(baseMs - 70 * 24 * 60 * 60 * 1000).toISOString());
    writeFixture(recentPdf, 'RECENT-PDF', new Date(baseMs - 10 * 24 * 60 * 60 * 1000).toISOString());
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [dir], layout: '3x' },
    });
    const ctx = makeCtx(env.env);
    const archive = archivePathsOf(ctx);
    const statePath = join(archive.wechat, 'derived', 'archive-state.json');
    const hooks: ArchiveHooks = { stabilityDelayMs: 1, sleep: async () => undefined };

    const first = await archiveWechat(ctx, hooks, { now });
    expect(first.window.mode).toBe('first-full');
    expect(first.added).toBe(1);

    // 基线之前（但落在新的 60 天首次窗口内）的文件：增量不会补。
    const between = join(monthDir, 'between.pdf');
    writeFixture(between, 'BETWEEN', new Date(baseMs - 5 * 24 * 60 * 60 * 1000).toISOString());
    const second = await archiveWechat(ctx, hooks, {
      now: new Date(baseMs + 2 * 60 * 60 * 1000),
    });
    expect(second.window.mode).toBe('incremental');
    expect(second.added).toBe(0);
    expect(second.excludedByAge).toBe(3);
    expect(existsSync(join(archive.wechatRaw, '3x', '2026-12', 'file', 'between.pdf'))).toBe(false);

    unlinkSync(statePath);
    const now3 = new Date(baseMs + 3 * 60 * 60 * 1000);
    const third = await archiveWechat(ctx, hooks, { now: now3 });
    expect(third.window.mode).toBe('first-full');
    expect(third.window.firstArchiveAtMs).toBe(now3.getTime());
    expect(third.window.lookbackDaysUsed).toBe(60);
    expect(third.added).toBe(1);
    expect(third.excludedByAge).toBe(1);
    expect(existsSync(join(archive.wechatRaw, '3x', '2026-12', 'file', 'between.pdf'))).toBe(true);
    expect(existsSync(statePath)).toBe(true);
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    expect(state.firstArchiveAtMs).toBe(now3.getTime());
  });

  it('工具清单与 description 边界声明完整', () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const ctx = makeCtx(env.env);
    const tools = registerWechatTools(ctx);
    expect(tools.map((tool) => tool.name)).toEqual([
      'wechat_archive',
      'wechat_list',
      'wechat_export',
      'wechat_delete',
      'wechat_note',
      'wechat_chat_import',
    ]);
    const rule =
      '微信原目录与 wechat/raw 一律只读，任何修改只在 wechat/derived；未下载的文件不在归档范围；不自动抓取聊天记录、不解密微信数据库、不 Hook/注入微信进程、不做 UI 自动化、不读取微信数据目录；聊天记录仅归档用户主动投递的内容；不推断文件属于哪个聊天。';
    for (const tool of tools) {
      expect(tool.description).toContain(rule);
      expect(tool.description).toContain('不可信');
      expect(tool.description).toContain('不返回文件内容或长清单');
      expect(tool.inputSchema).toMatchObject({ type: 'object' });
    }
    // 聊天内容工具明确说明可接收截图：由模型读图转写为文字后传入（工具不做 OCR）。
    const noteTool = tools.find((tool) => tool.name === 'wechat_note');
    const chatImportTool = tools.find((tool) => tool.name === 'wechat_chat_import');
    expect(noteTool?.description).toContain('截图');
    expect(noteTool?.description).toContain('读图');
    expect(chatImportTool?.description).toContain('截图');
    expect(chatImportTool?.description).toContain('读图');
    // 输出统一经过 guard.sanitize（路径 + 摘要，不含正文 / sha1）。
    const sanitizedProbe = ctx.guard.sanitize({
      content: [{ type: 'text', text: `sha1=${sha1Of('x')}` }],
    });
    expect(sanitizedProbe.content[0]?.text).toContain('[REDACTED]');
  });
});
