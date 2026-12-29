import type { ToolCtx, ToolDef, ToolRegistrar } from '../types.js';
import { registerStatusTools } from '../status.js';
import { registerWechatTools } from './wechat.js';
import { registerQqTools } from './qq.js';

export type { ToolCtx, ToolDef, ToolResult, ToolRegistrar } from '../types.js';

/** 固定装配三个 registrar：status / wechat / qq（共 13 个工具）。 */
const REGISTRARS: ToolRegistrar[] = [
  registerStatusTools,
  registerWechatTools,
  registerQqTools,
];

export function registerAllImTools(ctx: ToolCtx): ToolDef[] {
  return REGISTRARS.flatMap((register) => register(ctx));
}
