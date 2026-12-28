import type { MailAccountConfig } from '../../core/config.js';
import type { ToolCtx } from '../../tools/types.js';
import type { IngestFn, ProviderSyncResult, SyncWindow } from '../types.js';

/** 本次账号批次的预算：数量上限（每账号）与整次调用总时长。 */
export interface SyncBudget {
  /** 本次账号批次剩余可处理邮件数 */
  remainingMessages(): number;
  /** 整次调用剩余毫秒数 */
  remainingMs(): number;
  /** 数量或时间预算已用尽 */
  exhausted(): boolean;
  /** 本批次已处理邮件数 */
  usedMessages(): number;
  /** 消耗一封处理名额；数量或时间预算已用尽返回 false */
  tryConsume(): boolean;
  /**
   * 已取回本地的邮件归档计数：只受数量上限约束，不受时间预算影响。
   * 时间预算用于限制「是否还能发起新的取信请求」，已经下载完成的邮件不能因超预算被丢弃重下。
   */
  consumeFetched(): boolean;
}

export interface SyncCheckpointSave {
  mode: 'full' | 'incremental';
  /** provider 自定义续传状态（可 JSON 序列化的普通对象） */
  state: Record<string, unknown>;
  /** 累计已处理数（含此前未完成批次） */
  processed: number;
}

/** 续传进度存取：保存到索引库 sync_progress；游标在整轮完成后才写。 */
export interface SyncCheckpoint {
  /** 上次未完成同步的续传状态；不满足续传条件时为 null */
  load(): Record<string, unknown> | null;
  /** 此前批次累计已处理数 */
  readonly processedBefore: number;
  /** 保存续传状态与累计处理数 */
  save(payload: SyncCheckpointSave): void;
}

export interface ProviderSyncInput {
  account: MailAccountConfig;
  cursor: Record<string, unknown> | null;
  ctx: ToolCtx;
  ingest: IngestFn;
  /** 远端消息 ID 是否已归档（用于下载前判重） */
  isArchived?: (remoteId: string) => boolean;
  /** 全量分支时间窗口（首次 / 游标失效回退）；增量分支不受限 */
  window?: SyncWindow;
  /** 本次账号批次预算（数量 + 整次调用剩余时间） */
  budget?: SyncBudget;
  /** 请求取消信号 */
  signal?: AbortSignal;
  /** 续传进度存取 */
  checkpoint?: SyncCheckpoint;
}

export interface MailProvider {
  readonly provider: 'gmail' | 'outlook' | 'imap' | 'm365';
  sync(input: ProviderSyncInput): Promise<ProviderSyncResult>;
}

export interface SyncTally {
  checked: number;
  added: number;
  skipped: number;
  failed: number;
  preSkipped: number;
  skippedAttachments: number;
}

export function newTally(): SyncTally {
  return { checked: 0, added: 0, skipped: 0, failed: 0, preSkipped: 0, skippedAttachments: 0 };
}

/** 逐条拉取并与归档器计数；令牌续期失败立即向上抛出（不得静默跳过）。 */
export async function ingestOne(
  ingest: IngestFn,
  providerId: string,
  raw: Buffer | NodeJS.ReadableStream,
  tally: SyncTally,
  options: { remoteId?: string; internalDate?: string } = {},
): Promise<void> {
  tally.checked += 1;
  const result = await ingest({
    providerId,
    raw,
    ...(options.internalDate !== undefined ? { internalDate: options.internalDate } : {}),
    ...(options.remoteId !== undefined ? { remoteId: options.remoteId } : {}),
  });
  if (result.status === 'added') tally.added += 1;
  else if (result.status === 'skipped') tally.skipped += 1;
  else tally.failed += 1;
  if (result.skippedAttachments !== undefined && result.skippedAttachments > 0) {
    tally.skippedAttachments += result.skippedAttachments;
  }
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
