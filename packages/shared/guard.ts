import type { Audit } from './audit.js';

export interface ToolTextResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  /** 与 SDK v2 CallToolResult（loose object）结构兼容。 */
  [key: string]: unknown;
}

const FALSE_FLAGS = new Set(['0', 'false', 'no', 'off']);

/** AA_UNATTENDED 非空且非 0/false/no/off 时视为无人值守上下文。 */
export function isUnattendedEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.AA_UNATTENDED;
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '') return false;
  return !FALSE_FLAGS.has(normalized);
}

export class UnattendedDeniedError extends Error {
  constructor(toolName: string) {
    super(`无人值守上下文禁止调用工具：${toolName}`);
    this.name = 'UnattendedDeniedError';
  }
}

const SENSITIVE_KEY =
  'password|passwd|pwd|client_secret|clientSecret|refresh_token|refreshToken|access_token|accessToken|id_token|idToken|token|api_key|apiKey|apikey|secret|authCode|auth_code|authorization_code|授权码|密码|会话密钥|session_key|sessionKey|BW_SESSION';

// 注意：SENSITIVE_KEY 是 | 分隔的备选项，必须放进非捕获组后再接后缀，
// 否则 \s*[:=：] 只会绑定到最后一个备选项，其他键名（如 tokenHealth / api_key）会被误伤或漏遮。
const QUOTED_ASSIGN_RE = new RegExp(`((?:${SENSITIVE_KEY})\\s*["']?\\s*[:=：]\\s*["'])([^"']*)(["'])`, 'gi');
const ASSIGN_RE = new RegExp(`((?:${SENSITIVE_KEY})\\s*["']?\\s*[:=：]\\s*["']?)([^\\s"'&,;}]+)`, 'gi');

/**
 * 统一脱敏：用于错误信息、日志、审计 detail、工具输出。
 * 宁可多遮，确保明文凭据不会经由任何文本出口进入模型上下文。
 * 覆盖：URL 内嵌凭据、Authorization 头、Bearer 令牌、敏感键赋值、
 * UUID、长 hex/base64 串、16 位字母数字串（QQ 邮箱授权码形态）。
 */
export function redact(input: unknown): string {
  let text = typeof input === 'string' ? input : input === undefined || input === null ? '' : String(input);
  if (text === '') return '';

  // URL 内嵌凭据：scheme://user:pass@host
  text = text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@');
  // Authorization 头
  text = text.replace(
    /(Authorization\s*["']?\s*[:=：]\s*["']?)(?:(?:Bearer|Basic|Digest|Token)\s+)?[^\s"',;]+/gi,
    '$1[REDACTED]',
  );
  // Bearer 令牌
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  // 带引号 / 可能含空格的敏感赋值
  text = text.replace(QUOTED_ASSIGN_RE, '$1[REDACTED]$3');
  // 普通敏感赋值：key=value / key: value
  text = text.replace(ASSIGN_RE, '$1[REDACTED]');
  // UUID
  text = text.replace(
    /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g,
    '[REDACTED]',
  );
  // 长 hex / base64 串与 16 位字母数字串（QQ 邮箱授权码形态）
  text = text.replace(/[A-Za-z0-9+/=_-]{16,}/g, (token) => {
    if (/^[0-9a-fA-F]{32,}$/.test(token)) return '[REDACTED]';
    // 16 位串只在“数字+字母混合”或“全小写字母”（QQ 邮箱授权码形态）时遮盖，
    // 避免误伤 inboxProjectRoot 这类恰好 16 位的驼峰标识符。
    if (/^[A-Za-z0-9]{16}$/.test(token) && (/[0-9]/.test(token) || /^[a-z]+$/.test(token))) {
      return '[REDACTED]';
    }
    if (token.length >= 40 && /[0-9]/.test(token) && /[A-Za-z]/.test(token)) return '[REDACTED]';
    return token;
  });

  return text;
}

export interface SharedGuardOptions {
  audit: Audit;
  env?: NodeJS.ProcessEnv;
  /**
   * 判定某工具名是否属于「无人值守上下文内必须由工具侧本地拒绝」的集合。
   * 缺省不拒绝任何工具；各 server 传入自己的策略。
   */
  isDeniedTool?: (toolName: string) => boolean;
  /** 审计写入失败时写 stderr 的前缀，便于区分是哪个 server。 */
  logPrefix?: string;
}

export class Guard {
  private readonly audit: Audit;
  private readonly env: NodeJS.ProcessEnv;
  private readonly isDeniedTool: (toolName: string) => boolean;
  private readonly logPrefix: string;

  constructor(options: SharedGuardOptions) {
    this.audit = options.audit;
    this.env = options.env ?? process.env;
    this.isDeniedTool = options.isDeniedTool ?? (() => false);
    this.logPrefix = options.logPrefix ?? '[shared]';
  }

  redact(input: unknown): string {
    return redact(input);
  }

  isUnattended(): boolean {
    return isUnattendedEnv(this.env);
  }

  /** 无人值守上下文内拒绝敏感工具：先写审计（脱敏后），再抛出 UnattendedDeniedError。 */
  denyIfUnattended(toolName: string): void {
    if (!this.isUnattended() || !this.isDeniedTool(toolName)) return;
    try {
      this.audit.record({
        action: toolName,
        target: 'unattended',
        result: 'denied',
        detail: '无人值守上下文内由工具侧本地拒绝',
      });
    } catch (err) {
      process.stderr.write(
        `${this.logPrefix} 审计写入失败：${redact(err instanceof Error ? err.message : err)}\n`,
      );
    }
    throw new UnattendedDeniedError(toolName);
  }

  /** 工具出口统一脱敏。 */
  sanitize(result: ToolTextResult): ToolTextResult {
    const sanitized: ToolTextResult = {
      content: result.content.map((item) => ({ type: 'text' as const, text: redact(item.text) })),
    };
    if (result.isError !== undefined) sanitized.isError = result.isError;
    return sanitized;
  }
}

export function createGuard(options: SharedGuardOptions): Guard {
  return new Guard(options);
}
