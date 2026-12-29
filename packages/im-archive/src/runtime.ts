// IM 归档 server 运行时装配：配置加载 + 热加载 + runTool 脱敏包装 + stdio 启动。
// 复用 packages/admin-shared/runtime.ts；拒绝名单为空（IM 无交互授权工具）。
import { createConfigState } from '../../admin-shared/config-file.js';
import { createGuard } from '../../admin-shared/guard.js';
import type { UnattendedDenyPolicy } from '../../admin-shared/guard.js';
import { createPaths } from '../../admin-shared/paths.js';
import { createAdminRuntime } from '../../admin-shared/runtime.js';
import type { McpRequestContextLike, ServerHandle } from '../../admin-shared/runtime.js';
import { createAudit } from '../../shared/audit.js';
import { loadImConfig } from './config.js';
import type { ImAppConfig } from './config.js';
import type { ToolCtx, ToolDef, ToolReq, ToolResult } from './types.js';

export type { McpRequestContextLike, ServerHandle } from '../../admin-shared/runtime.js';

/** IM 无交互授权工具：无人值守拒绝名单为空。 */
const IM_UNATTENDED_DENY_POLICY: UnattendedDenyPolicy = { exact: [], prefixes: [] };

const runtime = createAdminRuntime<ImAppConfig>({
  serverName: 'im-archive',
  serverVersion: '0.3.1',
  logPrefix: '[im-archive]',
  loadConfig: loadImConfig,
  createPaths: (config, env) => createPaths(config, env),
  describeConfig: (config) =>
    `wechat.sourceDirs=${config.wechat.sourceDirs.length}; qq.sourceDirs=${config.qq.sourceDirs.length}`,
  denyPolicy: IM_UNATTENDED_DENY_POLICY,
});

/** 装配 IM 工具上下文：加载 IM 域配置 → createPaths → createAudit → createGuard（拒绝名单为空）→ createConfigState。 */
export function createImContext(env: NodeJS.ProcessEnv = process.env): ToolCtx {
  const config = loadImConfig(env);
  const paths = createPaths(config, env);
  const audit = createAudit(paths.home.auditLog);
  const guard = createGuard({ audit, env, deny: IM_UNATTENDED_DENY_POLICY, logPrefix: '[im-archive]' });
  const configState = createConfigState(paths.home.configFile);
  return { config, paths, audit, guard, configState };
}

/** 从 SDK 请求上下文构造工具 req（取消信号与进度回调）。 */
export function buildToolRequestContext(
  serverCtx: McpRequestContextLike | undefined,
  logError?: (message: string) => void,
): ToolReq {
  return runtime.buildToolRequestContext(serverCtx, logError);
}

/** 每次工具调用入口检查配置是否变化并热加载。 */
export function refreshConfigIfChanged(ctx: ToolCtx): void {
  runtime.refreshConfigIfChanged(ctx);
}

/** 统一工具出口：异常转脱敏错误、成功结果再脱敏一层。 */
export function runTool(ctx: ToolCtx, def: ToolDef, args: unknown, req?: ToolReq): Promise<ToolResult> {
  return runtime.runTool(ctx, def, args, req);
}

/** 单个 stdio MCP server（名称 im-archive，版本 0.3.1），只承载 IM 归档工具。 */
export function startServer(ctx: ToolCtx, tools: ToolDef[]): Promise<ServerHandle> {
  return runtime.startServer(ctx, tools);
}
