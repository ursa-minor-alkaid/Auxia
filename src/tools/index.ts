import type { ToolCtx, ToolDef, ToolRegistrar } from './types.js';
import { registerStatusTools } from './status.js';
import { registerMailTools } from './mail.js';
import { registerHandoffTools } from './handoff.js';

export type { ToolCtx, ToolDef, ToolResult, ToolRegistrar } from './types.js';

/** 固定装配三个 registrar：status / mail / handoff（共 8 个工具）；IM 归档见 packages/im-archive。 */
const REGISTRARS: ToolRegistrar[] = [
  registerStatusTools,
  registerMailTools,
  registerHandoffTools,
];

export function registerAllTools(ctx: ToolCtx): ToolDef[] {
  return REGISTRARS.flatMap((register) => register(ctx));
}
