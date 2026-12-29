import { isAbsolute, join, resolve, sep } from 'node:path';
import { loadConfigForDomains as loadDomainConfigs } from '../../packages/admin-shared/config-file.js';
import type { LoadedDomainConfigs } from '../../packages/admin-shared/config-file.js';
import { expandHome, resolveAppHome } from '../../packages/admin-shared/paths.js';
import {
  fail,
  isRecord,
  validateConfigRoot,
  validateDeprecatedMemoryConfig,
  validateDeprecatedMemoryRoot,
  validateImDomainRecord,
  validateNonEmptyString,
} from '../../packages/admin-shared/validate.js';
import type {
  ConfigDomain,
  ImDomainConfig,
  MemoryConfig,
} from '../../packages/admin-shared/validate.js';

export { ConfigValidationError, DEFAULT_ALLOWED_EXTENSIONS, DEFAULT_BACKUP_LOOKBACK_DAYS, validateImDomain } from '../../packages/admin-shared/validate.js';
export { resolveConfigPath } from '../../packages/admin-shared/config-file.js';
export type {
  ImDomainConfig,
  MemoryConfig,
  QqBackupPolicyConfig,
  QqConfig,
  WechatBackupPolicyConfig,
  WechatConfig,
} from '../../packages/admin-shared/validate.js';

export type MailProvider = 'gmail' | 'outlook' | 'imap' | 'm365';

/** 凭据只允许引用，不允许在 config.json 内联取值。 */
export type SecretRef =
  | { type: 'file'; path: string }
  | { type: 'env'; name: string };

/** 同步窗口与批量的默认常量（供后续步骤读取；配置缺省时由读取方使用）。 */
export const DEFAULT_SYNC_LOOKBACK_DAYS = 105;
export const DEFAULT_BATCH_SIZE = 20;
export const DEFAULT_PROPOSAL_TTL_HOURS = 24;

export interface ImapConfig {
  host: string;
  port: number;
  secure?: boolean;
  user?: string;
}

export interface MailSyncConfig {
  /** 首次全量 / 游标失效回退的时间窗口天数；0 表示全量。 */
  lookbackDays?: number;
  since?: string;
  until?: string;
  maxAttachmentMB?: number;
  batchSize?: number;
}

export interface MailRateLimitConfig {
  minIntervalMs?: number;
  maxIntervalMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  maxRetries?: number;
}

export interface MailAccountConfig {
  id: string;
  provider: MailProvider;
  secretRef?: SecretRef;
  address?: string;
  displayName?: string;
  imap?: ImapConfig;
  sync?: MailSyncConfig;
  rateLimit?: MailRateLimitConfig;
  [key: string]: unknown;
}

/** 邮箱 server 配置：只含邮箱域字段，wechat / qq 段缺失或非法不影响邮箱 server。 */
export interface AppConfig extends MailDomainConfig {
  /** 配置文件是否成功读取并通过校验；false 时其余字段为占位值，status() 报告未配置。 */
  configured: boolean;
  configPath: string;
  /** 未配置或校验失败的中文说明（不含任何配置取值）。 */
  error?: string;
  /**
   * @deprecated 已迁移到独立的记忆 server；保留为已废弃的可选字段（config.json 中可省略，旧配置仍可通过校验），行政助手不再读取。
   */
  memory: MemoryConfig;
}

/** 校验 YYYY-MM-DD 且为真实存在的日期（如拒绝 2026-02-30）。 */
function isValidDateOnly(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
  return day <= maxDays;
}

function validateSecretRef(raw: unknown, where: string): SecretRef {
  if (!isRecord(raw)) fail(`${where} 必须是对象（type 为 "file" 或 "env"）`);
  if (raw.type === 'file') {
    if (typeof raw.path !== 'string' || raw.path.trim() === '') {
      fail(`${where}.path 缺失或为空（type="file" 时必须给出凭据文件路径）`);
    }
    return { type: 'file', path: raw.path.trim() };
  }
  if (raw.type === 'env') {
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      fail(`${where}.name 缺失或不是合法的环境变量名（type="env" 时必须给出环境变量名，如 AA_QQ_MAIL_AUTH）`);
    }
    return { type: 'env', name };
  }
  return fail(`${where}.type 必须是 "file" 或 "env"`);
}

/** 代理 URL 支持的协议（与 imapflow / 本地代理 NetworkClient 实现一致）。 */
const PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks:', 'socks4:', 'socks4a:', 'socks5:']);

/**
 * 校验代理 URL。只允许无认证的本地代理：明文用户名 / 密码不得进入配置与模型上下文，
 * 错误信息只给字段位置与原因，不回显代理取值。
 */
function validateProxy(raw: unknown, where: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    fail(`${where} 必须是非空字符串（如 http://127.0.0.1:7890）`);
  }
  const value = raw.trim();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail(`${where} 不是合法 URL（应形如 http://127.0.0.1:7890）`);
  }
  if (!PROXY_PROTOCOLS.has(url.protocol)) {
    fail(`${where} 的协议不支持（仅支持 http / https / socks / socks4 / socks4a / socks5）`);
  }
  if (url.hostname === '') {
    fail(`${where} 缺少代理主机名`);
  }
  if (url.username !== '' || url.password !== '') {
    fail(`${where} 不允许包含用户名或密码（明文凭据不得写入配置，请使用无需认证的本地代理）`);
  }
  return value;
}

function validateAccount(raw: unknown, index: number, seenIds: Set<string>): MailAccountConfig {
  const where = `accounts[${index}]`;
  if (!isRecord(raw)) fail(`${where} 必须是对象`);
  const idRaw = raw.id;
  if (typeof idRaw !== 'string' || idRaw.trim() === '') fail(`${where}.id 缺失或为空`);
  const id = idRaw.trim();
  // 报错只指出位置，不回显取值：配置校验的失败原因会经 status() 的 reload_error 报告出来。
  if (seenIds.has(id)) fail(`${where}.id 与前面某个账号的 id 重复`);
  seenIds.add(id);

  const providerRaw = raw.provider;
  if (providerRaw !== 'gmail' && providerRaw !== 'outlook' && providerRaw !== 'imap' && providerRaw !== 'm365') {
    fail(`${where}.provider 必须是 "gmail" / "outlook" / "imap" / "m365" 之一`);
  }
  const provider: MailProvider = providerRaw;

  const account = { ...raw } as Record<string, unknown>;
  account.id = id;
  account.provider = provider;
  if (raw.secretRef !== undefined) {
    account.secretRef = validateSecretRef(raw.secretRef, `${where}.secretRef`);
  }
  if (raw.address !== undefined && typeof raw.address !== 'string') {
    fail(`${where}.address 必须是字符串`);
  }
  if (provider === 'm365' && (typeof raw.address !== 'string' || raw.address.trim() === '')) {
    fail(`${where}.address 缺失或为空（m365 账号必须提供 address 作为 IMAP 登录名）`);
  }
  if (raw.displayName !== undefined && typeof raw.displayName !== 'string') {
    fail(`${where}.displayName 必须是字符串`);
  }
  if (raw.proxy !== undefined) {
    account.proxy = validateProxy(raw.proxy, `${where}.proxy`);
  }
  if (raw.imap !== undefined) {
    const imapRaw = raw.imap;
    if (!isRecord(imapRaw)) fail(`${where}.imap 必须是对象`);
    const hostRaw = imapRaw.host;
    if (typeof hostRaw !== 'string' || hostRaw.trim() === '') fail(`${where}.imap.host 缺失或为空`);
    const portRaw = imapRaw.port;
    if (typeof portRaw !== 'number' || !Number.isInteger(portRaw) || portRaw < 1 || portRaw > 65535) {
      fail(`${where}.imap.port 必须是 1–65535 的整数`);
    }
    const secureRaw = imapRaw.secure;
    if (secureRaw !== undefined && typeof secureRaw !== 'boolean') {
      fail(`${where}.imap.secure 必须是布尔值`);
    }
    const userRaw = imapRaw.user;
    if (userRaw !== undefined && typeof userRaw !== 'string') {
      fail(`${where}.imap.user 必须是字符串`);
    }
    const imap: ImapConfig = { host: hostRaw.trim(), port: portRaw };
    if (secureRaw !== undefined) imap.secure = secureRaw;
    if (userRaw !== undefined) imap.user = userRaw;
    account.imap = imap;
  }
  if (raw.sync !== undefined) {
    const syncRaw = raw.sync;
    if (!isRecord(syncRaw)) fail(`${where}.sync 必须是对象`);
    const sync: MailSyncConfig = {};
    if (syncRaw.lookbackDays !== undefined) {
      const value = syncRaw.lookbackDays;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        fail(`${where}.sync.lookbackDays 必须是大于等于 0 的整数（0 表示全量）`);
      }
      sync.lookbackDays = value;
    }
    for (const key of ['since', 'until'] as const) {
      const value = syncRaw[key];
      if (value === undefined) continue;
      if (typeof value !== 'string' || !isValidDateOnly(value.trim())) {
        fail(`${where}.sync.${key} 必须是合法日期（YYYY-MM-DD）`);
      }
      sync[key] = value.trim();
    }
    if (syncRaw.maxAttachmentMB !== undefined) {
      const value = syncRaw.maxAttachmentMB;
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        fail(`${where}.sync.maxAttachmentMB 必须是大于 0 的数`);
      }
      sync.maxAttachmentMB = value;
    }
    if (syncRaw.batchSize !== undefined) {
      const value = syncRaw.batchSize;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100) {
        fail(`${where}.sync.batchSize 必须是 1–100 的整数`);
      }
      sync.batchSize = value;
    }
    account.sync = sync;
  }
  if (raw.rateLimit !== undefined) {
    const rateRaw = raw.rateLimit;
    if (!isRecord(rateRaw)) fail(`${where}.rateLimit 必须是对象`);
    const rateLimit: MailRateLimitConfig = {};
    for (const key of ['minIntervalMs', 'maxIntervalMs', 'backoffBaseMs', 'backoffMaxMs'] as const) {
      const value = rateRaw[key];
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        fail(`${where}.rateLimit.${key} 必须是大于等于 0 的有限数`);
      }
      rateLimit[key] = value;
    }
    if (
      rateLimit.minIntervalMs !== undefined &&
      rateLimit.maxIntervalMs !== undefined &&
      rateLimit.maxIntervalMs < rateLimit.minIntervalMs
    ) {
      fail(`${where}.rateLimit.maxIntervalMs 不得小于 minIntervalMs`);
    }
    if (
      rateLimit.backoffBaseMs !== undefined &&
      rateLimit.backoffMaxMs !== undefined &&
      rateLimit.backoffMaxMs < rateLimit.backoffBaseMs
    ) {
      fail(`${where}.rateLimit.backoffMaxMs 不得小于 backoffBaseMs`);
    }
    if (rateRaw.maxRetries !== undefined) {
      const value = rateRaw.maxRetries;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 10) {
        fail(`${where}.rateLimit.maxRetries 必须是 0–10 的整数`);
      }
      rateLimit.maxRetries = value;
    }
    account.rateLimit = rateLimit;
  }
  return account as unknown as MailAccountConfig;
}

/** 邮箱域配置：inboxProjectRoot + 可选邮件全局归档根 + accounts + 顶层 proxy + 账号级字段。 */
export interface MailDomainConfig {
  inboxProjectRoot: string;
  /** 邮件全局归档根（绝对路径）：配置后邮件归档写到 <mailArchiveRoot>/mail；未配置时只读工具回退旧项目内根。 */
  mailArchiveRoot?: string;
  /** @deprecated 已迁移到独立的记忆 server；保留仅为兼容旧 config.json 的校验。 */
  memoryProjectRoot?: string;
  proxy?: string;
  accounts: MailAccountConfig[];
}

export interface ValidatedConfig extends MailDomainConfig, ImDomainConfig {
  /** @deprecated 已迁移到独立的 memory server；保留仅为兼容旧 config.json 的校验。 */
  memory: MemoryConfig;
}

/** 生效代理：账号级 proxy 优先，否则用顶层 proxy；都未配置返回 undefined。 */
export function resolveAccountProxy(account: MailAccountConfig, appProxy?: string): string | undefined {
  const own = (account as Record<string, unknown>).proxy;
  if (typeof own === 'string' && own.trim() !== '') return own.trim();
  return typeof appProxy === 'string' && appProxy.trim() !== '' ? appProxy.trim() : undefined;
}

/** 规范化路径用于包含关系比较（Windows 下忽略大小写）。 */
function normalizeComparePath(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

/** target 等于 root 或位于 root 之内。 */
function isSameOrInsidePath(target: string, root: string): boolean {
  const t = normalizeComparePath(resolve(target));
  const r = normalizeComparePath(resolve(root));
  const prefix = r.endsWith(sep) ? r : `${r}${sep}`;
  return t === r || t.startsWith(prefix);
}

export interface MailArchiveRootContext {
  /** 配置根对象（用于把 inboxProjectRoot 下的 wechat/raw、qq/raw 与 wechat/qq sourceDirs 当禁止目录） */
  configRoot?: Record<string, unknown> | null;
  /** 额外的禁止目录（如运行时 home.tokens、归档根下的 wechat/qq raw 目录） */
  extraForbidden?: readonly string[];
  /** 解析 app home 用的环境（默认 process.env） */
  env?: NodeJS.ProcessEnv;
}

/**
 * 校验邮件全局归档根（或 archiveDir 入参）：必须是非空绝对路径，且不得指向或位于微信 / QQ 源目录、
 * wechat/raw、qq/raw 或 app home 的 tokens 目录内。错误信息只给字段位置与原因，不回显取值。
 */
export function validateMailArchiveRoot(
  raw: unknown,
  where: string,
  context: MailArchiveRootContext = {},
): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    fail(`${where} 必须是非空字符串（绝对路径）`);
  }
  const trimmed = raw.trim();
  const expanded =
    trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\') ? expandHome(trimmed) : trimmed;
  // 只有 ~ 开头的路径允许展开；相对路径（含 ./、../、盘符相对）一律拒绝。
  if (!isAbsolute(expanded)) fail(`${where} 必须是绝对路径`);
  const target = resolve(expanded);
  const env = context.env ?? process.env;
  const forbidden: string[] = [join(resolveAppHome(env), 'tokens')];
  const rootCfg = context.configRoot;
  if (isRecord(rootCfg)) {
    const inbox = rootCfg.inboxProjectRoot;
    if (typeof inbox === 'string' && inbox.trim() !== '') {
      const archiveRoot = join(expandHome(inbox.trim()), 'resources', '文档汇总');
      forbidden.push(join(archiveRoot, 'wechat', 'raw'), join(archiveRoot, 'qq', 'raw'));
    }
    for (const key of ['wechat', 'qq'] as const) {
      const section = rootCfg[key];
      if (!isRecord(section) || !Array.isArray(section.sourceDirs)) continue;
      for (const item of section.sourceDirs) {
        if (typeof item === 'string' && item.trim() !== '') forbidden.push(expandHome(item.trim()));
      }
    }
  }
  for (const extra of context.extraForbidden ?? []) {
    if (extra.trim() !== '') forbidden.push(expandHome(extra.trim()));
  }
  for (const dir of forbidden) {
    if (isSameOrInsidePath(target, dir)) {
      fail(`${where} 不能指向或位于微信 / QQ 源目录、wechat/raw、qq/raw 或凭据 tokens 目录内`);
    }
  }
  return target;
}

/** 邮箱域校验：inboxProjectRoot、可选 mailArchiveRoot、废弃 memoryProjectRoot、顶层 proxy、accounts。 */
function validateMailDomainRecord(raw: Record<string, unknown>): MailDomainConfig {
  const inboxProjectRoot = validateNonEmptyString(
    raw.inboxProjectRoot,
    '必填字段 "inboxProjectRoot" 缺失或不是非空字符串',
  );
  const mailArchiveRoot =
    raw.mailArchiveRoot !== undefined
      ? validateMailArchiveRoot(raw.mailArchiveRoot, 'mailArchiveRoot', { configRoot: raw })
      : undefined;
  const memoryProjectRoot = validateDeprecatedMemoryRoot(raw);
  const proxy = raw.proxy !== undefined ? validateProxy(raw.proxy, 'proxy') : undefined;
  const accountsRaw = raw.accounts;
  if (!Array.isArray(accountsRaw)) fail('必填字段 "accounts" 缺失或不是数组');
  const seenIds = new Set<string>();
  const accounts = accountsRaw.map((item, index) => validateAccount(item, index, seenIds));
  return {
    inboxProjectRoot,
    ...(mailArchiveRoot !== undefined ? { mailArchiveRoot } : {}),
    ...(memoryProjectRoot !== undefined ? { memoryProjectRoot } : {}),
    ...(proxy !== undefined ? { proxy } : {}),
    accounts,
  };
}

/** 校验邮箱域配置（供按域拆分的 server 单独调用）。 */
export function validateMailDomain(raw: unknown): MailDomainConfig {
  return validateMailDomainRecord(validateConfigRoot(raw));
}

/** 合并 server / 测试使用的完整校验：同时校验邮箱域与 IM 域。 */
export function validateConfig(raw: unknown): ValidatedConfig {
  const root = validateConfigRoot(raw);
  const mail = validateMailDomainRecord(root);
  const im = validateImDomainRecord(root);
  const memory = validateDeprecatedMemoryConfig(root);
  return { ...mail, ...im, memory };
}

function emptyConfig(configPath: string, error: string): AppConfig {
  return {
    configured: false,
    configPath,
    error,
    inboxProjectRoot: '',
    accounts: [],
    memory: {},
  };
}

export type { ConfigDomain };
export type LoadedDomainConfig = LoadedDomainConfigs<MailDomainConfig, ImDomainConfig>;

/** 按域组合加载配置：永不抛出；只校验所选域（邮箱 server 只用 ['mail']）。 */
export function loadConfigForDomains(
  env: NodeJS.ProcessEnv = process.env,
  domains: readonly ConfigDomain[] = ['mail', 'im'],
): LoadedDomainConfig {
  return loadDomainConfigs(env, domains, {
    mail: validateMailDomainRecord,
    im: validateImDomainRecord,
  });
}

/**
 * 读取邮箱 server 配置：永不抛出。文件缺失 / 非法 JSON / 邮箱域校验失败都返回 configured=false 的占位配置，
 * 由 status() 给出中文提示；错误信息不包含任何凭据取值。wechat / qq 段缺失或非法不影响邮箱 server。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const loaded = loadConfigForDomains(env, ['mail']);
  const mail = loaded.mail;
  if (!loaded.configured || !mail) {
    return emptyConfig(loaded.configPath, loaded.error ?? '配置校验失败');
  }
  return {
    configured: true,
    configPath: loaded.configPath,
    ...mail,
    memory: loaded.memory,
  };
}
