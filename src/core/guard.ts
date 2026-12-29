import { createGuard as createSharedAdminGuard, isDeniedByPolicy } from '../../packages/admin-shared/guard.js';
import type { Guard as SharedGuard, UnattendedDenyPolicy } from '../../packages/admin-shared/guard.js';
import type { Audit } from './audit.js';

export { isUnattendedEnv, redact, UnattendedDeniedError } from '../../packages/admin-shared/guard.js';
export type { ToolTextResult } from '../../packages/admin-shared/guard.js';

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
 */
export const MAIL_UNATTENDED_DENY_POLICY: UnattendedDenyPolicy = {
  // mail_sync 只在 archive 模式下由 handler 条件调用 denyIfUnattended（search 模式不受限）。
  exact: ['browser_submit', 'mail_auth', 'mail_sync'],
  prefixes: ['login_'],
};

export function isDeniedUnattendedTool(toolName: string): boolean {
  return isDeniedByPolicy(toolName, MAIL_UNATTENDED_DENY_POLICY);
}

export type Guard = SharedGuard;

export function createGuard(options: GuardOptions): Guard {
  return createSharedAdminGuard({
    audit: options.audit,
    env: options.env,
    deny: MAIL_UNATTENDED_DENY_POLICY,
    logPrefix: '[admin-assistant]',
  });
}
