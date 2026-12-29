/**
 * 配置校验通用工具：由行政助手各域共享，供 admin-assistant / im-archive 两个 server 复用。
 * 记忆 server 保持独立，不得引用本模块。
 */

/** 会出现明文凭据的键名（按完整键名匹配，避免误伤 path / name 等引用字段）。 */
const FORBIDDEN_INLINE_KEY =
  /^(?:password|passwd|pwd|secret|client_?secret|token|access_?token|refresh_?token|id_?token|api_?key|auth_?code|authorization_?code|session_?key|session_?token|bw_?session|授权码|密码|会话密钥)$/i;

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

/** 配置校验失败统一抛 ConfigValidationError；消息只给字段位置与原因，不回显取值。 */
export function fail(message: string): never {
  throw new ConfigValidationError(message);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

/** 返回第一个疑似内联凭据字段的路径；没有则返回 null。 */
export function findInlineSecretKey(value: unknown): string | null {
  return findInlineSecret(value, []);
}

/** 校验配置文件根节点：必须是 JSON 对象，且全树不得出现内联凭据键。 */
export function validateConfigRoot(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) fail('配置文件根节点必须是 JSON 对象');
  const inlineKey = findInlineSecretKey(raw);
  if (inlineKey) {
    fail(
      `配置字段 "${inlineKey}" 疑似内联凭据；禁止在 config.json 中内联密码 / token / 授权码 / 密钥，请改用账号的 secretRef（file 或 env 引用）`,
    );
  }
  return raw;
}

/** 校验非空字符串并返回去空白后的值；失败时使用调用方给定的中文说明。 */
export function validateNonEmptyString(raw: unknown, message: string): string {
  if (typeof raw !== 'string') fail(message);
  const value = raw.trim();
  if (value === '') fail(message);
  return value;
}

/** 校验非空字符串数组（每项 trim 后非空）。 */
export function validateStringArray(raw: unknown, where: string): string[] {
  if (!Array.isArray(raw)) fail(`${where} 必须是字符串数组`);
  return raw.map((item, index) => {
    if (typeof item !== 'string' || item.trim() === '') fail(`${where}[${index}] 必须是非空字符串`);
    return item.trim();
  });
}

/** 校验大于等于 0 的整数；suffix 用于拼接「（0 表示…）」之类的说明。 */
export function validateNonNegativeInteger(raw: unknown, where: string, suffix = ''): number {
  if (typeof raw !== 'number') fail(`${where} 必须是大于等于 0 的整数${suffix}`);
  if (!Number.isInteger(raw) || raw < 0) fail(`${where} 必须是大于等于 0 的整数${suffix}`);
  return raw;
}

/** 校验扩展名白名单数组（非空，每项形如 .pdf）。 */
export function validateExtensionArray(raw: unknown, where: string): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    fail(`${where} 必须是非空字符串数组`);
  }
  return raw.map((item, idx) => {
    if (typeof item !== 'string' || !/^\.[A-Za-z0-9]+$/.test(item.trim())) {
      fail(`${where}[${idx}] 必须以点开头且后跟字母数字（如 .pdf）`);
    }
    return item.trim();
  });
}

/** 配置域：供 loadConfigForDomains 按域组合校验（邮箱 / IM 归档）。 */
export type ConfigDomain = 'mail' | 'im';

/** 首次完整归档缺省回溯天数；0 表示不限。 */
export const DEFAULT_BACKUP_LOOKBACK_DAYS = 60;

/** IM 归档允许的扩展名缺省白名单。 */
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

/** IM 域配置：inboxProjectRoot + wechat（必填）+ qq（可选）。 */
export interface ImDomainConfig {
  inboxProjectRoot: string;
  wechat: WechatConfig;
  qq: QqConfig;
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
      policy.lookbackDays = validateNonNegativeInteger(
        bpRaw.lookbackDays,
        'qq.backupPolicy.lookbackDays',
        '（0 表示不限）',
      );
    }
    if (bpRaw.allowedExtensions !== undefined) {
      policy.allowedExtensions = validateExtensionArray(
        bpRaw.allowedExtensions,
        'qq.backupPolicy.allowedExtensions',
      );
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

/** IM 域校验：inboxProjectRoot（必填）+ wechat（必填）+ qq（可选）。 */
export function validateImDomainRecord(raw: Record<string, unknown>): ImDomainConfig {
  const inboxProjectRoot = validateNonEmptyString(
    raw.inboxProjectRoot,
    '必填字段 "inboxProjectRoot" 缺失或不是非空字符串',
  );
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
      policy.lookbackDays = validateNonNegativeInteger(
        bpRaw.lookbackDays,
        'wechat.backupPolicy.lookbackDays',
        '（0 表示不限）',
      );
    }
    if (bpRaw.allowedExtensions !== undefined) {
      policy.allowedExtensions = validateExtensionArray(
        bpRaw.allowedExtensions,
        'wechat.backupPolicy.allowedExtensions',
      );
    }
    backupPolicy = policy;
  }

  const qq = validateQqConfig(raw.qq);
  return {
    inboxProjectRoot,
    wechat: { sourceDirs, layout, ...(backupPolicy !== undefined ? { backupPolicy } : {}) },
    qq,
  };
}

/** 校验 IM 域配置（供 im-archive server 单独调用）。 */
export function validateImDomain(raw: unknown): ImDomainConfig {
  return validateImDomainRecord(validateConfigRoot(raw));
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

/**
 * @deprecated 已迁移到独立的记忆 server；memoryProjectRoot 兼容校验只保留这一份。
 */
export function validateDeprecatedMemoryRoot(raw: Record<string, unknown>): string | undefined {
  const value = raw.memoryProjectRoot;
  if (value === undefined) return undefined;
  if (typeof value !== 'string') fail('字段 "memoryProjectRoot" 必须是非空字符串');
  const trimmed = value.trim();
  if (trimmed === '') fail('字段 "memoryProjectRoot" 必须是非空字符串');
  return trimmed;
}

/**
 * @deprecated 已迁移到独立的记忆 server；memory 兼容校验只保留这一份。
 */
export function validateDeprecatedMemoryConfig(raw: Record<string, unknown>): MemoryConfig {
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
  return memory;
}
