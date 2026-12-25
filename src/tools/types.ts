import type { AppConfig } from '../core/config.js';
import type { Paths } from '../core/paths.js';
import type { Audit } from '../core/audit.js';
import type { Guard } from '../core/guard.js';

export interface ToolCtx {
  config: AppConfig;
  paths: Paths;
  audit: Audit;
  guard: Guard;
}

export interface ToolResult {
  /** 只放文件路径 + 短摘要，不返回正文 / 附件内容 / 长清单。 */
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  /** SDK v2 的 CallToolResult 为 loose object（含 string 索引签名），回调返回值需与之结构兼容。 */
  [key: string]: unknown;
}

export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema（object）。 */
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<ToolResult>;
}

export type ToolRegistrar = (ctx: ToolCtx) => ToolDef[];
