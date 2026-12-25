import type { ToolCtx, ToolDef, ToolRegistrar } from './types.js';
import { registerStatusTools } from './status.js';
import { registerMailTools } from './mail.js';
import { registerWechatTools } from './wechat.js';
import { registerMemoryTools } from './memory.js';

export type { ToolCtx, ToolDef, ToolResult, ToolRegistrar } from './types.js';

/** 固定装配四个 registrar：status / mail / wechat / memory。后续域只改自己的 registrar 文件。 */
const REGISTRARS: ToolRegistrar[] = [
  registerStatusTools,
  registerMailTools,
  registerWechatTools,
  registerMemoryTools,
];

export function registerAllTools(ctx: ToolCtx): ToolDef[] {
  return REGISTRARS.flatMap((register) => register(ctx));
}
