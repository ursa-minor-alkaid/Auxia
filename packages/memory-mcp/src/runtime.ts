// 记忆 MCP 自带 bootstrap：配置加载 + 热加载 + runTool 脱敏包装 + stdio 启动。
// 只注册记忆工具，不复用行政助手 server。
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createAudit } from '../../shared/audit.js';
import { createGuard, redact } from '../../shared/guard.js';
import type { Guard } from '../../shared/guard.js';
import {
  createConfigState,
  loadConfig,
  readConfigFileSignature,
} from './config.js';
import type { MemoryMcpConfig } from './config.js';
import { ROOTS_TIMEOUT_MS } from './project.js';
import type { MemoryToolCtx, ToolDef, ToolResult } from './types.js';

export interface ServerHandle {
  close(): Promise<void>;
}

/** 无人值守上下文内由工具侧本地拒绝的调用名：memory_write 的 delete 模式与 memory_compact。 */
export function isUnattendedDeniedTool(toolName: string): boolean {
  return toolName === 'memory_write:delete' || toolName === 'memory_compact';
}

function createMemoryGuard(
  audit: ReturnType<typeof createAudit>,
  env: NodeJS.ProcessEnv,
): Guard {
  return createGuard({
    audit,
    env,
    isDeniedTool: isUnattendedDeniedTool,
    logPrefix: '[memory-mcp]',
  });
}

export function createMemoryContext(env: NodeJS.ProcessEnv = process.env): MemoryToolCtx {
  const config = loadConfig(env);
  const audit = createAudit(config.auditFile);
  const guard = createMemoryGuard(audit, env);
  const configState = createConfigState(config.configPath);
  if (config.error) configState.reloadError = config.error;
  return { config, audit, guard, configState, env };
}

function replaceObjectInPlace<T extends object>(target: T, source: T): void {
  const targetRecord = target as Record<string, unknown>;
  for (const key of Object.keys(targetRecord)) delete targetRecord[key];
  Object.assign(targetRecord, source as Record<string, unknown>);
}

/**
 * 每次工具调用入口检查配置：按 mtime / size 判断是否变化，变了就重新加载并校验。
 * - 新配置有效：原地更新 ctx.config，并重建 audit / guard（auditFile 可能变化）；
 * - 新配置无效：沿用上次有效配置，在 configState.reloadError 记录中文原因；
 * - 任何异常只记录，不影响工具执行。
 */
export function refreshConfigIfChanged(ctx: MemoryToolCtx): void {
  const state = ctx.configState;
  try {
    const configPath = ctx.config.configPath;
    const sig = readConfigFileSignature(configPath);
    if (sig.mtimeMs === state.mtimeMs && sig.size === state.size) return;
    const env: NodeJS.ProcessEnv = { ...ctx.env, MEMORY_MCP_CONFIG: configPath };
    const next: MemoryMcpConfig = loadConfig(env);
    if (!next.configured) {
      state.mtimeMs = sig.mtimeMs;
      state.size = sig.size;
      state.reloadError = next.error ?? '配置文件校验失败，沿用上次有效配置';
      return;
    }
    replaceObjectInPlace(ctx.config, next);
    ctx.audit = createAudit(next.auditFile);
    ctx.guard = createMemoryGuard(ctx.audit, ctx.env);
    state.loadedAt = new Date().toISOString();
    state.mtimeMs = sig.mtimeMs;
    state.size = sig.size;
    state.reloadError = null;
    try {
      ctx.audit.record({
        action: 'config_reload',
        target: next.configPath,
        result: 'ok',
        detail: `maxLines=${next.memory.maxLines}; maxBytes=${next.memory.maxBytes}`,
      });
    } catch {
      // 审计写入失败不影响工具执行
    }
  } catch (err) {
    try {
      state.reloadError = `重载配置失败，沿用上次有效配置：${redact(
        err instanceof Error ? err.message : String(err),
      )}`;
    } catch {
      // 保持静默
    }
  }
}

/** 统一工具出口：异常转脱敏错误、成功结果再脱敏一层。 */
export async function runTool(
  ctx: MemoryToolCtx,
  def: ToolDef,
  args: unknown,
): Promise<ToolResult> {
  try {
    refreshConfigIfChanged(ctx);
  } catch {
    // 热加载检查不得影响工具执行
  }
  try {
    const normalized =
      typeof args === 'object' && args !== null && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {};
    const result = await def.handler(normalized);
    return ctx.guard.sanitize(result);
  } catch (err) {
    const message = ctx.guard.redact(err instanceof Error ? err.message : String(err));
    return {
      content: [{ type: 'text', text: `工具 ${def.name} 调用失败：${message}` }],
      isError: true,
    };
  }
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.stack ?? err.message;
  return String(err);
}

/** 单个 stdio MCP server（名称 memory，版本 0.3.2），只承载记忆工具。 */
export async function startMemoryServer(
  ctx: MemoryToolCtx,
  tools: ToolDef[],
): Promise<ServerHandle> {
  const handle = await Promise.resolve(
    serveStdio(
      () => {
        const server = new McpServer(
          { name: 'memory', version: '0.3.2' },
          { capabilities: { tools: {} } },
        );
        // 当前项目根的 roots/list 来源：每次工具调用都会重新请求（不缓存），超时 ≤ 2s。
        ctx.listRoots = async () => {
          const result = await server.server.listRoots(undefined, { timeout: ROOTS_TIMEOUT_MS });
          const roots = Array.isArray(result?.roots) ? result.roots : [];
          return roots.map((root) => ({ uri: root.uri }));
        };
        for (const def of tools) {
          const inputSchema = fromJsonSchema(
            def.inputSchema as unknown as Parameters<typeof fromJsonSchema>[0],
          );
          server.registerTool(
            def.name,
            {
              title: def.name,
              description: def.description,
              inputSchema,
            },
            async (args: unknown) => runTool(ctx, def, args),
          );
        }
        return server;
      },
      {
        onerror: (err: unknown) => {
          process.stderr.write(`[memory-mcp] MCP 协议错误：${ctx.guard.redact(formatError(err))}\n`);
        },
      },
    ),
  );

  return {
    close: async (): Promise<void> => {
      await handle.close();
    },
  };
}
