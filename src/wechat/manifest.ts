/** 原样层月清单与派生层清单的读写。 */

import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ArchivePaths } from '../core/paths.js';
import { formatCsvRow, readCsvFile } from './csv.js';
import { rawManifestPath } from './paths.js';
import type { DerivedManifestRow, RawManifestRow, WechatKind } from './types.js';

/** 原样层月清单必需列 + 辅助列（列顺序自定，必需列见 docs/02 §3）。 */
export const RAW_MANIFEST_HEADER = [
  '原路径',
  'size',
  'mtime',
  'sha1',
  '归档相对路径',
  '类型',
  '文件名',
  '状态',
  '更新时间',
] as const;

export const DERIVED_MANIFEST_HEADER = [
  '派生相对路径',
  '来源类型',
  '原样层sha1',
  '原样层归档相对路径',
  '生成时间',
  '说明',
] as const;

function ensureParent(filePath: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
}

export function serializeRawManifest(rows: RawManifestRow[]): string {
  const lines = [formatCsvRow([...RAW_MANIFEST_HEADER])];
  for (const row of rows) {
    lines.push(
      formatCsvRow([
        row.sourcePath,
        String(row.size),
        String(row.mtimeMs),
        row.sha1,
        row.archiveRelPath,
        row.kind,
        row.fileName,
        row.status,
        row.updatedAt,
      ]),
    );
  }
  return `${lines.join('\n')}\n`;
}

export function writeRawManifest(filePath: string, rows: RawManifestRow[]): void {
  ensureParent(filePath);
  writeFileSync(filePath, serializeRawManifest(rows), 'utf8');
}

export function removeFileIfExists(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

export function parseRawManifest(filePath: string): RawManifestRow[] {
  const table = readCsvFile(filePath);
  if (table.length === 0) return [];
  const header = table[0];
  const index = new Map<string, number>();
  header.forEach((name, i) => index.set(name.trim(), i));
  const col = (row: string[], name: string): string => {
    const i = index.get(name);
    return i === undefined ? '' : (row[i] ?? '');
  };
  const rows: RawManifestRow[] = [];
  for (const line of table.slice(1)) {
    const sourcePath = col(line, '原路径');
    const archiveRelPath = col(line, '归档相对路径');
    if (sourcePath === '' || archiveRelPath === '') continue;
    const size = Number.parseInt(col(line, 'size'), 10);
    const mtimeMs = Number.parseInt(col(line, 'mtime'), 10);
    const kindRaw = col(line, '类型');
    const kind: WechatKind = kindRaw === 'video' ? 'video' : 'file';
    const statusRaw = col(line, '状态');
    rows.push({
      sourcePath,
      size: Number.isFinite(size) ? size : 0,
      mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
      sha1: col(line, 'sha1'),
      archiveRelPath,
      kind,
      fileName: col(line, '文件名'),
      status: statusRaw === 'duplicate' ? 'duplicate' : 'archived',
      updatedAt: col(line, '更新时间'),
    });
  }
  return rows;
}

export interface RawManifestLocation {
  layout: string;
  month: string;
  filePath: string;
}

/** 列出 raw/{3x|4x}/YYYY-MM/manifest.csv（忽略其他目录）。 */
export function listRawManifestLocations(archive: ArchivePaths): RawManifestLocation[] {
  const locations: RawManifestLocation[] = [];
  if (!existsSync(archive.wechatRaw)) return locations;
  for (const layout of ['3x', '4x']) {
    const laneDir = join(archive.wechatRaw, layout);
    if (!existsSync(laneDir)) continue;
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(laneDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const month = entry.name;
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) continue;
      const filePath = rawManifestPath(archive, layout, month);
      if (existsSync(filePath)) locations.push({ layout, month, filePath });
    }
  }
  locations.sort((a, b) => a.filePath.localeCompare(b.filePath));
  return locations;
}

export function serializeDerivedManifest(rows: DerivedManifestRow[]): string {
  const lines = [formatCsvRow([...DERIVED_MANIFEST_HEADER])];
  for (const row of rows) {
    lines.push(
      formatCsvRow([
        row.derivedPath,
        row.sourceType,
        row.rawSha1,
        row.rawArchiveRelPath,
        row.createdAt,
        row.note,
      ]),
    );
  }
  return `${lines.join('\n')}\n`;
}

export function writeDerivedManifest(filePath: string, rows: DerivedManifestRow[]): void {
  ensureParent(filePath);
  writeFileSync(filePath, serializeDerivedManifest(rows), 'utf8');
}

export function parseDerivedManifest(filePath: string): DerivedManifestRow[] {
  if (!existsSync(filePath)) return [];
  const table = readCsvFile(filePath);
  if (table.length === 0) return [];
  const header = table[0];
  const index = new Map<string, number>();
  header.forEach((name, i) => index.set(name.trim(), i));
  const col = (row: string[], name: string): string => {
    const i = index.get(name);
    return i === undefined ? '' : (row[i] ?? '');
  };
  const rows: DerivedManifestRow[] = [];
  for (const line of table.slice(1)) {
    const derivedPath = col(line, '派生相对路径');
    if (derivedPath === '') continue;
    const sourceRaw = col(line, '来源类型');
    const sourceType =
      sourceRaw === 'export' || sourceRaw === 'export-note' ? sourceRaw : 'other';
    rows.push({
      derivedPath,
      sourceType,
      rawSha1: col(line, '原样层sha1'),
      rawArchiveRelPath: col(line, '原样层归档相对路径'),
      createdAt: col(line, '生成时间'),
      note: col(line, '说明'),
    });
  }
  return rows;
}
