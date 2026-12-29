/** QQ 文件排除规则、类型分类与月份推断。 */

import { basename, extname } from 'node:path';
import type { QqKind } from './types.js';

const THUMB_SUFFIX = /_thumb\.jpg$/i;
/** 720 预览图：`<名称>_720.<任意扩展名>`。 */
const PREVIEW_720_SUFFIX = /_720\.[A-Za-z0-9]+$/i;
/** 截断前缀 / 缩略图后缀：`*_0`（无扩展名或图片扩展名视为缩略图后缀）。 */
const ZERO_SUFFIX = /_0$/i;

/** 数据库与 SQLite 附属文件（不解密、不归档 QQ 数据库）。 */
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

const IMAGE_EXTS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.bmp',
  '.webp',
  '.tif',
  '.tiff',
  '.heic',
]);

/** QQ 默认排除目录（大小写不敏感）；可用 config.qq.excludedDirs 追加。 */
const DEFAULT_EXCLUDED_DIR_NAMES = [
  'cache',
  'db_storage',
  '.tmp',
  'nt_db',
  'thumb',
  'thumbtemp',
  'oritemp',
  'log',
  'stemp',
  'emoji',
];

const MONTH_SEGMENT = /^(\d{4})-(0[1-9]|1[0-2])$/;

export interface ExcludeDecision {
  excluded: boolean;
  reason?: string;
}

function buildDirSet(extraDirs: readonly string[] = []): Set<string> {
  const set = new Set<string>(DEFAULT_EXCLUDED_DIR_NAMES);
  for (const dir of extraDirs) {
    const cleaned = dir.trim().toLowerCase();
    if (cleaned !== '') set.add(cleaned);
  }
  return set;
}

/** 目录级排除：默认集合 + qq.excludedDirs 追加项；命中即整目录跳过。 */
export function isExcludedDirectory(segments: string[], extraDirs: readonly string[] = []): boolean {
  const excluded = buildDirSet(extraDirs);
  return segments.some((seg) => excluded.has(seg.toLowerCase()));
}

/** 排除判定：入参是相对某个源目录的路径分段。 */
export function checkExcluded(
  relSegments: string[],
  extraDirs: readonly string[] = [],
): ExcludeDecision {
  const fileName = relSegments[relSegments.length - 1] ?? '';
  const lowerName = fileName.toLowerCase();
  const dirSegments = relSegments.slice(0, -1).map((seg) => seg.toLowerCase());
  const excludedDirs = buildDirSet(extraDirs);

  if (dirSegments.some((seg) => excludedDirs.has(seg))) {
    return { excluded: true, reason: 'excluded_dir' };
  }
  if (THUMB_SUFFIX.test(fileName)) return { excluded: true, reason: 'thumb' };
  if (PREVIEW_720_SUFFIX.test(fileName)) return { excluded: true, reason: 'preview' };
  const ext = extname(fileName);
  const stem = ext === '' ? fileName : fileName.slice(0, -ext.length);
  if (ZERO_SUFFIX.test(stem) && (ext === '' || IMAGE_EXTS.has(ext.toLowerCase()))) {
    return { excluded: true, reason: 'thumb' };
  }
  if (lowerName.endsWith('.tmp')) return { excluded: true, reason: 'tmp' };
  if (lowerName.startsWith('msg3.0.db')) return { excluded: true, reason: 'database' };
  if (DB_SUFFIXES.some((suffix) => lowerName.endsWith(suffix))) {
    return { excluded: true, reason: 'database' };
  }
  return { excluded: false };
}

/** 单文件层面的排除（调用方已排除目录级项时使用）。 */
export function checkExcludedFile(fileName: string, extraDirs: readonly string[] = []): ExcludeDecision {
  return checkExcluded([fileName], extraDirs);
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

/** QQ：图片扩展名 → image，其余白名单文件 → file（不归档视频）。 */
export function classifyKind(relSegmentsOrFileName: string[] | string, fileName?: string): QqKind {
  const name = Array.isArray(relSegmentsOrFileName)
    ? (fileName ?? '')
    : relSegmentsOrFileName;
  return IMAGE_EXTS.has(extname(name).toLowerCase()) ? 'image' : 'file';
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
