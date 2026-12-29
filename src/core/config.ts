import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expandHome, resolveAppHome } from './paths.js';

export type MailProvider = 'gmail' | 'outlook' | 'imap' | 'm365';

/** 凭据只允许引用，不允许在 config.json 内联取值。 */
export type SecretRef =
  | { type: 'file'; path: string }
  | { type: 'env'; name: string };

/** 同步窗口与批量的默认常量（供后续步骤读取；配置缺省时由读取方使用）。 */
export const DEFAULT_SYNC_LOOKBACK_DAYS = 105;
export const DEFAULT_BATCH_SIZE = 20;
export const DEFAULT_BACKUP_LOOKBACK_DAYS = 60;
export const DEFAULT_PROPOSAL_TTL_HOURS = 24;
export const DEFAULT_ALLOWED_EXTENSIONS = [
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.pdf',
  '.md',
  '.txt',
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.bmp',
  '.webp',
  '.tif',
  '.tiff',
  '.heic',
] as const;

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

export interface WechatBackupPolicyConfig {
  /** 首次全量归档纳入最近多少天内修改的文件；0 表示不限；之后按首次归档基线只补新增或变化的文件。 */
  lookbackDays?: number;
  /** 允许的扩展名白名单（如 .pdf）。 */
  allowedExtensions?: string[];
}

export interface WechatConfig {
  sourceDirs: string[];
  layout: '3x' | '4x';
  backupPolicy?: WechatBackupPolicyConfig;
}

export interface QqBackupPolicyConfig {
  /** 首次全量归档纳入最近多少天内修改的文件；0 表示不限；之后按首次归档基线只补新增或变化的文件。 */
  lookbackDays?: number;
  /** 允许的扩展名白名单（如 .pdf）。 */
  allowedExtensions?: string[];
}

export interface QqConfig {
  sourceDirs: string[];
  backupPolicy?: QqBackupPolicyConfig;
  /** 额外的目录级排除名称（追加到 QQ 默认排除目录集合）。 */
  excludedDirs?: string[];
}

/**
 * @deprecated 已迁移到独立的记忆 server；保留仅为兼容旧 config.json 的加载与校验，行政助手不再读取。
 */
export interface MemoryConfig {
  maxLines?: number;
  maxBytes?: number;
  maxEntries?: number;
  proposalTtlHours?: number;
}

export interface AppConfig {
  /** 配置文件是否成功读取并通过校验；false 时其余字段为占位值，status() 报告未配置。 */
  configured: boolean;
  configPath: string;
  /** 未配置或校验失败的中文说明（不含任何配置取值）。 */
  error?: string;
  inboxProjectRoot: string;
  /**
   * @deprecated 已迁移到独立的记忆 server；保留为已废弃的可选字段，仅为兼容旧 config.json（校验仍接受），行政助手不再读取。
   */
  memoryProjectRoot?: string;
  /** 可选本地代理 URL（http / https / socks / socks4 / socks4a / socks5），账号级 proxy 可覆盖。 */
  proxy?: string;
  accounts: MailAccountConfig[];
  wechat: WechatConfig;
  qq: QqConfig;
  /**
   * @deprecated 已迁移到独立的记忆 server；保留为已废弃的可选字段（config.json 中可省略，旧配置仍可通过校验），行政助手不再读取。
   */
  memory: MemoryConfig;
}

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

/** 会出现明文凭据的键名（按完整键名匹配，避免误伤 path / name 等引用字段）。 */
const FORBIDDEN_INLINE_KEY =
  /^(?:password|passwd|pwd|secret|client_?secret|token|access_?token|refresh_?token|id_?token|api_?key|auth_?code|authorization_?code|session_?key|session_?token|bw_?session|授权码|密码|会话密钥)$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new ConfigValidationError(message);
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

/** 返回第一个疑似内联凭据字段的路径（只返回键名路径，不返回值）。 */
function findInlineSecret(value: unknown, trail: string[]): string | null {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const found = findInlineSecret(value[i], [...trail, String(i)]);
      if (found) return found;
    }
    return null;
  }
  if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      const next = [...trail, key];
      if (FORBIDDEN_INLINE_KEY.test(key)) return next.join('.');
      const found = findInlineSecret(child, next);
      if (found) return found;
    }
  }
  return null;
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

function validateStringArray(raw: unknown, where: string): string[] {
  if (!Array.isArray(raw)) fail(`${where} 必须是字符串数组`);
  return raw.map((item, index) => {
    if (typeof item !== 'string' || item.trim() === '') fail(`${where}[${index}] 必须是非空字符串`);
    return item.trim();
  });
}

/** 校验可选的 qq 段：缺省时为 { sourceDirs: [] }，不影响旧 config.json。 */
function validateQqConfig(raw: unknown): QqConfig {
  if (raw === undefined) return { sourceDirs: [] };
  if (!isRecord(raw)) fail('字段 "qq" 必须是对象');
  const sourceDirs =
    raw.sourceDirs === undefined ? [] : validateStringArray(raw.sourceDirs, 'qq.sourceDirs');
  let backupPolicy: QqBackupPolicyConfig | undefined;
  if (raw.backupPolicy !== undefined) {
    const bpRaw = raw.backupPolicy;
    if (!isRecord(bpRaw)) fail('字段 "qq.backupPolicy" 必须是对象');
    const policy: QqBackupPolicyConfig = {};
    if (bpRaw.lookbackDays !== undefined) {
      const value = bpRaw.lookbackDays;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        fail('qq.backupPolicy.lookbackDays 必须是大于等于 0 的整数（0 表示不限）');
      }
      policy.lookbackDays = value;
    }
    if (bpRaw.allowedExtensions !== undefined) {
      if (!Array.isArray(bpRaw.allowedExtensions) || bpRaw.allowedExtensions.length === 0) {
        fail('qq.backupPolicy.allowedExtensions 必须是非空字符串数组');
      }
      policy.allowedExtensions = bpRaw.allowedExtensions.map((item, idx) => {
        if (typeof item !== 'string' || !/^\.[A-Za-z0-9]+$/.test(item.trim())) {
          fail(`qq.backupPolicy.allowedExtensions[${idx}] 必须以点开头且后跟字母数字（如 .pdf）`);
        }
        return item.trim();
      });
    }
    backupPolicy = policy;
  }
  let excludedDirs: string[] | undefined;
  if (raw.excludedDirs !== undefined) {
    excludedDirs = validateStringArray(raw.excludedDirs, 'qq.excludedDirs');
  }
  return {
    sourceDirs,
    ...(backupPolicy !== undefined ? { backupPolicy } : {}),
    ...(excludedDirs !== undefined ? { excludedDirs } : {}),
  };
}

export interface ValidatedConfig {
  inboxProjectRoot: string;
  /** @deprecated 已迁移到独立的记忆 server；保留仅为兼容旧 config.json 的校验。 */
  memoryProjectRoot?: string;
  proxy?: string;
  accounts: MailAccountConfig[];
  wechat: WechatConfig;
  qq: QqConfig;
  /** @deprecated 已迁移到独立的记忆 server；保留仅为兼容旧 config.json 的校验。 */
  memory: MemoryConfig;
}

/** 生效代理：账号级 proxy 优先，否则用顶层 proxy；都未配置返回 undefined。 */
export function resolveAccountProxy(account: MailAccountConfig, appProxy?: string): string | undefined {
  const own = (account as Record<string, unknown>).proxy;
  if (typeof own === 'string' && own.trim() !== '') return own.trim();
  return typeof appProxy === 'string' && appProxy.trim() !== '' ? appProxy.trim() : undefined;
}

export function validateConfig(raw: unknown): ValidatedConfig {
  if (!isRecord(raw)) fail('配置文件根节点必须是 JSON 对象');

  const inlineKey = findInlineSecret(raw, []);
  if (inlineKey) {
    fail(
      `配置字段 "${inlineKey}" 疑似内联凭据；禁止在 config.json 中内联密码 / token / 授权码 / 密钥，请改用账号的 secretRef（file 或 env 引用）`,
    );
  }

  const inboxProjectRootRaw = raw.inboxProjectRoot;
  if (typeof inboxProjectRootRaw !== 'string' || inboxProjectRootRaw.trim() === '') {
    fail('必填字段 "inboxProjectRoot" 缺失或不是非空字符串');
  }
  const inboxProjectRoot = inboxProjectRootRaw.trim();
  let memoryProjectRoot: string | undefined;
  if (raw.memoryProjectRoot !== undefined) {
    if (typeof raw.memoryProjectRoot !== 'string' || raw.memoryProjectRoot.trim() === '') {
      fail('字段 "memoryProjectRoot" 必须是非空字符串');
    }
    memoryProjectRoot = raw.memoryProjectRoot.trim();
  }
  const proxy = raw.proxy !== undefined ? validateProxy(raw.proxy, 'proxy') : undefined;
  const accountsRaw = raw.accounts;
  if (!Array.isArray(accountsRaw)) fail('必填字段 "accounts" 缺失或不是数组');
  const seenIds = new Set<string>();
  const accounts = accountsRaw.map((item, index) => validateAccount(item, index, seenIds));

  if (raw.wechat === undefined) fail('必填字段 "wechat" 缺失');
  const wechatRaw = raw.wechat;
  if (!isRecord(wechatRaw)) fail('字段 "wechat" 必须是对象');
  if (wechatRaw.sourceDirs === undefined) fail('必填字段 "wechat.sourceDirs" 缺失');
  const sourceDirs = validateStringArray(wechatRaw.sourceDirs, 'wechat.sourceDirs');
  const layoutRaw = wechatRaw.layout;
  if (layoutRaw !== '3x' && layoutRaw !== '4x') {
    fail('必填字段 "wechat.layout" 必须是 "3x" 或 "4x"');
  }
  const layout: '3x' | '4x' = layoutRaw;

  let backupPolicy: WechatBackupPolicyConfig | undefined;
  if (wechatRaw.backupPolicy !== undefined) {
    const bpRaw = wechatRaw.backupPolicy;
    if (!isRecord(bpRaw)) fail('字段 "wechat.backupPolicy" 必须是对象');
    const policy: WechatBackupPolicyConfig = {};
    if (bpRaw.lookbackDays !== undefined) {
      const value = bpRaw.lookbackDays;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        fail('wechat.backupPolicy.lookbackDays 必须是大于等于 0 的整数（0 表示不限）');
      }
      policy.lookbackDays = value;
    }
    if (bpRaw.allowedExtensions !== undefined) {
      if (!Array.isArray(bpRaw.allowedExtensions) || bpRaw.allowedExtensions.length === 0) {
        fail('wechat.backupPolicy.allowedExtensions 必须是非空字符串数组');
      }
      policy.allowedExtensions = bpRaw.allowedExtensions.map((item, idx) => {
        if (typeof item !== 'string' || !/^\.[A-Za-z0-9]+$/.test(item.trim())) {
          fail(`wechat.backupPolicy.allowedExtensions[${idx}] 必须以点开头且后跟字母数字（如 .pdf）`);
        }
        return item.trim();
      });
    }
    backupPolicy = policy;
  }

  const qq = validateQqConfig(raw.qq);

  const memory: MemoryConfig = {};
  if (raw.memory !== undefined) {
    const memoryRaw = raw.memory;
    if (!isRecord(memoryRaw)) fail('字段 "memory" 必须是对象');
    for (const key of ['maxLines', 'maxBytes', 'maxEntries'] as const) {
      const value = memoryRaw[key];
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
        fail(`memory.${key} 必须是正数`);
      }
      if (typeof value === 'number') memory[key] = value;
    }
    if (memoryRaw.proposalTtlHours !== undefined) {
      const value = memoryRaw.proposalTtlHours;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.5 || value > 720) {
        fail('memory.proposalTtlHours 必须是 0.5–720 的数');
      }
      memory.proposalTtlHours = value;
    }
  }

  return {
    inboxProjectRoot,
    ...(memoryProjectRoot !== undefined ? { memoryProjectRoot } : {}),
    ...(proxy !== undefined ? { proxy } : {}),
    accounts,
    wechat: { sourceDirs, layout, ...(backupPolicy !== undefined ? { backupPolicy } : {}) },
    qq,
    memory,
  };
}

export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.AA_CONFIG?.trim();
  if (raw) return expandHome(raw);
  return join(resolveAppHome(env), 'config.json');
}

function emptyConfig(configPath: string, error: string): AppConfig {
  return {
    configured: false,
    configPath,
    error,
    inboxProjectRoot: '',
    accounts: [],
    wechat: { sourceDirs: [], layout: '3x' },
    qq: { sourceDirs: [] },
    memory: {},
  };
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * 读取配置：永不抛出。文件缺失 / 非法 JSON / 校验失败都返回 configured=false 的占位配置，
 * 由 status() 给出中文提示；错误信息不包含任何凭据取值。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const configPath = resolveConfigPath(env);
  let text: string;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return emptyConfig(
        configPath,
        `未配置：找不到配置文件 ${configPath}（请创建该文件，或通过 AA_CONFIG 指向配置文件）`,
      );
    }
    return emptyConfig(configPath, `未配置：无法读取配置文件 ${configPath}（${code ?? '读取失败'}）`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(text));
  } catch {
    return emptyConfig(configPath, `配置文件不是合法 JSON：${configPath}`);
  }

  try {
    const validated = validateConfig(parsed);
    return { configured: true, configPath, ...validated };
  } catch (err) {
    return emptyConfig(configPath, err instanceof Error ? err.message : '配置校验失败');
  }
}
