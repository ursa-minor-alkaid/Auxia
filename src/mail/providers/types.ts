import type { MailAccountConfig } from '../../core/config.js';
import type { ToolCtx } from '../../tools/types.js';
import type { IngestFn, ProviderSyncResult } from '../types.js';

export interface ProviderSyncInput {
  account: MailAccountConfig;
  cursor: Record<string, unknown> | null;
  ctx: ToolCtx;
  ingest: IngestFn;
}

export interface MailProvider {
  readonly provider: 'gmail' | 'outlook' | 'imap';
  sync(input: ProviderSyncInput): Promise<ProviderSyncResult>;
}

export interface SyncTally {
  checked: number;
  added: number;
  skipped: number;
  failed: number;
}

export function newTally(): SyncTally {
  return { checked: 0, added: 0, skipped: 0, failed: 0 };
}

/** 逐条拉取并与归档器计数；令牌续期失败立即向上抛出（不得静默跳过）。 */
export async function ingestOne(
  ingest: IngestFn,
  providerId: string,
  raw: Buffer | NodeJS.ReadableStream,
  tally: SyncTally,
): Promise<void> {
  tally.checked += 1;
  const result = await ingest({ providerId, raw });
  if (result.status === 'added') tally.added += 1;
  else if (result.status === 'skipped') tally.skipped += 1;
  else tally.failed += 1;
}

/** 服务器收到时间归一化为 ISO 8601；无效值返回 undefined（调用方按“没有”处理）。 */
export function normalizeInternalDate(value: unknown): string | undefined {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return undefined;
    if (/^\d+$/.test(trimmed)) {
      const date = new Date(Number(trimmed));
      return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
    }
    const date = new Date(trimmed);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  return undefined;
}

export function dedupeStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}
