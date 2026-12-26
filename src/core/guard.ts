import type { Audit } from './audit.js';
import { createGuard as createSharedGuard } from '../../packages/shared/guard.js';
import type { Guard as SharedGuard } from '../../packages/shared/guard.js';

export { isUnattendedEnv, redact, UnattendedDeniedError } from '../../packages/shared/guard.js';
export type { ToolTextResult } from '../../packages/shared/guard.js';

export interface GuardOptions {
  audit: Audit;
  env?: NodeJS.ProcessEnv;
}

/**
 * 行政助手在无人值守上下文内由工具侧本地拒绝的工具清单（D15 / N10）。
 *
 * 理由：三家宿主（zcode / CodeBuddy IDE / WorkBuddy 桌面端）都没有真正的只读权限档
 * （见 docs/04-经验与避坑清单.md B11），宿主权限档不能作为无人值守边界的实现依据；
 * 边界必须由工具自身在本地拒绝，并写审计。
 *
 * 记忆 server 有自己的拒绝策略（见 packages/memory-mcp）。
 *
 * 注：memory_commit 暂时保留在本清单内，行政助手解耦（移除记忆工具）时一并删除。
 */
const UNATTENDED_DENY_EXACT = new Set(['memory_commit', 'browser_submit']);
const UNATTENDED_DENY_PREFIXES = ['login_'];

export function isDeniedUnattendedTool(toolName: string): boolean {
  return (
    UNATTENDED_DENY_EXACT.has(toolName) ||
    UNATTENDED_DENY_PREFIXES.some((prefix) => toolName.startsWith(prefix))
  );
}

export type Guard = SharedGuard;

export function createGuard(options: GuardOptions): Guard {
  return createSharedGuard({
    audit: options.audit,
    env: options.env,
    isDeniedTool: isDeniedUnattendedTool,
    logPrefix: '[admin-assistant]',
  });
}
