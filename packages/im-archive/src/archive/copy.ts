/**
 * 共享归档复制核心（无平台语义）：流式 64 KB 复制、两次 stat 稳定性检测、
 * 占用判定、覆盖前清只读位、写后 size / mtime 复核、失败清理与文件名工具。
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, open, stat, unlink, utimes } from 'node:fs/promises';
import { extname, resolve } from 'node:path';

export const CHUNK_SIZE = 64 * 1024;
export const DEFAULT_STABILITY_DELAY_MS = 50;

export interface ReadHandle {
  read(buffer: Buffer, offset: number, length: number, position: number | null): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

export function defaultOpenRead(filePath: string): Promise<ReadHandle> {
  // fs.open(..., 'r') 走 libuv 默认共享模式（FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE），
  // 不独占、不修改源文件任何属性。
  return open(filePath, 'r').then((handle) => ({
    read: (buffer: Buffer, offset: number, length: number, position: number | null) =>
      handle.read(buffer, offset, length, position),
    close: () => handle.close(),
  }));
}

/** Windows 上被独占锁定 / 无读权限时 Node 的错误码；对应需求里的 PermissionError 语义。 */
export function isBusyError(err: unknown): boolean {
  const candidate = err as (NodeJS.ErrnoException & { name?: string }) | undefined;
  const code = candidate?.code;
  return (
    code === 'EPERM' ||
    code === 'EACCES' ||
    code === 'EBUSY' ||
    code === 'ETXTBSY' ||
    candidate?.name === 'PermissionError'
  );
}

export function errorCode(err: unknown): string {
  return (err as NodeJS.ErrnoException | undefined)?.code ?? 'ERROR';
}

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export function sourceKey(sourcePath: string): string {
  const resolved = resolve(sourcePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function safeFileName(name: string): string {
  const cleaned = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim();
  const fallback = cleaned === '' ? 'unnamed' : cleaned;
  if (fallback.length <= 180) return fallback;
  const ext = extname(fallback);
  return `${fallback.slice(0, 180 - ext.length)}${ext}`;
}

export function insertHashSuffix(rel: string, tag: string): string {
  const ext = extname(rel);
  return `${rel.slice(0, rel.length - ext.length)}__${tag}${ext}`;
}

export async function safeUnlink(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch {
    // 目标不存在或删除失败时保持幂等。
  }
}

export async function hashSource(
  openRead: (filePath: string) => Promise<ReadHandle>,
  filePath: string,
  sizeHint: number,
): Promise<{ sha1: string; bytes: number; sizeChanged: boolean }> {
  const handle = await openRead(filePath);
  const hash = createHash('sha1');
  const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
  let bytes = 0;
  try {
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, CHUNK_SIZE, bytes);
      if (bytesRead <= 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      bytes += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return { sha1: hash.digest('hex'), bytes, sizeChanged: bytes !== sizeHint };
}

export type CopyOutcome =
  | { ok: true }
  | { ok: false; reason: 'busy' | 'unstable' | 'io'; code: string };

export async function copySourceStream(
  openRead: (filePath: string) => Promise<ReadHandle>,
  sourcePath: string,
  targetPath: string,
  expectedSize: number,
  expectedMtimeMs: number,
): Promise<CopyOutcome> {
  let input: ReadHandle | null = null;
  let output: import('node:fs/promises').FileHandle | null = null;
  try {
    try {
      input = await openRead(sourcePath);
    } catch (err) {
      return { ok: false, reason: isBusyError(err) ? 'busy' : 'io', code: errorCode(err) };
    }
    if (existsSync(targetPath)) {
      // 副本可能被上次复制留成只读；覆盖前先清只读位。
      try {
        await chmod(targetPath, 0o644);
      } catch {
        // 忽略：稍后 open('w') 会给出明确错误。
      }
    }
    output = await open(targetPath, 'w', 0o644);
    const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
    let total = 0;
    for (;;) {
      const { bytesRead } = await input.read(buffer, 0, CHUNK_SIZE, total);
      if (bytesRead <= 0) break;
      let written = 0;
      while (written < bytesRead) {
        const result = await output.write(buffer, written, bytesRead - written);
        written += result.bytesWritten;
      }
      total += bytesRead;
    }
    await output.close();
    output = null;
    if (total !== expectedSize) {
      await safeUnlink(targetPath);
      return { ok: false, reason: 'unstable', code: 'ESIZECHANGED' };
    }
    try {
      const after = await stat(sourcePath);
      if (Math.floor(after.size) !== expectedSize || Math.floor(after.mtimeMs) !== expectedMtimeMs) {
        await safeUnlink(targetPath);
        return { ok: false, reason: 'unstable', code: 'ESIZECHANGED' };
      }
    } catch {
      await safeUnlink(targetPath);
      return { ok: false, reason: 'unstable', code: 'EVANISHED' };
    }
    await chmod(targetPath, 0o644);
    const mtimeDate = new Date(expectedMtimeMs);
    await utimes(targetPath, mtimeDate, mtimeDate);
    return { ok: true };
  } catch (err) {
    await safeUnlink(targetPath);
    return { ok: false, reason: isBusyError(err) ? 'busy' : 'io', code: errorCode(err) };
  } finally {
    try {
      if (input) await input.close();
    } catch {
      // 关闭源句柄失败不改变已完成复制的结果。
    }
    try {
      if (output) await output.close();
    } catch {
      // 忽略关闭错误（已进入清理路径）。
    }
  }
}

export interface StabilityInput<T> {
  item: T;
  path: string;
}

export interface StabilityOutcome<T> {
  stable: Array<{ item: T; size: number; mtimeMs: number }>;
  failed: Array<{ item: T; path: string; reason: 'locked' | 'unstable' }>;
}

/** 两次采样确认大小 / mtime 稳定：期间变化记 unstable，读取失败按占用区分 locked / unstable。 */
export async function checkStability<T>(
  items: readonly StabilityInput<T>[],
  sleep: (ms: number) => Promise<void>,
  delayMs: number,
): Promise<StabilityOutcome<T>> {
  const firstSample = new Map<number, import('node:fs').Stats>();
  const failed: StabilityOutcome<T>['failed'] = [];
  for (let i = 0; i < items.length; i += 1) {
    try {
      firstSample.set(i, await stat(items[i].path));
    } catch (err) {
      failed.push({
        item: items[i].item,
        path: items[i].path,
        reason: isBusyError(err) ? 'locked' : 'unstable',
      });
    }
  }
  if (firstSample.size > 0) await sleep(delayMs);
  const stable: StabilityOutcome<T>['stable'] = [];
  for (let i = 0; i < items.length; i += 1) {
    const before = firstSample.get(i);
    if (!before) continue;
    let after: import('node:fs').Stats;
    try {
      after = await stat(items[i].path);
    } catch (err) {
      failed.push({
        item: items[i].item,
        path: items[i].path,
        reason: isBusyError(err) ? 'locked' : 'unstable',
      });
      continue;
    }
    const beforeSize = Math.floor(before.size);
    const beforeMtime = Math.floor(before.mtimeMs);
    const afterSize = Math.floor(after.size);
    const afterMtime = Math.floor(after.mtimeMs);
    if (beforeSize !== afterSize || beforeMtime !== afterMtime) {
      failed.push({ item: items[i].item, path: items[i].path, reason: 'unstable' });
      continue;
    }
    stable.push({ item: items[i].item, size: afterSize, mtimeMs: afterMtime });
  }
  return { stable, failed };
}
