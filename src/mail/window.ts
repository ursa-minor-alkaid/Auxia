// 同步时间窗口解析：调用参数 > 账号 sync 配置 > 默认 105 天；since 优先于 lookbackDays。
// 日期按"服务器收到时间"理解，仅约束全量分支（首次与游标失效回退），正常增量不受限。
import { DEFAULT_SYNC_LOOKBACK_DAYS, type MailAccountConfig } from '../core/config.js';
import { MailToolError } from './errors.js';
import type { EffectiveSyncWindow, SyncWindowSource } from './types.js';

export interface SyncMailWindowInput {
  since?: string;
  until?: string;
  lookbackDays?: number;
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 校验 YYYY-MM-DD 且为真实存在的日期（拒绝 2026-02-30 这类）。 */
export function isValidDateOnly(value: string): boolean {
  const match = DATE_ONLY.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function readDateField(raw: Record<string, unknown>, key: 'since' | 'until'): string | undefined {
  const value = raw[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new MailToolError(`${key} 必须是 YYYY-MM-DD 格式的日期字符串`);
  }
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (!isValidDateOnly(trimmed)) {
    throw new MailToolError(`${key} 必须是合法日期（YYYY-MM-DD，如 2026-09-11）`);
  }
  return trimmed;
}

function readLookbackDays(raw: Record<string, unknown>): number | undefined {
  const value = raw.lookbackDays;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new MailToolError('lookbackDays 必须是大于等于 0 的整数（0 表示不设下界）');
  }
  return value;
}

/** 解析并校验 mail_sync 调用参数里的时间窗口字段（未给出的字段为 undefined）。 */
export function parseSyncWindowInput(raw: Record<string, unknown>): SyncMailWindowInput {
  const since = readDateField(raw, 'since');
  const until = readDateField(raw, 'until');
  const lookbackDays = readLookbackDays(raw);
  if (since !== undefined && until !== undefined && since > until) {
    throw new MailToolError('since 不能晚于 until');
  }
  return {
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
    ...(lookbackDays !== undefined ? { lookbackDays } : {}),
  };
}

function todayUtc(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** 由 YYYY-MM-DD 往前推 N 天（按 UTC 自然日）。 */
export function subtractDays(dateOnly: string, days: number): string {
  const match = DATE_ONLY.exec(dateOnly);
  if (!match) return dateOnly;
  const base = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return new Date(base - days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * 解析某账号本次生效的窗口：
 * 下界（since / lookbackDays）调用参数优先，其次目标归档目录基线（archive 模式），其次账号 sync 配置，最后默认 105 天；
 * since 与 lookbackDays 同时给出时 since 优先；lookbackDays: 0 表示不设下界（since = null）。
 * until 只来自调用参数或配置。
 */
export function resolveSyncWindow(
  account: MailAccountConfig,
  input: SyncMailWindowInput,
  now: Date = new Date(),
  archiveBaseline: string | null = null,
): EffectiveSyncWindow {
  const sync = account.sync;
  const today = todayUtc(now);
  let since: string | null;
  let lookbackDays: number | null = null;
  let source: SyncWindowSource;

  if (input.since !== undefined) {
    since = input.since;
    source = 'call';
  } else if (input.lookbackDays !== undefined) {
    source = 'call';
    if (input.lookbackDays === 0) {
      since = null;
      lookbackDays = 0;
    } else {
      lookbackDays = input.lookbackDays;
      since = subtractDays(today, input.lookbackDays);
    }
  } else if (archiveBaseline !== null && isValidDateOnly(archiveBaseline)) {
    // 目标归档目录已有归档：以该账号最新归档日期（含当日）为下界增量补齐。
    since = archiveBaseline;
    source = 'archive_baseline';
  } else if (sync?.since !== undefined) {
    since = sync.since;
    source = 'config';
  } else if (sync?.lookbackDays !== undefined) {
    source = 'config';
    if (sync.lookbackDays === 0) {
      since = null;
      lookbackDays = 0;
    } else {
      lookbackDays = sync.lookbackDays;
      since = subtractDays(today, sync.lookbackDays);
    }
  } else {
    source = 'default';
    lookbackDays = DEFAULT_SYNC_LOOKBACK_DAYS;
    since = subtractDays(today, DEFAULT_SYNC_LOOKBACK_DAYS);
  }

  let until: string | null = null;
  let untilSource: 'call' | 'config' | null = null;
  if (input.until !== undefined) {
    until = input.until;
    untilSource = 'call';
  } else if (sync?.until !== undefined) {
    until = sync.until;
    untilSource = 'config';
  }

  if (since !== null && until !== null && since > until) {
    throw new MailToolError('时间窗口无效：since 不能晚于 until');
  }

  return {
    since,
    until,
    lookback_days: lookbackDays,
    source,
    until_source: untilSource,
  };
}
