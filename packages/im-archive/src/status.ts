import { existsSync } from 'node:fs';
import type { ArchivePaths } from '../../admin-shared/paths.js';
import {
  aggregatePendingIssues,
  buildStatusCore,
  checkDirs,
} from '../../admin-shared/status-core.js';
import type { DiskStatus, StatusConfigBlock } from '../../admin-shared/status-core.js';
import { archiveStatePath, readArchiveState } from './archive/state.js';
import type { ArchivePlatform } from './archive/state.js';
import type { ToolCtx, ToolDef, ToolResult } from './types.js';

interface BaselineStatus {
  path: string;
  exists: boolean;
  valid: boolean;
  firstArchiveAt: string | null;
}

/** 读取首次归档基线状态（只报存在 / 是否合法 / 首次归档时间，不返回状态文件内容）。 */
function readBaselineStatus(archiveRoot: string, platform: ArchivePlatform): BaselineStatus {
  const path = archiveStatePath(archiveRoot, platform);
  if (!existsSync(path)) return { path, exists: false, valid: false, firstArchiveAt: null };
  try {
    const state = readArchiveState(archiveRoot, platform);
    return {
      path,
      exists: true,
      valid: state !== null,
      firstArchiveAt: state !== null ? state.firstArchiveAt : null,
    };
  } catch {
    return { path, exists: true, valid: false, firstArchiveAt: null };
  }
}

interface ImStatusSection {
  dirs: Record<string, boolean>;
  baseline: { wechat: BaselineStatus; qq: BaselineStatus } | null;
  pendingIssues: string[];
}

/** IM 域段落：wechat / qq 归档目录存在性与首次归档基线状态。 */
function buildImStatusSection(archive: ArchivePaths | null): ImStatusSection {
  if (!archive) return { dirs: {}, baseline: null, pendingIssues: [] };
  const dirs = checkDirs([
    ['wechat/raw', archive.wechatRaw],
    ['wechat/derived', archive.wechatDerived],
    ['wechat/derived/notes', archive.wechatDerivedNotes],
    ['qq/raw', archive.qqRaw],
    ['qq/derived', archive.qqDerived],
    ['qq/derived/notes', archive.qqDerivedNotes],
  ]);
  const baseline = {
    wechat: readBaselineStatus(archive.root, 'wechat'),
    qq: readBaselineStatus(archive.root, 'qq'),
  };
  return { dirs, baseline, pendingIssues: [] };
}

interface StatusSummary {
  configured: boolean;
  config: StatusConfigBlock;
  archive: {
    root: string;
    dirs: Record<string, boolean>;
  } | null;
  createdDirs: string[];
  failedDirs: Array<{ path: string; error: string }>;
  disk: DiskStatus | null;
  baseline: { wechat: BaselineStatus; qq: BaselineStatus } | null;
  pendingIssues: string[];
}

async function buildStatus(ctx: ToolCtx): Promise<StatusSummary> {
  const { paths, guard } = ctx;
  const core = await buildStatusCore(ctx, ['im']);
  const archive = paths.archive;
  const im = buildImStatusSection(archive);
  const pendingIssues = aggregatePendingIssues({
    coreIssues: core.coreIssues,
    domainIssues: im.pendingIssues,
    reloadError: ctx.configState.reloadError,
    redact: (input) => guard.redact(input),
  });
  return {
    configured: core.configured,
    config: core.config,
    archive: core.archive ? { root: core.archive.root, dirs: im.dirs } : null,
    createdDirs: core.createdDirs,
    failedDirs: core.failedDirs,
    disk: core.disk,
    baseline: im.baseline,
    pendingIssues,
  };
}

const STATUS_DESCRIPTION = [
  '返回 IM 归档 server（微信 + QQ）当前状态短摘要：配置是否就绪（已配置 / 未配置）、配置加载时间与最近一次重载失败原因、归档根目录与 wechat/qq 子目录是否存在、磁盘可用空间、wechat/qq 首次归档基线状态（derived/archive-state.json 是否存在、是否可解析、首次归档时间）、未决问题列表。',
  '配置热加载：每次工具调用前按配置文件修改时间与大小检查，改配置后无需重启即可生效；新配置无效时沿用上次有效配置，并在 config.reload_error 报告原因（config 内带 loaded_at / mtime / reload_error）。',
  '边界：只返回路径与状态字，绝不返回密码、token、授权码、会话密钥等任何凭据值；不触发取密、提交表单或发送消息。',
].join('\n');

export function registerStatusTools(ctx: ToolCtx): ToolDef[] {
  return [
    {
      name: 'status',
      description: STATUS_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      handler: async (): Promise<ToolResult> => {
        try {
          const summary = await buildStatus(ctx);
          return ctx.guard.sanitize({
            content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
          });
        } catch (err) {
          const message = ctx.guard.redact(err instanceof Error ? err.message : String(err));
          return {
            content: [{ type: 'text', text: `status 调用失败：${message}` }],
            isError: true,
          };
        }
      },
    },
  ];
}
