import { createAdminRuntime } from '../packages/admin-shared/runtime.js';
import type { McpRequestContextLike, ServerHandle } from '../packages/admin-shared/runtime.js';
import { loadConfig } from './core/config.js';
import type { AppConfig } from './core/config.js';
import { createPaths } from './core/paths.js';
import { isDeniedUnattendedTool } from './core/guard.js';
import type { ToolCtx, ToolDef, ToolReq, ToolResult } from './tools/types.js';

export type { McpRequestContextLike, ServerHandle } from '../packages/admin-shared/runtime.js';

const runtime = createAdminRuntime<AppConfig>({
  serverName: 'admin-assistant',
  serverVersion: '0.3.0',
  logPrefix: '[admin-assistant]',
  loadConfig,
  createPaths: (config, env) => createPaths(config, env),
  describeConfig: (config) => `accounts=${config.accounts.length}`,
  denyPolicy: isDeniedUnattendedTool,
});

/** 从 SDK 请求上下文构造工具 req（取消信号与进度回调）；行为与既有实现一致。 */
export function buildToolRequestContext(
  serverCtx: McpRequestContextLike | undefined,
  logError?: (message: string) => void,
): ToolReq {
  return runtime.buildToolRequestContext(serverCtx, logError);
}

/** 每次工具调用入口检查配置是否变化并热加载；行为与既有实现一致。 */
export function refreshConfigIfChanged(ctx: ToolCtx): void {
  runtime.refreshConfigIfChanged(ctx);
}

/** 统一工具出口：异常转脱敏错误、成功结果再脱敏一层。 */
export function runTool(ctx: ToolCtx, def: ToolDef, args: unknown, req?: ToolReq): Promise<ToolResult> {
  return runtime.runTool(ctx, def, args, req);
}

/** 邮箱 server；IM 归档见 packages/im-archive。 */
export function startServer(ctx: ToolCtx, tools: ToolDef[]): Promise<ServerHandle> {
  return runtime.startServer(ctx, tools);
}
