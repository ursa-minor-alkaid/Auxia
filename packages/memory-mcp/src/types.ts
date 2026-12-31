// 记忆 MCP 域：类型与常量。
// 三层结构：常驻索引层 INDEX.md（仅索引与指针，受行数 / 字节硬上限约束）
// + 详情层 topics/*.md（每条一个文件，frontmatter 含类型 / 来源 / 更新时间 / 有效期）
// + 来源指针层 sources/（只存指向来源文件的指针，不存原文）。
import type { Audit } from '../../shared/audit.js';
import type { Guard, ToolTextResult } from '../../shared/guard.js';
import type { ConfigState, MemoryMcpConfig } from './config.js';

export const MEMORY_ENTRY_TYPES = ['偏好', '联系人', '常用站点', '办事 SOP', '索引指针'] as const;
export type MemoryEntryType = (typeof MEMORY_ENTRY_TYPES)[number];

export const MEMORY_SOURCE_TYPES = ['人工', '邮件', '微信', '网页'] as const;
export type MemorySourceType = (typeof MEMORY_SOURCE_TYPES)[number];

export type MemoryScope = 'global' | 'project';

/** 信任标记：人工来源为 trusted，非人工来源（邮件 / 微信 / 网页）为 untrusted。 */
export type MemoryTrust = 'trusted' | 'untrusted';

export interface MemoryLimits {
  lines: number;
  bytes: number;
}

/** 常驻索引层硬上限：300 行 / 25600 字节（全局、项目各自及合计都受此约束）。 */
export const DEFAULT_MEMORY_LIMITS: MemoryLimits = {
  lines: 300,
  bytes: 25600,
};

/** 单条正文长度上限（防止把长原文整段塞进记忆）。 */
export const MEMORY_CONTENT_MAX_CHARS = 400;

/** 单条标题长度上限。 */
export const MEMORY_TITLE_MAX_CHARS = 80;

/** 单次 memory_write 最多提交的条目数。 */
export const MEMORY_WRITE_MAX_ITEMS = 20;

/** 条目的变更模式：新增（默认）/ 就地更新 / 删除。 */
export const MEMORY_ENTRY_MODES = ['add', 'update', 'delete'] as const;
export type MemoryEntryMode = (typeof MEMORY_ENTRY_MODES)[number];

/** 当前项目身份的来源：环境变量 / MCP roots / 当前工作目录 / 显式 project 参数兜底。 */
export type ProjectSource = 'env' | 'roots' | 'cwd' | 'argument';

/** 当前项目身份：项目根绝对路径 + 判定来源。 */
export interface ProjectIdentity {
  root: string;
  source: ProjectSource;
}

/** 通过校验后的新增 / 更新条目。 */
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

/** 删除条目：只需 scope 与目标主题（stem 或原 id），不需要四字段。 */
export interface NormalizedDeleteMemoryItem {
  mode: 'delete';
  scope: MemoryScope;
  /** 解析出的目标主题 stem。 */
  requestedTopic: string;
  title: string;
}

export type NormalizedMemoryItem = NormalizedAddMemoryItem | NormalizedDeleteMemoryItem;

export interface MemoryIndexOver {
  lines: boolean;
  bytes: boolean;
}

export interface MemoryIndexMetrics {
  indexPath: string | null;
  exists: boolean;
  lines: number;
  bytes: number;
  /** 带指针的标准索引行数（仅作信息展示，不再作为上限）。 */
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
  trust?: string;
  entry_id?: string;
  [key: string]: string | undefined;
}

export type ToolResult = ToolTextResult;

export interface MemoryToolCtx {
  config: MemoryMcpConfig;
  audit: Audit;
  guard: Guard;
  configState: ConfigState;
  env: NodeJS.ProcessEnv;
  /** 可选：MCP roots 提供者（stdio server 绑定 server.server.listRoots；测试可注入桩函数）。 */
  listRoots?: () => Promise<Array<{ uri: string }>>;
  /** 可选：当前工作目录提供者（默认 process.cwd()；测试可注入）。 */
  getCwd?: () => string;
}

export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema（object）。 */
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<ToolResult>;
}
