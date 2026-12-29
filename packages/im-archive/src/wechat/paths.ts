/** 微信归档路径工具与越界写入防护。 */

import { isAbsolute, join, relative, resolve } from 'node:path';
import { expandHome } from '../../../admin-shared/paths.js';
import type { ArchivePaths } from '../../../admin-shared/paths.js';
import type { ToolCtx } from '../types.js';

/** manifest 与返回 ID 统一使用 `/` 分隔（跨平台可读、可移植）。 */
export function toPosix(value: string): string {
  return value.replace(/\\/g, '/');
}

function normalizeForCompare(value: string): string {
  const resolved = resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** child 是否位于 parent 之内或与之相等（按解析后的路径比较，子路径判断与平台大小写无关）。 */
export function isInsideOrEqual(parent: string, child: string): boolean {
  const rel = relative(normalizeForCompare(parent), normalizeForCompare(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** 配置里的微信源目录（展开 `~` 后的绝对路径）。 */
export function resolveSourceDirs(ctx: ToolCtx): string[] {
  return ctx.config.wechat.sourceDirs.map((dir) => resolve(expandHome(dir)));
}

export interface WriteGuardResult {
  forbidden: boolean;
  reason?: string;
}

/**
 * 越界写入防护（红线）：任何指向微信源目录或 `wechat/raw` 原样层的写入一律拒绝。
 * 唯一例外：`wechat/raw/chat/` 子树（用户主动投递聊天记录的原样层）；
 * 其余 raw 子目录（{3x|4x} 等）一律拒绝，wechat_archive 的内部复制与 chat 投递各自校验目标路径。
 */
export function checkWriteTarget(ctx: ToolCtx, target: string): WriteGuardResult {
  const resolved = resolve(target);
  for (const sourceDir of resolveSourceDirs(ctx)) {
    if (isInsideOrEqual(sourceDir, resolved)) {
      return { forbidden: true, reason: '微信源目录只读，不得写入' };
    }
  }
  const archive = ctx.paths.archive;
  if (archive && isInsideOrEqual(archive.wechatRaw, resolved)) {
    if (!isInsideOrEqual(chatRawRoot(archive), resolved)) {
      return { forbidden: true, reason: 'wechat/raw 原样层只读，任何修改只在 wechat/derived' };
    }
  }
  return { forbidden: false };
}

export function assertWriteAllowed(ctx: ToolCtx, target: string): void {
  const check = checkWriteTarget(ctx, target);
  if (check.forbidden) {
    throw new Error(`拒绝写入 ${target}：${check.reason ?? '目标不可写'}`);
  }
}

export interface WechatPaths {
  archive: ArchivePaths;
  layout: '3x' | '4x';
  /** `<归档根>/wechat/raw/<layout>` */
  rawLane: string;
  /** `<归档根>/wechat/raw` */
  rawRoot: string;
  /** `<归档根>/wechat/manifest.csv`（派生层清单） */
  derivedManifest: string;
}

export function rawLaneFor(archive: ArchivePaths, layout: string): string {
  return join(archive.wechatRaw, layout);
}

export function rawMonthDir(archive: ArchivePaths, layout: string, month: string, kind: string): string {
  return join(archive.wechatRaw, layout, month, kind);
}

export function rawManifestPath(archive: ArchivePaths, layout: string, month: string): string {
  return join(archive.wechatRaw, layout, month, 'manifest.csv');
}

/** 人工投递聊天记录原样层根：`<归档根>/wechat/raw/chat`（raw 中唯一放行的写入子树）。 */
export function chatRawRoot(archive: ArchivePaths): string {
  return join(archive.wechatRaw, 'chat');
}

/** `<归档根>/wechat/raw/chat/<YYYY-MM>` */
export function chatRawMonthDir(archive: ArchivePaths, month: string): string {
  return join(archive.wechatRaw, 'chat', month);
}

/** `<归档根>/wechat/raw/chat/<YYYY-MM>/manifest.csv` */
export function chatRawManifestPath(archive: ArchivePaths, month: string): string {
  return join(archive.wechatRaw, 'chat', month, 'manifest.csv');
}

export function wechatPaths(ctx: ToolCtx): WechatPaths | null {
  const archive = ctx.paths.archive;
  if (!archive) return null;
  const layout = ctx.config.wechat.layout;
  return {
    archive,
    layout,
    rawLane: rawLaneFor(archive, layout),
    rawRoot: archive.wechatRaw,
    derivedManifest: join(archive.wechat, 'manifest.csv'),
  };
}

/** 把清单里的归档相对路径（相对归档根）解析为绝对路径。 */
export function resolveArchiveRel(archive: ArchivePaths, relPath: string): string {
  return resolve(archive.root, relPath);
}
