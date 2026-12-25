// 筛选条件归一化：统一 mail_list / mail_export 的参数校验与日期语义。
// 日期：`YYYY-MM-DD` 时 since 取当日 00:00:00.000Z、until 取当日 23:59:59.999Z；完整 ISO 原样按时间比较。
// 约定：归档时间统一以 UTC ISO 存储与比较。
import { FilterError } from './errors.js';
import type { MailFilter } from './types.js';

export interface NormalizeFilterOptions {
  defaultLimit?: number;
  maxLimit?: number;
}

function readString(raw: Record<string, unknown>, key: string): string | undefined {
  const value = raw[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new FilterError(`${key} 必须是字符串`);
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function parseDateBound(value: string, bound: 'since' | 'until'): string {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnly) {
    const suffix = bound === 'since' ? 'T00:00:00.000Z' : 'T23:59:59.999Z';
    const iso = `${value}${suffix}`;
    const parsed = new Date(iso);
    if (!Number.isNaN(parsed.getTime()) && parsed.toISOString() === iso) return iso;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new FilterError(`${bound} 不是合法的日期（请用 ISO 日期）`);
  return parsed.toISOString();
}

function readInt(raw: Record<string, unknown>, key: string): number | undefined {
  const value = raw[key];
  if (value === undefined || value === null) return undefined;
  const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  if (!Number.isFinite(num) || !Number.isInteger(num)) throw new FilterError(`${key} 必须是整数`);
  return num;
}

export function normalizeFilter(raw: Record<string, unknown>, options: NormalizeFilterOptions = {}): MailFilter {
  const maxLimit = options.maxLimit ?? 100;
  const defaultLimit = Math.min(options.defaultLimit ?? 20, maxLimit);
  const filter: MailFilter = {};

  const sinceRaw = readString(raw, 'since');
  if (sinceRaw !== undefined) filter.since = parseDateBound(sinceRaw, 'since');
  const untilRaw = readString(raw, 'until');
  if (untilRaw !== undefined) filter.until = parseDateBound(untilRaw, 'until');
  if (filter.since && filter.until && filter.since > filter.until) {
    throw new FilterError('since 不能晚于 until');
  }

  const from = readString(raw, 'from');
  if (from !== undefined) filter.from = from.slice(0, 200);
  const subject = readString(raw, 'subject');
  if (subject !== undefined) filter.subject = subject.slice(0, 200);
  const keyword = readString(raw, 'keyword');
  if (keyword !== undefined) filter.keyword = keyword.slice(0, 200);
  const account = readString(raw, 'account');
  if (account !== undefined) filter.account = account.slice(0, 100);

  const limitRaw = readInt(raw, 'limit');
  if (limitRaw !== undefined && limitRaw < 1) throw new FilterError('limit 必须 >= 1');
  filter.limit = limitRaw === undefined ? defaultLimit : Math.min(limitRaw, maxLimit);

  const offsetRaw = readInt(raw, 'offset');
  if (offsetRaw !== undefined && offsetRaw < 0) throw new FilterError('offset 必须 >= 0');
  filter.offset = offsetRaw ?? 0;

  return filter;
}

export function normalizeLimit(raw: Record<string, unknown>, defaultLimit = 20, maxLimit = 100): number {
  const limitRaw = readInt(raw, 'limit');
  if (limitRaw !== undefined && limitRaw < 1) throw new FilterError('limit 必须 >= 1');
  return limitRaw === undefined ? Math.min(defaultLimit, maxLimit) : Math.min(limitRaw, maxLimit);
}
