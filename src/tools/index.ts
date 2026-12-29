import type { ToolCtx, ToolDef, ToolRegistrar } from './types.js';
import { registerStatusTools } from './status.js';
import { registerMailTools } from './mail.js';
import { registerWechatTools } from './wechat.js';
import { registerQqTools } from './qq.js';
import { registerHandoffTools } from './handoff.js';

export type { ToolCtx, ToolDef, ToolResult, ToolRegistrar } from './types.js';

/** 固定装配五个 registrar：status / mail / wechat / qq / handoff。后续域只改自己的 registrar 文件。 */
const REGISTRARS: ToolRegistrar[] = [
  registerStatusTools,
  registerMailTools,
  registerWechatTools,
  registerQqTools,
  registerHandoffTools,
];

export function registerAllTools(ctx: ToolCtx): ToolDef[] {
  return REGISTRARS.flatMap((register) => register(ctx));
}
