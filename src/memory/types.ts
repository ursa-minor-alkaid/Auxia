// 记忆管理域：类型与常量。
// 三层结构（D9 / D23）：常驻索引层 INDEX.md（仅索引与指针，受硬上限约束）
// + 详情层 topics/*.md（每条一个文件，带 E3 四字段 frontmatter）
// + 原文库 sources/（只存指向 mail / wechat 归档路径的指针，不存原文）。

export const MEMORY_ENTRY_TYPES = ['偏好', '联系人', '常用站点', '办事 SOP', '索引指针'] as const;
export type MemoryEntryType = (typeof MEMORY_ENTRY_TYPES)[number];

export const MEMORY_SOURCE_TYPES = ['人工', '邮件', '微信', '网页'] as const;
export type MemorySourceType = (typeof MEMORY_SOURCE_TYPES)[number];

export type MemoryScope = 'global' | 'project';

export interface MemoryLimits {
  lines: number;
  bytes: number;
  entries: number;
}

/** 常驻索引层硬上限（D10 / E2 / E8）；config.memory 的 maxLines / maxBytes / maxEntries 可覆盖。 */
export const DEFAULT_MEMORY_LIMITS: MemoryLimits = {
  lines: 200,
  bytes: 25 * 1024,
  entries: 100,
};

/** 单条待审条目正文长度上限（自定阈值，防止把邮件 / 微信原文整段塞进记忆）。 */
export const MEMORY_CONTENT_MAX_CHARS = 400;

/** 单条标题长度上限（索引层每条只放 1–2 行）。 */
export const MEMORY_TITLE_MAX_CHARS = 80;

/** 待审条目在进程内存中的有效期（自定阈值）：过期后 memory_commit 必须拒绝。 */
export const MEMORY_PROPOSAL_TTL_MS = 30 * 60 * 1000;

/** 单次 memory_propose 最多提交的条目数。 */
export const MEMORY_PROPOSE_MAX_ITEMS = 20;

/** 条目的变更模式：新增（默认）/ 就地更新 / 删除；都必须先提议，经人工确认后提交。 */
export const MEMORY_ENTRY_MODES = ['add', 'update', 'delete'] as const;
export type MemoryEntryMode = (typeof MEMORY_ENTRY_MODES)[number];

/** 项目命名空间参数 project 的最大长度。 */
export const MEMORY_PROJECT_NAME_MAX_CHARS = 100;

/** 通过 E3 校验后的新增 / 更新条目（尚在待审阶段，未落盘）。 */
export interface NormalizedAddMemoryItem {
  mode: 'add' | 'update';
  title: string;
  content: string;
  type: MemoryEntryType;
  source: MemorySourceType;
  sourcePath?: string;
  updatedAt: string;
  expiresAt: string;
  scope: MemoryScope;
  requestedTopic?: string;
}

/** 删除条目：只需 scope 与目标主题（stem 或原 id），不再要求 E3 四字段。 */
export interface NormalizedDeleteMemoryItem {
  mode: 'delete';
  scope: MemoryScope;
  /** 解析出的目标主题 stem（供待审摘要展示）。 */
  requestedTopic: string;
  title: string;
}

export type NormalizedMemoryItem = NormalizedAddMemoryItem | NormalizedDeleteMemoryItem;

export interface PendingMemoryEntry {
  id: string;
  approvalId: string;
  item: NormalizedMemoryItem;
  createdAtMs: number;
  expiresAtMs: number;
  status: 'pending' | 'committed' | 'expired';
  /** 提议时解析出的记忆层根目录（项目命名空间隔离后，提交不再需要 project 参数）。 */
  baseDir?: string;
  /** update / delete 提议时解析出的目标主题文件路径。 */
  targetPath?: string;
  /** update 时保留的原条目 metadata id。 */
  targetId?: string;
  /** 落盘后填写的实际位置（仅在已提交记录上出现）。 */
  topic?: string;
}

export interface PendingMemoryBatch {
  approvalId: string;
  itemIds: string[];
  createdAtMs: number;
  expiresAtMs: number;
  status: 'pending' | 'committed' | 'expired';
}

/** 落盘到全局记忆根 pending/<approvalId>.json 的待审批次文件（只含归一化后的待审条目，不含凭据明文）。 */
export interface PendingMemoryFile {
  version: 1;
  approvalId: string;
  batch: PendingMemoryBatch;
  entries: PendingMemoryEntry[];
}

export interface MemoryIndexOver {
  lines: boolean;
  bytes: boolean;
  entries: boolean;
}

export interface MemoryIndexMetrics {
  indexPath: string | null;
  exists: boolean;
  lines: number;
  bytes: number;
  entries: number;
  limits: MemoryLimits;
  withinLimits: boolean;
  over: MemoryIndexOver;
}

export interface MemoryTopicMeta {
  id?: string;
  type?: string;
  source?: string;
  source_path?: string;
  updated_at?: string;
  expires_at?: string;
  entry_id?: string;
  [key: string]: string | undefined;
}
