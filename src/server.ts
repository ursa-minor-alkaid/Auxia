import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import type { ServerContext } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import type { ToolCtx, ToolDef, ToolReq, ToolResult } from './tools/types.js';

export interface ServerHandle {
  close(): Promise<void>;
}

/** 测试可注入的最小请求上下文结构（SDK ServerContext 的子集）。 */
export interface McpRequestContextLike {
  mcpReq?: {
    signal?: AbortSignal;
    _meta?: Record<string, unknown>;
    notify?: (notification: { method: string; params?: Record<string, unknown> }) => Promise<void> | void;
  };
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.stack ?? err.message;
  return String(err);
}

/**
 * 从 SDK 请求上下文构造工具 req：
 * - signal 取取消信号；
 * - 仅当请求带 _meta.progressToken 时才提供 onProgress，通过 mcpReq.notify 发 notifications/progress；
 * - progress 单调递增；notify 失败只记录、不抛出。
 */
export function buildToolRequestContext(
  serverCtx: McpRequestContextLike | undefined,
  logError: (message: string) => void = (message) => {
    process.stderr.write(`[admin-assistant] ${message}\n`);
  },
): ToolReq {
  const req: ToolReq = {};
  const mcpReq = serverCtx?.mcpReq;
  if (!mcpReq) return req;
  if (mcpReq.signal) req.signal = mcpReq.signal;
  const progressToken = mcpReq._meta?.progressToken;
  const notify = mcpReq.notify;
  if (progressToken === undefined || progressToken === null || typeof notify !== 'function') return req;
  let lastProgress = 0;
  req.onProgress = (progress: number, total?: number, message?: string): void => {
    const normalized = Number.isFinite(progress) ? Math.floor(progress) : 0;
    const value = normalized > lastProgress ? normalized : lastProgress + 1;
    lastProgress = value;
    const params: Record<string, unknown> = { progressToken, progress: value };
    if (total !== undefined && Number.isFinite(total)) params.total = total;
    if (message !== undefined && message !== '') params.message = message;
    try {
      const sent = notify({ method: 'notifications/progress', params });
      if (sent && typeof (sent as Promise<void>).catch === 'function') {
        void (sent as Promise<void>).catch((err: unknown) => {
          logError(`进度通知发送失败：${err instanceof Error ? err.message : String(err)}`);
        });
      }
    } catch (err) {
      logError(`进度通知发送失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };
  return req;
}

/** 统一工具出口：异常转脱敏错误、成功结果再脱敏一层，保证任何明文都不会离开进程。 */
export async function runTool(
  ctx: ToolCtx,
  def: ToolDef,
  args: unknown,
  req?: ToolReq,
): Promise<ToolResult> {
  try {
    const normalized =
      typeof args === 'object' && args !== null && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {};
    const result = await def.handler(normalized, req);
    return ctx.guard.sanitize(result);
  } catch (err) {
    const message = ctx.guard.redact(err instanceof Error ? err.message : String(err));
    return {
      content: [{ type: 'text', text: `工具 ${def.name} 调用失败：${message}` }],
      isError: true,
    };
  }
}

/**
 * 单个 stdio MCP server 承载全部工具（不按功能拆分，不做按宿主分支）。
 * 使用 @modelcontextprotocol/server（v2）的 McpServer + serveStdio。
 */
export async function startServer(ctx: ToolCtx, tools: ToolDef[]): Promise<ServerHandle> {
  const handle = await Promise.resolve(
    serveStdio(
      () => {
        const server = new McpServer(
          { name: 'admin-assistant', version: '0.1.0' },
          { capabilities: { tools: {} } },
        );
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
            async (args: unknown, serverCtx: ServerContext) => {
              const req = buildToolRequestContext(serverCtx, (message) => {
                process.stderr.write(`[admin-assistant] ${ctx.guard.redact(message)}\n`);
              });
              return runTool(ctx, def, args, req);
            },
          );
        }
        return server;
      },
      {
        onerror: (err: unknown) => {
          process.stderr.write(`[admin-assistant] MCP 协议错误：${ctx.guard.redact(formatError(err))}\n`);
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
