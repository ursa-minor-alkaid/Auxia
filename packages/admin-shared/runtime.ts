import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import type { ServerContext } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import type { Audit } from '../shared/audit.js';
import type { Guard } from '../shared/guard.js';
import { readConfigFileSignature } from './config-file.js';
import type { ConfigState } from './config-file.js';
import { createGuard as createAdminGuard } from './guard.js';
import type { UnattendedDenyPolicy } from './guard.js';
import type { Paths } from './paths.js';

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

export interface RuntimeToolReq {
  /** MCP 请求取消信号（客户端取消 / 超时） */
  signal?: AbortSignal;
  /** 仅当请求带进度令牌时提供；progress 必须单调递增 */
  onProgress?: (progress: number, total?: number, message?: string) => void;
}

export interface RuntimeToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  [key: string]: unknown;
}

export interface RuntimeToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>, req?: RuntimeToolReq) => Promise<RuntimeToolResult>;
}

/** 运行时所需的最小配置形状。 */
export interface RuntimeConfigLike {
  configured: boolean;
  configPath: string;
  error?: string;
}

export interface RuntimeToolCtx<C extends RuntimeConfigLike> {
  config: C;
  paths: Paths;
  audit: Audit;
  guard: Guard;
  configState: ConfigState;
}

export interface AdminRuntimeOptions<C extends RuntimeConfigLike> {
  /** MCP server 名（如 admin-assistant）。 */
  serverName: string;
  serverVersion: string;
  /** stderr 日志前缀（如 [admin-assistant]）。 */
  logPrefix: string;
  /** 配置加载器（失败时返回 configured=false 的占位配置，不抛出）。 */
  loadConfig: (env: NodeJS.ProcessEnv) => C;
  /** 由配置构造路径对象（热加载成功后原地替换 ctx.paths）。 */
  createPaths: (config: C, env: NodeJS.ProcessEnv) => Paths;
  /** 审计 detail 摘要（如 accounts=2）。 */
  describeConfig: (config: C) => string;
  /** 无人值守上下文内拒绝的工具名单（由调用方注入）。 */
  denyPolicy?: UnattendedDenyPolicy | ((toolName: string) => boolean);
}

export interface AdminRuntime<C extends RuntimeConfigLike> {
  buildToolRequestContext(
    serverCtx: McpRequestContextLike | undefined,
    logError?: (message: string) => void,
  ): RuntimeToolReq;
  refreshConfigIfChanged(ctx: RuntimeToolCtx<C>): void;
  runTool(
    ctx: RuntimeToolCtx<C>,
    def: RuntimeToolDef,
    args: unknown,
    req?: RuntimeToolReq,
  ): Promise<RuntimeToolResult>;
  startServer(ctx: RuntimeToolCtx<C>, tools: RuntimeToolDef[]): Promise<ServerHandle>;
  createGuard(audit: Audit, env?: NodeJS.ProcessEnv): Guard;
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.stack ?? err.message;
  return String(err);
}

function replaceObjectInPlace<T extends object>(target: T, source: T): void {
  const targetRecord = target as Record<string, unknown>;
  for (const key of Object.keys(targetRecord)) delete targetRecord[key];
  Object.assign(targetRecord, source as Record<string, unknown>);
}

/**
 * 可复用运行时：server 名 / 版本 / 日志前缀 / 配置加载器 / 拒绝名单均由调用方注入。
 * 合并 server 与按域拆分的 server 共用同一套请求上下文、热加载、脱敏出口与 stdio 注册逻辑。
 */
export function createAdminRuntime<C extends RuntimeConfigLike>(
  options: AdminRuntimeOptions<C>,
): AdminRuntime<C> {
  const { serverName, serverVersion, logPrefix, loadConfig, createPaths, describeConfig } = options;
  const defaultLogError = (message: string): void => {
    process.stderr.write(`${logPrefix} ${message}\n`);
  };

  /**
   * 从 SDK 请求上下文构造工具 req：
   * - signal 取取消信号；
   * - 仅当请求带 _meta.progressToken 时才提供 onProgress，通过 mcpReq.notify 发 notifications/progress；
   * - progress 单调递增；notify 失败只记录、不抛出。
   */
  function buildToolRequestContext(
    serverCtx: McpRequestContextLike | undefined,
    logError: (message: string) => void = defaultLogError,
  ): RuntimeToolReq {
    const req: RuntimeToolReq = {};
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

  /**
   * 每次工具调用入口检查配置：按修改时间与大小判断是否变化，变了就重新加载并校验。
   * - 新配置有效：原地更新 ctx.config 与 ctx.paths（保持对象引用不变，工具闭包随之生效）；
   * - 新配置无效：沿用上次有效配置与路径，在 configState.reloadError 记录中文原因（不含取值）；
   * - 任何异常都只记录/吞掉，不影响工具执行。
   */
  function refreshConfigIfChanged(ctx: RuntimeToolCtx<C>): void {
    let state = ctx.configState;
    try {
      if (!state) return;
      const configPath = ctx.paths.home.configFile;
      const sig = readConfigFileSignature(configPath);
      if (sig.mtimeMs === state.mtimeMs && sig.size === state.size) return;
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        AA_CONFIG: configPath,
        AA_HOME: ctx.paths.home.root,
      };
      const nextConfig = loadConfig(env);
      if (!nextConfig.configured) {
        state.mtimeMs = sig.mtimeMs;
        state.size = sig.size;
        state.reloadError = nextConfig.error ?? '配置文件校验失败，沿用上次有效配置';
        return;
      }
      const nextPaths = createPaths(nextConfig, env);
      replaceObjectInPlace(ctx.config, nextConfig);
      replaceObjectInPlace(ctx.paths, nextPaths);
      state.loadedAt = new Date().toISOString();
      state.mtimeMs = sig.mtimeMs;
      state.size = sig.size;
      state.reloadError = null;
      try {
        ctx.audit.record({
          action: 'config_reload',
          target: nextConfig.configPath,
          result: 'ok',
          detail: describeConfig(nextConfig),
        });
      } catch {
        // 审计写入失败不影响工具执行
      }
    } catch (err) {
      try {
        if (state) {
          state.reloadError = `重载配置失败，沿用上次有效配置：${ctx.guard.redact(
            err instanceof Error ? err.message : String(err),
          )}`;
        }
      } catch {
        // 记录失败原因本身失败时也保持静默，不影响工具执行
      }
    }
  }

  /** 统一工具出口：异常转脱敏错误、成功结果再脱敏一层，保证任何明文都不会离开进程。 */
  async function runTool(
    ctx: RuntimeToolCtx<C>,
    def: RuntimeToolDef,
    args: unknown,
    req?: RuntimeToolReq,
  ): Promise<RuntimeToolResult> {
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
  async function startServer(ctx: RuntimeToolCtx<C>, tools: RuntimeToolDef[]): Promise<ServerHandle> {
    const handle = await Promise.resolve(
      serveStdio(
        () => {
          const server = new McpServer(
            { name: serverName, version: serverVersion },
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
                  process.stderr.write(`${logPrefix} ${ctx.guard.redact(message)}\n`);
                });
                return runTool(ctx, def, args, req);
              },
            );
          }
          return server;
        },
        {
          onerror: (err: unknown) => {
            process.stderr.write(`${logPrefix} MCP 协议错误：${ctx.guard.redact(formatError(err))}\n`);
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

  function createGuard(audit: Audit, env: NodeJS.ProcessEnv = process.env): Guard {
    return createAdminGuard({
      audit,
      env,
      deny: options.denyPolicy ?? { exact: [] },
      logPrefix,
    });
  }

  return { buildToolRequestContext, refreshConfigIfChanged, runTool, startServer, createGuard };
}
