/** 微信文件排除规则、类型分类与月份推断。 */

import { basename, extname } from 'node:path';
import type { WechatKind } from './types.js';

const THUMB_SUFFIX = /_thumb\.jpg$/i;

/** 数据库与 SQLite 附属文件（不解密、不归档微信数据库）。 */
const DB_SUFFIXES = [
  '.db',
  '.db-wal',
  '.db-shm',
  '.db-journal',
  '.sqlite',
  '.sqlite3',
  '.sqlite-wal',
  '.sqlite-shm',
  '.sqlite-journal',
];

const VIDEO_EXTS = new Set([
  '.mp4',
  '.mov',
  '.avi',
  '.mkv',
  '.wmv',
  '.flv',
  '.m4v',
  '.webm',
  '.3gp',
  '.ts',
  '.mpg',
  '.mpeg',
]);

const EXCLUDED_DIR_NAMES = new Set(['cache', 'db_storage', '.tmp']);

const MONTH_SEGMENT = /^(\d{4})-(0[1-9]|1[0-2])$/;

export interface ExcludeDecision {
  excluded: boolean;
  reason?: string;
}

/** 目录级排除（cache / db_storage / .tmp）：命中即整目录跳过，不递归进入。 */
export function isExcludedDirectory(segments: string[]): boolean {
  return segments.some((seg) => EXCLUDED_DIR_NAMES.has(seg.toLowerCase()));
}

/**
 * 排除判定：入参是相对某个源目录的路径分段。
 * 排除项：*_thumb.jpg、cache 下的哈希 blob（整个 cache 目录）、.tmp、db_storage、数据库文件。
 */
export function checkExcluded(relSegments: string[]): ExcludeDecision {
  const fileName = relSegments[relSegments.length - 1] ?? '';
  const lowerName = fileName.toLowerCase();
  const dirSegments = relSegments.slice(0, -1).map((seg) => seg.toLowerCase());

  if (dirSegments.some((seg) => EXCLUDED_DIR_NAMES.has(seg))) {
    return { excluded: true, reason: 'excluded_dir' };
  }
  if (THUMB_SUFFIX.test(fileName)) return { excluded: true, reason: 'thumb' };
  if (lowerName.endsWith('.tmp')) return { excluded: true, reason: 'tmp' };
  if (DB_SUFFIXES.some((suffix) => lowerName.endsWith(suffix))) {
    return { excluded: true, reason: 'database' };
  }
  return { excluded: false };
}

/** 单文件层面的排除（调用方已排除目录级项时使用）。 */
export function checkExcludedFile(fileName: string): ExcludeDecision {
  return checkExcluded([fileName]);
}

/** 归一化允许的扩展名白名单：统一小写、确保以点开头。 */
export function normalizeAllowedExtensions(extensions: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (const raw of extensions) {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === '') continue;
    set.add(trimmed.startsWith('.') ? trimmed : `.${trimmed}`);
  }
  return set;
}

/** 扩展名白名单判定（大小写不敏感）；无扩展名视为不符。 */
export function isAllowedExtension(fileName: string, allowed: Set<string>): boolean {
  const ext = extname(fileName).toLowerCase();
  return ext !== '' && allowed.has(ext);
}

export function classifyKind(relSegments: string[], fileName: string): WechatKind {
  if (relSegments.slice(0, -1).some((seg) => seg.toLowerCase() === 'video')) return 'video';
  if (VIDEO_EXTS.has(extname(fileName).toLowerCase())) return 'video';
  return 'file';
}

/** 从相对路径中取 YYYY-MM 月份目录（取最后一个匹配段）；找不到返回 null。 */
export function monthFromSegments(relSegments: string[]): string | null {
  let found: string | null = null;
  for (const seg of relSegments.slice(0, -1)) {
    const match = MONTH_SEGMENT.exec(seg);
    if (match) found = `${match[1]}-${match[2]}`;
  }
  return found;
}

export function monthFromDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

export function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function baseNameOf(filePath: string): string {
  return basename(filePath);
}
