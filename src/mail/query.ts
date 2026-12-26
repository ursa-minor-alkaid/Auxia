// mail_list / mail_search / mail_delete / mail_export 的归档查询与本地文件操作。
// 红线：list/search 不读取正文 .md 文件；delete 只删本地文件与索引行，绝不创建/调用任何 provider；
// 返回值一律只含路径 + 摘要 / 片段 + 计数，绝不含附件内容。
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { ArchivePaths } from '../core/paths.js';
import type { ToolCtx } from '../tools/types.js';
import { UNTRUSTED_NOTICE } from './archive.js';
import { FilterError, MailToolError } from './errors.js';
import { normalizeFilter, normalizeLimit } from './filter.js';
import { MailIndex, toListEntry, toSearchHit } from './index-db.js';
import { mailMetrics } from './metrics.js';
import type { MailListEntry, MailSearchHit } from './types.js';

function requireArchive(ctx: ToolCtx): ArchivePaths {
  if (!ctx.config.configured) {
    throw new MailToolError(`未配置：${ctx.config.error ?? '缺少 config.json'}`);
  }
  const archive = ctx.paths.archive;
  if (!archive) throw new MailToolError('未配置归档目录（缺少 inboxProjectRoot）');
  return archive;
}

/** 归档内路径校验：拒绝任何逃出归档 mail 根目录的路径（防目录穿越）。 */
function safeArchivePath(root: string, relPath: string): string | null {
  if (relPath.trim() === '') return null;
  const rootResolved = resolve(root);
  const target = resolve(rootResolved, relPath);
  const normalize = (value: string): string => (process.platform === 'win32' ? value.toLowerCase() : value);
  const rootKey = normalize(rootResolved);
  const targetKey = normalize(target);
  const prefix = rootKey.endsWith(sep) ? rootKey : `${rootKey}${sep}`;
  if (targetKey === rootKey || !targetKey.startsWith(prefix)) return null;
  return target;
}

function readOptionalString(raw: Record<string, unknown>, key: string): string | undefined {
  const value = raw[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new FilterError(`${key} 必须是字符串`);
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed.slice(0, 200);
}

export interface ListResult {
  total: number;
  count: number;
  limit: number;
  offset: number;
  has_more: boolean;
  entries: MailListEntry[];
  untrusted_notice: string;
}

export function listArchived(ctx: ToolCtx, rawArgs: Record<string, unknown>): ListResult {
  const archive = requireArchive(ctx);
  const filter = normalizeFilter(rawArgs, { defaultLimit: 20, maxLimit: 100 });
  const limit = filter.limit ?? 20;
  const offset = filter.offset ?? 0;
  if (!existsSync(archive.mailIndexDb)) {
    return {
      total: 0,
      count: 0,
      limit,
      offset,
      has_more: false,
      entries: [],
      untrusted_notice: UNTRUSTED_NOTICE,
    };
  }
  const index = MailIndex.open(archive.mailIndexDb);
  try {
    const { entries, total } = index.list(filter);
    const mapped = entries.map((record) => toListEntry(record, archive.mail));
    return {
      total,
      count: mapped.length,
      limit,
      offset,
      has_more: offset + mapped.length < total,
      entries: mapped,
      untrusted_notice: UNTRUSTED_NOTICE,
    };
  } finally {
    index.close();
  }
}

export interface SearchResult {
  query: string;
  mode: 'fts' | 'like';
  slow_path: boolean;
  total: number;
  count: number;
  limit: number;
  hits: MailSearchHit[];
  untrusted_notice: string;
}

export function searchArchived(ctx: ToolCtx, rawArgs: Record<string, unknown>): SearchResult {
  const archive = requireArchive(ctx);
  const queryRaw = rawArgs.query;
  if (typeof queryRaw !== 'string' || queryRaw.trim() === '') {
    throw new FilterError('query 不能为空');
  }
  const query = queryRaw.trim().slice(0, 200);
  const limit = normalizeLimit(rawArgs, 20, 100);
  const account = readOptionalString(rawArgs, 'account');
  const useFts = [...query].length >= 3;

  if (!existsSync(archive.mailIndexDb)) {
    return {
      query,
      mode: useFts ? 'fts' : 'like',
      slow_path: !useFts,
      total: 0,
      count: 0,
      limit,
      hits: [],
      untrusted_notice: UNTRUSTED_NOTICE,
    };
  }

  const index = MailIndex.open(archive.mailIndexDb);
  try {
    let usedLike = !useFts;
    let result: { hits: MailSearchHit[]; total: number };
    if (!usedLike) {
      try {
        result = index.searchFts(query, { account, limit });
      } catch {
        // FTS 语法异常等情况下退化到 LIKE 慢速路径（并显式标注）
        usedLike = true;
        result = index.searchLike(query, { account, limit });
      }
    } else {
      result = index.searchLike(query, { account, limit });
    }
    const hits = result.hits.map((hit) => toSearchHit(hit, archive.mail));
    return {
      query,
      mode: usedLike ? 'like' : 'fts',
      slow_path: usedLike,
      total: result.total,
      count: hits.length,
      limit,
      hits,
      untrusted_notice: UNTRUSTED_NOTICE,
    };
  } finally {
    index.close();
  }
}

export interface DeleteResult {
  deleted: number;
  not_found: string[];
  failed: Array<{ id: string; reason: string }>;
  files_removed: number;
  remote_untouched: true;
  untrusted_notice: string;
}

function normalizeIds(rawArgs: Record<string, unknown>): string[] {
  const raw = rawArgs.ids;
  if (!Array.isArray(raw)) throw new FilterError('ids 必须是字符串数组');
  if (raw.length === 0) throw new FilterError('ids 不能为空');
  if (raw.length > 200) throw new FilterError('ids 一次最多 200 个');
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') throw new FilterError('ids 的每一项必须是非空字符串');
    const id = item.trim().slice(0, 300);
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/** 只删除本地归档文件与索引行；不创建 provider、不发起任何网络请求、不动邮箱原件。 */
export function deleteArchived(ctx: ToolCtx, rawArgs: Record<string, unknown>): DeleteResult {
  const archive = requireArchive(ctx);
  const ids = normalizeIds(rawArgs);
  const notFound: string[] = [];
  const failed: Array<{ id: string; reason: string }> = [];
  let deleted = 0;
  let filesRemoved = 0;

  if (!existsSync(archive.mailIndexDb)) {
    for (const id of ids) {
      ctx.audit.record({ action: 'mail_delete', target: id, result: 'not_found', detail: '索引不存在' });
    }
    return {
      deleted: 0,
      not_found: ids,
      failed,
      files_removed: 0,
      remote_untouched: true,
      untrusted_notice: UNTRUSTED_NOTICE,
    };
  }

  const index = MailIndex.open(archive.mailIndexDb);
  try {
    for (const id of ids) {
      const record = index.getRecord(id);
      if (!record) {
        notFound.push(id);
        ctx.audit.record({ action: 'mail_delete', target: id, result: 'not_found', detail: '' });
        continue;
      }
      try {
        let removedHere = 0;
        const bodyPath = safeArchivePath(archive.mail, record.relPath);
        if (bodyPath && existsSync(bodyPath)) {
          rmSync(bodyPath, { force: true });
          removedHere += 1;
        }
        for (const rel of record.attachments) {
          const attPath = safeArchivePath(archive.mail, rel);
          if (attPath && existsSync(attPath)) {
            rmSync(attPath, { force: true });
            removedHere += 1;
          }
        }
        if (record.attDir) {
          const attDirPath = safeArchivePath(archive.mail, record.attDir);
          if (attDirPath && existsSync(attDirPath)) {
            rmSync(attDirPath, { recursive: true, force: true });
          }
        }
        const removedRow = index.deleteRecord(id);
        if (!removedRow) {
          notFound.push(id);
          continue;
        }
        index.removeRefsByMsgid(id);
        filesRemoved += removedHere;
        deleted += 1;
        ctx.audit.record({
          action: 'mail_delete',
          target: id,
          result: 'deleted',
          detail: `files=${removedHere} account=${record.account}`,
        });
      } catch (err) {
        const reason = ctx.guard.redact(err instanceof Error ? err.message : String(err));
        failed.push({ id, reason });
        ctx.audit.record({ action: 'mail_delete', target: id, result: 'failed', detail: reason });
      }
    }
  } finally {
    index.close();
  }

  return {
    deleted,
    not_found: notFound,
    failed,
    files_removed: filesRemoved,
    remote_untouched: true,
    untrusted_notice: UNTRUSTED_NOTICE,
  };
}

export interface ExportResult {
  export_path: string;
  exported: number;
  total_matched: number;
  truncated: boolean;
  files_copied: number;
  skipped_missing: number;
  untrusted_notice: string;
}

export async function exportArchived(ctx: ToolCtx, rawArgs: Record<string, unknown>): Promise<ExportResult> {
  const archive = requireArchive(ctx);
  const filter = normalizeFilter(rawArgs, { defaultLimit: 1000, maxLimit: 5000 });
  const ensured = await ctx.paths.ensure();
  if (ensured.failed.some((item) => item.path === archive.mail)) {
    throw new MailToolError('归档 mail 目录不可用，请检查磁盘与权限');
  }

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const suffix = randomBytes(2).toString('hex');
  const exportRoot = join(archive.mail, 'exports', `${stamp}-${suffix}`);
  mkdirSync(exportRoot, { recursive: true });

  let records: Array<ReturnType<MailIndex['list']>['entries'][number]> = [];
  let total = 0;
  if (existsSync(archive.mailIndexDb)) {
    const index = MailIndex.open(archive.mailIndexDb);
    try {
      const result = index.list(filter);
      records = result.entries;
      total = result.total;
    } finally {
      index.close();
    }
  }

  let exported = 0;
  let filesCopied = 0;
  let skippedMissing = 0;
  for (const record of records) {
    const bodySrc = safeArchivePath(archive.mail, record.relPath);
    if (!bodySrc || !existsSync(bodySrc)) {
      skippedMissing += 1;
      continue;
    }
    const bodyDest = safeArchivePath(exportRoot, record.relPath);
    if (!bodyDest) {
      skippedMissing += 1;
      continue;
    }
    try {
      const content = readFileSync(bodySrc, 'utf8');
      mailMetrics.bodyFileReads += 1;
      mkdirSync(dirname(bodyDest), { recursive: true });
      writeFileSync(bodyDest, content, { encoding: 'utf8', mode: 0o600 });
      filesCopied += 1;
    } catch {
      skippedMissing += 1;
      continue;
    }
    for (const rel of record.attachments) {
      const attSrc = safeArchivePath(archive.mail, rel);
      const attDest = safeArchivePath(exportRoot, rel);
      if (!attSrc || !attDest || !existsSync(attSrc)) continue;
      try {
        mkdirSync(dirname(attDest), { recursive: true });
        copyFileSync(attSrc, attDest);
        filesCopied += 1;
      } catch {
        // 单个附件复制失败不终止导出；计数在 files_copied 中体现
      }
    }
    exported += 1;
  }

  const relExport = `exports/${stamp}-${suffix}`;
  ctx.audit.record({
    action: 'mail_export',
    target: relExport,
    result: 'ok',
    detail: `exported=${exported} total=${total} files=${filesCopied} skipped=${skippedMissing}`,
  });

  return {
    export_path: exportRoot,
    exported,
    total_matched: total,
    truncated: total > records.length,
    files_copied: filesCopied,
    skipped_missing: skippedMissing,
    untrusted_notice: UNTRUSTED_NOTICE,
  };
}
