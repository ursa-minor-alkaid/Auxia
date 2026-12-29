// IM 归档 server 自己的工具上下文与工具定义（不复用邮箱 server 的 src/tools/types.ts）。
import type { ConfigState } from '../../admin-shared/config-file.js';
import type { Paths } from '../../admin-shared/paths.js';
import type { Audit } from '../../shared/audit.js';
import type { Guard } from '../../shared/guard.js';
import type { ImAppConfig } from './config.js';

export interface ToolCtx {
  config: ImAppConfig;
  paths: Paths;
  audit: Audit;
  guard: Guard;
  /** 配置加载时间、配置文件修改时间与最近一次重载失败原因 */
  configState: ConfigState;
}

export interface ToolResult {
  /** 只放文件路径 + 短摘要，不返回正文 / 附件内容 / 长清单。 */
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  /** SDK v2 的 CallToolResult 为 loose object（含 string 索引签名），回调返回值需与之结构兼容。 */
  [key: string]: unknown;
}

/** 每次工具调用附带的请求上下文（取消信号与进度回调）。 */
export interface ToolReq {
  /** MCP 请求取消信号（客户端取消 / 超时） */
  signal?: AbortSignal;
  /** 仅当请求带进度令牌时提供；progress 必须单调递增 */
  onProgress?: (progress: number, total?: number, message?: string) => void;
}

export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema（object）。 */
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>, req?: ToolReq) => Promise<ToolResult>;
}

export type ToolRegistrar = (ctx: ToolCtx) => ToolDef[];
