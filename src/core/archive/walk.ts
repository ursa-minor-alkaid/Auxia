/**
 * 共享归档目录扫描骨架：递归列目录、跳过符号链接、目录 / 文件排除与扩展名白名单回调、
 * mtime 下界过滤、只读错误记录；排除规则与分类由平台回调提供。
 */

import { lstat, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { errorCode } from './copy.js';

export interface WalkCandidate {
  sourcePath: string;
  relSegments: string[];
  fileName: string;
  size: number;
  mtimeMs: number;
}

export interface WalkPolicy {
  allowedExtensions: Set<string>;
  /** 修改时间下界（epoch 毫秒）；null 表示不限。 */
  minMtimeMs: number | null;
}

export interface WalkStats {
  excluded: number;
  excludedByExtension: number;
  excludedByAge: number;
  failed: { count: number; samples: Array<{ path: string; error: string }> };
}

export interface WalkCallbacks {
  /** 目录级排除（命中即整目录跳过，不递归进入）。 */
  isExcludedDirectory(relSegments: string[]): boolean;
  /** 单文件排除（入参为相对源目录的路径分段）。 */
  isExcludedFile(relSegments: string[]): boolean;
  isAllowedExtension(fileName: string, allowed: Set<string>): boolean;
}

export async function walkDirectory(
  dir: string,
  relSegments: string[],
  emit: (candidate: WalkCandidate) => void,
  stats: WalkStats,
  policy: WalkPolicy,
  callbacks: WalkCallbacks,
): Promise<void> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    stats.failed.count += 1;
    if (stats.failed.samples.length < 10) {
      stats.failed.samples.push({ path: dir, error: `${errorCode(err)}: 无法读取源目录（保持只读跳过）` });
    }
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const nextRel = [...relSegments, entry.name];
    const nextAbs = join(dir, entry.name);
    // 符号链接（含 Windows 重解析点）一律跳过：不跟随，避免越出源目录或形成环。
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (callbacks.isExcludedDirectory(nextRel)) {
        stats.excluded += 1;
        continue;
      }
      await walkDirectory(nextAbs, nextRel, emit, stats, policy, callbacks);
      continue;
    }
    if (!entry.isFile()) continue;
    if (callbacks.isExcludedFile(nextRel)) {
      stats.excluded += 1;
      continue;
    }
    // 扩展名白名单在 lstat 之前判定，不符的文件不触碰属性、不参与后续复制。
    if (!callbacks.isAllowedExtension(entry.name, policy.allowedExtensions)) {
      stats.excludedByExtension += 1;
      continue;
    }
    let info: import('node:fs').Stats;
    try {
      info = await lstat(nextAbs);
    } catch (err) {
      stats.failed.count += 1;
      if (stats.failed.samples.length < 10) {
        stats.failed.samples.push({ path: nextAbs, error: `${errorCode(err)}: 无法读取文件属性` });
      }
      continue;
    }
    if (!info.isFile()) continue;
    // 修改时间下界（首次窗口 / 增量基线）按修改时间判定，早于下界的文件在复制前跳过。
    if (policy.minMtimeMs !== null && Math.floor(info.mtimeMs) < policy.minMtimeMs) {
      stats.excludedByAge += 1;
      continue;
    }
    emit({
      sourcePath: resolve(nextAbs),
      relSegments: nextRel,
      fileName: entry.name,
      size: info.size,
      mtimeMs: Math.floor(info.mtimeMs),
    });
  }
}
