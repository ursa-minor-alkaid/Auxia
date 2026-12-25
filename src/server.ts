import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import type { ToolCtx, ToolDef, ToolResult } from './tools/types.js';

export interface ServerHandle {
  close(): Promise<void>;
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.stack ?? err.message;
  return String(err);
}

/** 统一工具出口：异常转脱敏错误、成功结果再脱敏一层，保证任何明文都不会离开进程。 */
async function runTool(ctx: ToolCtx, def: ToolDef, args: unknown): Promise<ToolResult> {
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
            async (args: unknown) => runTool(ctx, def, args),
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
