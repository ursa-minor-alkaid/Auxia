import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { makeTestEnv, writeJson } from '../../../../tests/core/helpers.js';
import type { TestEnv } from '../../../../tests/core/helpers.js';

export function sha1Of(content: string | Buffer): string {
  return createHash('sha1').update(content).digest('hex');
}

export function writeFixture(filePath: string, content: string | Buffer, mtimeIso: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  const date = new Date(mtimeIso);
  utimesSync(filePath, date, date);
}

export function makeWechatEnv(layout: '3x' | '4x', sourceDirs: string[]): TestEnv {
  const env = makeTestEnv();
  writeJson(env.configPath, {
    inboxProjectRoot: env.inbox,
    wechat: { sourceDirs, layout },
  });
  return env;
}

export interface SnapshotFile {
  type: 'file' | 'dir';
  size?: number;
  mtimeMs?: number;
  mode?: number;
  sha1?: string;
}

/** 源目录快照：路径列表 + size + mtime + mode（只读位）+ sha1；用于断言归档前后零变化。 */
export function snapshotTree(root: string): Record<string, SnapshotFile> {
  const result: Record<string, SnapshotFile> = {};
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      const rel = relative(root, abs).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        result[rel] = { type: 'dir' };
        walk(abs);
      } else if (entry.isFile()) {
        const info = statSync(abs);
        let sha1: string;
        try {
          sha1 = sha1Of(readFileSync(abs));
        } catch (err) {
          // 被独占锁定的文件无法读取内容：用错误码占位，仍可比对 size / mtime / mode 零变化。
          sha1 = `UNREADABLE:${(err as NodeJS.ErrnoException).code ?? 'ERROR'}`;
        }
        result[rel] = {
          type: 'file',
          size: info.size,
          mtimeMs: info.mtimeMs,
          mode: info.mode,
          sha1,
        };
      }
    }
  };
  walk(root);
  return result;
}

export function listFilesRecursive(root: string): string[] {
  if (!existsSync(root)) return [];
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) files.push(relative(root, abs).replace(/\\/g, '/'));
    }
  };
  walk(root);
  return files;
}

export interface Sim3x {
  dir: string;
  contract: string;
  dupA: string;
  dupB: string;
  video: string;
  readonlyFile: string;
  lockedFile: string;
  changingFile: string;
  excluded: {
    thumb: string;
    tmp: string;
    db: string;
    dbWal: string;
    dbShm: string;
    cacheBlob: string;
    dbStorageFile: string;
  };
}

export function buildSim3x(root: string): Sim3x {
  const dir = join(root, 'sources', '3x');
  const fileMonth = join(dir, 'FileStorage', 'File', '2026-01');
  const videoMonth = join(dir, 'FileStorage', 'Video', '2026-01');

  const contract = join(fileMonth, '合同.pdf');
  writeFixture(contract, 'PDF-CONTRACT-CONTENT-RAW-MARKER', '2026-01-10T04:00:00.000Z');
  const dupA = join(fileMonth, 'dup-a.bin');
  writeFixture(dupA, 'DUPLICATE-CONTENT-SAME', '2026-01-15T04:00:00.000Z');
  const dupB = join(fileMonth, 'sub', 'dup-b.bin');
  writeFixture(dupB, 'DUPLICATE-CONTENT-SAME', '2026-01-15T05:00:00.000Z');
  const video = join(videoMonth, '演示.mp4');
  writeFixture(video, 'VIDEO-CONTENT-RAW-MARKER', '2026-01-20T04:00:00.000Z');
  const readonlyFile = join(fileMonth, 'readonly.txt');
  writeFixture(readonlyFile, 'READONLY-SOURCE', '2026-01-05T04:00:00.000Z');
  chmodSync(readonlyFile, 0o444);

  const lockedFile = join(fileMonth, 'locked.pdf');
  writeFixture(lockedFile, 'LOCKED-CONTENT', '2026-01-11T04:00:00.000Z');
  const changingFile = join(fileMonth, 'changing.txt');
  writeFixture(changingFile, 'CHANGING-START', '2026-01-12T04:00:00.000Z');

  const thumb = join(fileMonth, 'poster_thumb.jpg');
  writeFixture(thumb, 'THUMB', '2026-01-13T04:00:00.000Z');
  const tmp = join(fileMonth, 'draft.tmp');
  writeFixture(tmp, 'TMP', '2026-01-13T04:00:00.000Z');
  const db = join(fileMonth, 'chat.db');
  writeFixture(db, 'DB', '2026-01-13T04:00:00.000Z');
  const dbWal = join(fileMonth, 'chat.db-wal');
  writeFixture(dbWal, 'DB-WAL', '2026-01-13T04:00:00.000Z');
  const dbShm = join(fileMonth, 'chat.db-shm');
  writeFixture(dbShm, 'DB-SHM', '2026-01-13T04:00:00.000Z');
  const cacheBlob = join(dir, 'FileStorage', 'Cache', 'deadbeefdeadbeefdeadbeefdeadbeef.jpg');
  writeFixture(cacheBlob, 'CACHE-HASH-BLOB', '2026-01-13T04:00:00.000Z');
  const dbStorageFile = join(dir, 'AppData', 'db_storage', 'message.db');
  writeFixture(dbStorageFile, 'DB-STORAGE', '2026-01-13T04:00:00.000Z');

  return {
    dir,
    contract,
    dupA,
    dupB,
    video,
    readonlyFile,
    lockedFile,
    changingFile,
    excluded: { thumb, tmp, db, dbWal, dbShm, cacheBlob, dbStorageFile },
  };
}

export interface Sim4x {
  dir: string;
  report: string;
  video: string;
  excluded: string[];
}

export function buildSim4x(root: string): Sim4x {
  const dir = join(root, 'sources', '4x');
  const fileMonth = join(dir, 'msg', 'file', '2026-02');
  const videoMonth = join(dir, 'msg', 'video', '2026-02');
  const report = join(fileMonth, '报告.pdf');
  writeFixture(report, 'REPORT-4X-RAW-MARKER', '2026-02-08T04:00:00.000Z');
  const video = join(videoMonth, 'clip.mp4');
  writeFixture(video, 'CLIP-4X-VIDEO', '2026-02-18T04:00:00.000Z');

  const excludedPaths = [
    join(fileMonth, 'preview_thumb.jpg'),
    join(fileMonth, 'draft.tmp'),
    join(fileMonth, 'notes.db'),
    join(fileMonth, 'notes.db-wal'),
    join(fileMonth, 'notes.db-shm'),
    join(fileMonth, 'cache', 'deadbeefdeadbeefdeadbeefdeadbeef.jpg'),
    join(dir, 'db_storage', 'msg.db'),
    join(dir, 'local.db'),
  ];
  excludedPaths.forEach((filePath, index) => {
    writeFixture(filePath, `EXCLUDED-${index}`, '2026-02-09T04:00:00.000Z');
  });
  return { dir, report, video, excluded: excludedPaths };
}
