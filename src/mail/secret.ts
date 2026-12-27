// 凭据引用解析与 token 文件读写。
// 红线：任何函数都不返回值内容到错误信息 / 日志 / 审计；refresh_failed 标记沿用 status.ts 的约定
// （token 文件同级的 `<path>.refresh_failed` 文件，或 token JSON 内的 status 字段）。
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { MailAccountConfig, SecretRef } from '../core/config.js';
import { DEFAULT_BATCH_SIZE, resolveAccountProxy } from '../core/config.js';
import { expandHome } from '../core/paths.js';
import type { ToolCtx } from '../tools/types.js';
import { AuthConfigError, CredentialError } from './errors.js';
import type { MailOAuthConfig } from './types.js';

function expandRefPath(input: string): string {
  return expandHome(input.trim());
}

/** 读取纯文本凭据引用（如 Gmail client secret）。绝不把取值放进错误信息。 */
export function readSecretRef(ref: SecretRef | undefined, env: NodeJS.ProcessEnv = process.env): string {
  if (!ref || typeof ref !== 'object') throw new CredentialError('凭据缺失：未配置 secretRef');
  if (ref.type === 'env') {
    const name = typeof ref.name === 'string' ? ref.name.trim() : '';
    if (name === '') throw new CredentialError('凭据引用格式不正确：env 引用缺少 name');
    const value = env[name];
    if (typeof value !== 'string' || value.trim() === '') {
      throw new CredentialError(`凭据缺失：环境变量 ${name} 未设置或为空`);
    }
    return value.trim();
  }
  if (ref.type !== 'file' || typeof ref.path !== 'string' || ref.path.trim() === '') {
    throw new CredentialError('凭据引用格式不正确（type 必须为 file 或 env，且 file 需提供 path）');
  }
  const filePath = expandRefPath(ref.path);
  try {
    const text = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
    if (text === '') throw new CredentialError('凭据文件为空');
    return text;
  } catch (err) {
    if (err instanceof CredentialError) throw err;
    throw new CredentialError(`凭据文件无法读取（${(err as NodeJS.ErrnoException).code ?? '读取失败'}）`);
  }
}

/** 从凭据原始文本中提取授权码：纯文本原样返回；JSON 则按字段优先取非空字符串；取不到返回 null。 */
export function extractAuthCodeText(raw: string): string | null {
  const text = raw.replace(/^\uFEFF/, '').trim();
  if (text === '') return null;
  if (!text.startsWith('{')) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 不是 JSON 就按纯文本处理（例如授权码本身以花括号开头的情况极少）
    return text;
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    for (const key of ['authCode', 'authorizationCode', 'auth_code', 'password', 'value', 'pass']) {
      const candidate = obj[key];
      if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
    }
  }
  return null;
}

/** 不抛错版：从 secretRef 取出授权码文本并判定是否非空（供 status() 判定凭据健康）。 */
export type AuthCodeSafeResult =
  | { kind: 'ok'; code: string; raw: string }
  | { kind: 'invalid'; raw?: string }
  | { kind: 'missing' };

export function readAuthCodeSafe(account: MailAccountConfig, env: NodeJS.ProcessEnv = process.env): AuthCodeSafeResult {
  const ref = account.secretRef;
  if (!ref || typeof ref !== 'object') return { kind: 'missing' };
  if (ref.type === 'env') {
    const name = typeof ref.name === 'string' ? ref.name.trim() : '';
    if (name === '') return { kind: 'missing' };
    const value = env[name];
    if (typeof value !== 'string' || value.trim() === '') return { kind: 'missing' };
    const code = extractAuthCodeText(value);
    if (code === null) return { kind: 'invalid', raw: value };
    return { kind: 'ok', code, raw: value };
  }
  if (ref.type !== 'file' || typeof ref.path !== 'string' || ref.path.trim() === '') {
    return { kind: 'missing' };
  }
  const filePath = expandRefPath(ref.path);
  if (!existsSync(filePath)) return { kind: 'missing' };
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return { kind: 'invalid' };
  }
  const code = extractAuthCodeText(raw);
  if (code === null) return { kind: 'invalid', raw };
  return { kind: 'ok', code, raw };
}

/** 读取 IMAP 授权码：支持纯文本，或 JSON 中 authCode / authorizationCode / password / value 字段。 */
export function readAuthCode(account: MailAccountConfig, env: NodeJS.ProcessEnv = process.env): string {
  const raw = readSecretRef(account.secretRef, env);
  const code = extractAuthCodeText(raw);
  if (code === null) {
    throw new CredentialError('凭据文件格式不正确（未找到授权码字段）');
  }
  return code;
}

/** OAuth 账号的 token 文件路径：secretRef.file 优先，否则 ~/.admin-assistant/tokens/<account>.json。 */
export function resolveTokenPath(ctx: ToolCtx, account: MailAccountConfig): string {
  if (account.secretRef?.type === 'file') return expandRefPath(account.secretRef.path);
  return join(ctx.paths.home.tokens, `${account.id}.json`);
}

export function readTokenFile(tokenPath: string): Record<string, unknown> | null {
  if (!existsSync(tokenPath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(tokenPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function writeTokenFile(tokenPath: string, value: Record<string, unknown>): void {
  // 已知限制：两个进程同时写同一个凭据文件时可能丢失其中一方更新（未加文件锁，按最后写入生效）。
  mkdirSync(dirname(tokenPath), { recursive: true });
  const tmp = `${tokenPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, tokenPath);
}

export function markRefreshFailed(tokenPath: string): void {
  try {
    mkdirSync(dirname(tokenPath), { recursive: true });
    writeFileSync(
      `${tokenPath}.refresh_failed`,
      JSON.stringify({ status: 'refresh_failed', at: new Date().toISOString() }),
      { encoding: 'utf8', mode: 0o600 },
    );
  } catch {
    // 标记写入失败不覆盖原始刷新失败，调用方仍会显式报错
  }
}

export function clearRefreshFailed(tokenPath: string): void {
  try {
    if (existsSync(`${tokenPath}.refresh_failed`)) unlinkSync(`${tokenPath}.refresh_failed`);
  } catch {
    // 忽略
  }
}

function readOAuthConfig(account: MailAccountConfig): MailOAuthConfig {
  const raw = (account as Record<string, unknown>).oauth;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as MailOAuthConfig;
  return {};
}

function configuredOAuthClientId(oauth: MailOAuthConfig): string {
  return typeof oauth.clientId === 'string' && oauth.clientId.trim() !== '' ? oauth.clientId.trim() : '';
}

function pickClientId(oauth: MailOAuthConfig, tokenData: Record<string, unknown>): string {
  const configured = configuredOAuthClientId(oauth);
  if (configured !== '') return configured;
  return typeof tokenData.client_id === 'string' ? tokenData.client_id.trim() : '';
}

/** 读取账号配置里的 oauth.clientId（不含 token 文件回退，用于 CLI 提示配置不一致）。 */
export function readConfiguredOAuthClientId(account: MailAccountConfig): string {
  return configuredOAuthClientId(readOAuthConfig(account));
}

/** 读取账号已配置或已保存到 token 文件的 clientId；都没有时返回空字符串（不抛错）。 */
export function readConfiguredClientId(ctx: ToolCtx, account: MailAccountConfig): string {
  const oauth = readOAuthConfig(account);
  const tokenData = readTokenFile(resolveTokenPath(ctx, account)) ?? {};
  return pickClientId(oauth, tokenData);
}

/** 把 client_id 合并写入账号 token 文件（原子写、权限 0600；已有 JSON 对象时保留其它字段）。 */
export function saveOAuthClientId(tokenPath: string, clientId: string): void {
  const existing = readTokenFile(tokenPath);
  const next: Record<string, unknown> = existing ? { ...existing } : {};
  next.client_id = clientId;
  writeTokenFile(tokenPath, next);
}

export interface OAuthSettings {
  tokenPath: string;
  clientId: string;
  clientSecret: string;
  redirectPort: number | undefined;
  authority: string;
  /** 本地代理 URL（http / https / socks / socks4 / socks4a / socks5）；未配置时不走代理。 */
  proxy?: string;
}

/**
 * 解析 OAuth 客户端配置。clientId 可来自账号配置 `oauth.clientId` 或已有 token 文件（非密文）；
 * clientSecret 只能来自 `oauth.clientSecretRef` 或本地 token 文件，绝不从配置内联字段读取。
 */
export function resolveOAuthSettings(ctx: ToolCtx, account: MailAccountConfig): OAuthSettings {
  if (account.secretRef?.type === 'env') {
    throw new AuthConfigError(
      'OAuth 账号（gmail / outlook）的 secretRef 必须是 file 类型，指向 ~/.admin-assistant/tokens/<account>.json',
    );
  }
  const oauth = readOAuthConfig(account);
  const tokenPath = resolveTokenPath(ctx, account);
  const tokenData = readTokenFile(tokenPath) ?? {};

  const clientIdRaw = pickClientId(oauth, tokenData);
  if (clientIdRaw === '') {
    throw new AuthConfigError(
      '缺少 OAuth 客户端配置：请在账号配置中提供 oauth.clientId（Gmail 另需 oauth.clientSecretRef）',
    );
  }

  let clientSecret = '';
  if (oauth.clientSecretRef) {
    clientSecret = readSecretRef(oauth.clientSecretRef, process.env);
  } else if (typeof tokenData.client_secret === 'string') {
    clientSecret = tokenData.client_secret;
  }

  const proxy = resolveAccountProxy(account, ctx.config.proxy);
  return {
    tokenPath,
    clientId: clientIdRaw,
    clientSecret,
    redirectPort: typeof oauth.redirectPort === 'number' ? oauth.redirectPort : undefined,
    authority:
      typeof oauth.authority === 'string' && oauth.authority.trim() !== ''
        ? oauth.authority.trim()
        : 'https://login.microsoftonline.com/common',
    ...(proxy !== undefined ? { proxy } : {}),
  };
}

/** 默认节流 / 退避只针对 QQ 主机（避坑清单 B19：550 限频）。 */
const QQ_IMAP_HOST = 'imap.qq.com';

export interface RateLimitSettings {
  minIntervalMs: number;
  maxIntervalMs: number;
  maxRetries: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  batchSize: number;
}

export function readRateLimitConfig(account: MailAccountConfig): RateLimitSettings {
  const raw = (account as Record<string, unknown>).rateLimit;
  const cfg = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const num = (key: string, fallback: number): number => {
    const value = cfg[key];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  const hostRaw = account.imap?.host;
  // m365 默认主机是 Outlook 365，不按 QQ 主机加 1–3 秒节流。
  const fallbackHost = account.provider === 'm365' ? 'outlook.office365.com' : QQ_IMAP_HOST;
  const host = typeof hostRaw === 'string' && hostRaw.trim() !== '' ? hostRaw.trim().toLowerCase() : fallbackHost;
  const isQq = host === QQ_IMAP_HOST;
  const minIntervalMs = num('minIntervalMs', isQq ? 1_000 : 0);
  const maxIntervalMs = Math.max(minIntervalMs, num('maxIntervalMs', isQq ? 3_000 : 0));
  const backoffBaseMs = num('backoffBaseMs', isQq ? 60_000 : 1_000);
  const backoffMaxMs = Math.max(backoffBaseMs, num('backoffMaxMs', isQq ? 300_000 : 30_000));
  const maxRetriesRaw = cfg.maxRetries;
  const maxRetries =
    typeof maxRetriesRaw === 'number' && Number.isInteger(maxRetriesRaw) && maxRetriesRaw >= 0 ? maxRetriesRaw : 3;
  const batchRaw = account.sync?.batchSize;
  const batchSize =
    typeof batchRaw === 'number' && Number.isInteger(batchRaw) && batchRaw >= 1 ? batchRaw : DEFAULT_BATCH_SIZE;
  return { minIntervalMs, maxIntervalMs, maxRetries, backoffBaseMs, backoffMaxMs, batchSize };
}
