/**
 * 首次归档基线状态（派生层可写）：`<归档根>/<platform>/derived/archive-state.json`。
 *
 * 语义：
 * - 显式传入 lookbackDays：explicit 窗口，不读也不写状态文件；
 * - 无显式参数且状态文件存在：incremental 窗口，只补首次归档日之后新增或变化的文件；
 * - 无显式参数且状态文件不存在：first-full 窗口，按 lookbackDays 回溯；调用方在归档真正执行后写状态；
 * - 状态文件损坏 / 字段非法：抛出中文错误，不猜测、不静默重建。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type ArchivePlatform = 'wechat' | 'qq';
export type ArchiveWindowMode = 'first-full' | 'incremental' | 'explicit';

export interface ArchiveWindow {
  mode: ArchiveWindowMode;
  minMtimeMs: number | null;
  firstArchiveAtMs: number | null;
  lookbackDaysUsed: number | null;
}

export interface ArchiveState {
  version: 1;
  platform: ArchivePlatform;
  firstArchiveAt: string;
  firstArchiveAtMs: number;
  firstWindowMinMtimeMs: number;
  lookbackDaysUsed: number;
  createdAt: string;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const ARCHIVE_STATE_FILENAME = 'archive-state.json';

export function archiveStatePath(archiveRoot: string, platform: ArchivePlatform): string {
  return join(archiveRoot, platform, 'derived', ARCHIVE_STATE_FILENAME);
}

/** 按回溯天数计算窗口下界；0 表示不限（null）。 */
export function lookbackMinMtimeMs(nowMs: number, lookbackDays: number): number | null {
  return lookbackDays === 0 ? null : nowMs - lookbackDays * MS_PER_DAY;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function corruptStateError(statePath: string): Error {
  return new Error(
    `归档基线状态文件损坏或字段非法（${statePath}）：为避免误判为首次全量已拒绝归档，删除该文件可重新建立基线。`,
  );
}

export function readArchiveState(archiveRoot: string, platform: ArchivePlatform): ArchiveState | null {
  const statePath = archiveStatePath(archiveRoot, platform);
  if (!existsSync(statePath)) return null;
  let text: string;
  try {
    text = readFileSync(statePath, 'utf8');
  } catch {
    throw corruptStateError(statePath);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw corruptStateError(statePath);
  }
  if (!isRecord(raw)) throw corruptStateError(statePath);
  const firstArchiveAt = raw.firstArchiveAt;
  const firstArchiveAtMs = raw.firstArchiveAtMs;
  const firstWindowMinMtimeMs = raw.firstWindowMinMtimeMs;
  const lookbackDaysUsed = raw.lookbackDaysUsed;
  const createdAt = raw.createdAt;
  if (
    raw.version !== 1 ||
    raw.platform !== platform ||
    typeof firstArchiveAt !== 'string' ||
    !Number.isFinite(Date.parse(firstArchiveAt)) ||
    typeof firstArchiveAtMs !== 'number' ||
    !Number.isFinite(firstArchiveAtMs) ||
    typeof firstWindowMinMtimeMs !== 'number' ||
    !Number.isFinite(firstWindowMinMtimeMs) ||
    typeof lookbackDaysUsed !== 'number' ||
    !Number.isFinite(lookbackDaysUsed) ||
    lookbackDaysUsed < 0 ||
    typeof createdAt !== 'string' ||
    !Number.isFinite(Date.parse(createdAt))
  ) {
    throw corruptStateError(statePath);
  }
  return {
    version: 1,
    platform,
    firstArchiveAt,
    firstArchiveAtMs,
    firstWindowMinMtimeMs,
    lookbackDaysUsed,
    createdAt,
  };
}

/** 写状态文件：目录不存在先递归创建，临时文件 + rename 保证原子性。 */
export function writeArchiveState(archiveRoot: string, platform: ArchivePlatform, state: ArchiveState): void {
  const statePath = archiveStatePath(archiveRoot, platform);
  mkdirSync(dirname(statePath), { recursive: true });
  const tempPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    renameSync(tempPath, statePath);
  } catch (err) {
    try {
      unlinkSync(tempPath);
    } catch {
      // 忽略临时文件清理失败。
    }
    throw err;
  }
}

export interface ResolveArchiveWindowInput {
  archiveRoot: string;
  platform: ArchivePlatform;
  nowMs: number;
  /** 显式传入的 lookbackDays；undefined 表示未显式指定（走基线逻辑）。 */
  explicitLookbackDays?: number;
  /** 首次全量缺省回溯天数（配置值或默认常量）；0 表示不限。 */
  defaultLookbackDays: number;
}

export interface ResolvedArchiveWindow {
  window: ArchiveWindow;
  /** 首次全量时待写入的状态（由调用方在归档真正执行后写入）；其余情况为 null。 */
  firstArchiveState: ArchiveState | null;
}

export function resolveArchiveWindow(input: ResolveArchiveWindowInput): ResolvedArchiveWindow {
  const { archiveRoot, platform, nowMs, explicitLookbackDays, defaultLookbackDays } = input;
  if (explicitLookbackDays !== undefined) {
    return {
      window: {
        mode: 'explicit',
        minMtimeMs: lookbackMinMtimeMs(nowMs, explicitLookbackDays),
        firstArchiveAtMs: null,
        lookbackDaysUsed: explicitLookbackDays,
      },
      firstArchiveState: null,
    };
  }
  const state = readArchiveState(archiveRoot, platform);
  if (state) {
    return {
      window: {
        mode: 'incremental',
        minMtimeMs: state.firstArchiveAtMs,
        firstArchiveAtMs: state.firstArchiveAtMs,
        lookbackDaysUsed: null,
      },
      firstArchiveState: null,
    };
  }
  const minMtimeMs = lookbackMinMtimeMs(nowMs, defaultLookbackDays);
  const iso = new Date(nowMs).toISOString();
  return {
    window: {
      mode: 'first-full',
      minMtimeMs,
      firstArchiveAtMs: nowMs,
      lookbackDaysUsed: defaultLookbackDays,
    },
    firstArchiveState: {
      version: 1,
      platform,
      firstArchiveAt: iso,
      firstArchiveAtMs: nowMs,
      firstWindowMinMtimeMs: minMtimeMs ?? 0,
      lookbackDaysUsed: defaultLookbackDays,
      createdAt: iso,
    },
  };
}
