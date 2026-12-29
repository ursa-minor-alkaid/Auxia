import { createGuard as createSharedGuard } from '../shared/guard.js';
import type { Audit } from '../shared/audit.js';
import type { Guard } from '../shared/guard.js';

export { isUnattendedEnv, redact, UnattendedDeniedError } from '../shared/guard.js';
export type { ToolTextResult } from '../shared/guard.js';
export type { Guard };

/** 无人值守上下文内由工具侧本地拒绝的工具名单（精确名 + 前缀），由调用方按 server 注入。 */
export interface UnattendedDenyPolicy {
  exact?: readonly string[];
  prefixes?: readonly string[];
}

/** 判断工具名是否命中拒绝策略。 */
export function isDeniedByPolicy(toolName: string, policy: UnattendedDenyPolicy): boolean {
  const exact = policy.exact ?? [];
  const prefixes = policy.prefixes ?? [];
  return exact.includes(toolName) || prefixes.some((prefix) => toolName.startsWith(prefix));
}

export interface AdminGuardOptions {
  audit: Audit;
  env?: NodeJS.ProcessEnv;
  /** 无人值守上下文内拒绝的工具名单；由调用方（各 server）注入。 */
  deny: UnattendedDenyPolicy | ((toolName: string) => boolean);
  /** 审计写入失败时写 stderr 的前缀；由调用方注入。 */
  logPrefix: string;
}

/** 基于 packages/shared/guard.ts 的工厂：拒绝名单与日志前缀均由调用方注入。 */
export function createGuard(options: AdminGuardOptions): Guard {
  const deny = options.deny;
  const isDeniedTool =
    typeof deny === 'function' ? deny : (toolName: string) => isDeniedByPolicy(toolName, deny);
  return createSharedGuard({
    audit: options.audit,
    env: options.env,
    isDeniedTool,
    logPrefix: options.logPrefix,
  });
}
