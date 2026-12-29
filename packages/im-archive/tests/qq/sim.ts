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

export function makeQqEnv(
  sourceDirs: string[],
  qqExtra: Record<string, unknown> = {},
): TestEnv {
  const env = makeTestEnv();
  writeJson(env.configPath, {
    inboxProjectRoot: env.inbox,
    wechat: { sourceDirs: [], layout: '3x' },
    qq: { sourceDirs, ...qqExtra },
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

export interface SimQq {
  dir: string;
  contract: string;
  photo: string;
  dupA: string;
  dupB: string;
  readonlyFile: string;
  lockedFile: string;
  changingFile: string;
  oldMonth: string;
  noMonth: string;
  rejectedByExtension: string;
  excludedFiles: string[];
  excludedDirs: string[];
}

/** 仿真 QQ 源目录：分类（file/image）、月份段优先、去重、排除文件与目录、白名单外扩展名。 */
export function buildSimQq(root: string): SimQq {
  const dir = join(root, 'sources', 'qq');
  const fileMonth = join(dir, 'FileRecv', '2026-01');

  const contract = join(fileMonth, '合同.pdf');
  writeFixture(contract, 'QQ-PDF-CONTRACT', '2026-01-10T04:00:00.000Z');
  const photo = join(fileMonth, '照片.jpg');
  writeFixture(photo, 'QQ-JPG-PHOTO', '2026-01-11T04:00:00.000Z');
  const dupA = join(fileMonth, 'dup-a.txt');
  writeFixture(dupA, 'QQ-DUPLICATE-CONTENT', '2026-01-15T04:00:00.000Z');
  const dupB = join(fileMonth, 'sub', 'dup-b.txt');
  writeFixture(dupB, 'QQ-DUPLICATE-CONTENT', '2026-01-15T05:00:00.000Z');
  const readonlyFile = join(fileMonth, 'readonly.txt');
  writeFixture(readonlyFile, 'QQ-READONLY', '2026-01-05T04:00:00.000Z');
  chmodSync(readonlyFile, 0o444);

  const lockedFile = join(fileMonth, 'locked.pdf');
  writeFixture(lockedFile, 'QQ-LOCKED', '2026-01-11T04:00:00.000Z');
  const changingFile = join(fileMonth, 'changing.txt');
  writeFixture(changingFile, 'CHANGING-START', '2026-01-12T04:00:00.000Z');

  // 路径段存在 YYYY-MM 时优先于 mtime。
  const oldMonth = join(dir, 'FileRecv', '2025-12', 'oldMonth.txt');
  writeFixture(oldMonth, 'QQ-OLD-MONTH', '2026-01-20T04:00:00.000Z');
  // 路径无月份段时按文件 mtime 的本地日期归类。
  const noMonth = join(dir, 'misc', 'no-month.txt');
  writeFixture(noMonth, 'QQ-NO-MONTH', '2026-02-03T12:00:00.000Z');

  // 白名单外扩展名：计入 excludedByExtension。
  const rejectedByExtension = join(fileMonth, 'archive.zip');
  writeFixture(rejectedByExtension, 'QQ-ZIP', '2026-01-13T04:00:00.000Z');

  const excludedFiles = [
    join(fileMonth, 'poster_thumb.jpg'),
    join(fileMonth, 'preview_720.jpg'),
    join(fileMonth, 'raw_0'),
    join(fileMonth, 'thumb_0.jpg'),
    join(fileMonth, 'draft.tmp'),
    join(fileMonth, 'chat.db'),
    join(fileMonth, 'chat.db-wal'),
    join(fileMonth, 'chat.db-shm'),
    join(fileMonth, 'Msg3.0.db'),
    join(fileMonth, 'Msg3.0.db-wal'),
    join(fileMonth, 'local.sqlite'),
  ];
  excludedFiles.forEach((filePath, index) => {
    writeFixture(filePath, `QQ-EXCLUDED-FILE-${index}`, '2026-01-13T04:00:00.000Z');
  });

  const excludedDirs = [
    join(dir, 'cache', 'cache.jpg'),
    join(dir, 'db_storage', 'msg.jpg'),
    join(dir, '.tmp', 'tmp.jpg'),
    join(dir, 'nt_db', 'nt.jpg'),
    join(dir, 'Thumb', 'thumb.jpg'),
    join(dir, 'ThumbTemp', 'thumbtemp.jpg'),
    join(dir, 'OriTemp', 'oritemp.jpg'),
    join(dir, 'log', 'log.jpg'),
    join(dir, 'STemp', 'stemp.jpg'),
    join(dir, 'Emoji', 'emoji.jpg'),
  ];
  excludedDirs.forEach((filePath, index) => {
    writeFixture(filePath, `QQ-EXCLUDED-DIR-${index}`, '2026-01-13T04:00:00.000Z');
  });

  return {
    dir,
    contract,
    photo,
    dupA,
    dupB,
    readonlyFile,
    lockedFile,
    changingFile,
    oldMonth,
    noMonth,
    rejectedByExtension,
    excludedFiles,
    excludedDirs,
  };
}
