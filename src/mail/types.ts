// 邮箱归档域共享类型。凭据明文只以引用（SecretRef）或本地 token 文件形式存在，绝不进入这些结构。
import type { MailProvider } from '../core/config.js';

export interface MailOAuthConfig {
  /** OAuth 客户端 ID（非密文）；client secret 只允许通过 clientSecretRef 引用。 */
  clientId?: string;
  clientSecretRef?: { type: 'file'; path: string } | { type: 'env'; name: string };
  /** 回环授权端口（0 表示由系统分配临时端口）。 */
  redirectPort?: number;
  /** Outlook 可用：默认 https://login.microsoftonline.com/common */
  authority?: string;
  /** m365 可用：MSAL 请求的委托权限范围；默认仅 IMAP.AccessAsUser.All + offline_access。 */
  scopes?: string[];
  /** m365 回环回调主机；默认 127.0.0.1（自建应用注册为 http://localhost 时可改为 localhost）。 */
  redirectHost?: string;
}

export interface MailRateLimitConfig {
  /** QQ/IMAP 请求最小间隔（毫秒）；默认 60000（1 分钟）。 */
  minIntervalMs?: number;
  /** 退避上限（毫秒）；默认 300000（5 分钟）。 */
  maxIntervalMs?: number;
  /** 频率限制重试次数；默认 3。 */
  maxRetries?: number;
}

export interface MailAccountOptions {
  oauth?: MailOAuthConfig;
  rateLimit?: MailRateLimitConfig;
  /** 测试预留：不参与真实凭据。 */
  [key: string]: unknown;
}

/** mail_list / mail_export 的筛选条件（已归一化）。 */
export interface MailFilter {
  since?: string;
  until?: string;
  /** 严格早于该时间（UTC ISO）：仅用于 mail_delete 按日期条件 */
  before?: string;
  from?: string;
  subject?: string;
  keyword?: string;
  account?: string;
  limit?: number;
  offset?: number;
}

export interface MailRecord {
  msgid: string;
  account: string;
  provider: MailProvider;
  /** ISO 8601（UTC） */
  date: string;
  from: string;
  to: string;
  subject: string;
  /** 附件相对归档 mail 根目录的路径列表 */
  attachments: string[];
  /** 附件目录相对路径（无附件时为 null） */
  attDir: string | null;
  /** 正文 Markdown 相对归档 mail 根目录的路径 */
  relPath: string;
  /** 正文 Markdown 字节数 */
  size: number;
  createdAt: string;
}

export interface StoredMailRecord extends MailRecord {
  bodyText: string;
}

export interface MailListEntry {
  id: string;
  account: string;
  provider: MailProvider;
  date: string;
  from: string;
  to: string;
  subject: string;
  path: string;
  rel_path: string;
  attachments: number;
  summary: string;
}

export interface MailSearchHit {
  id: string;
  account: string;
  provider: MailProvider;
  date: string;
  from: string;
  subject: string;
  path: string;
  snippet: string;
  /** FTS5 bm25 原始得分（越小越相关）；LIKE 慢速路径为 null */
  score: number | null;
}

export interface RawMailRef {
  /** provider 内部消息 ID（Gmail id / Graph id / IMAP uid） */
  providerId: string;
  raw: Buffer | NodeJS.ReadableStream;
  internalDate?: string;
  /** 远端消息 ID（Gmail message id / Graph id / IMAP uidvalidity:uid），用于下载前判重 */
  remoteId?: string;
}

export type IngestStatus = 'added' | 'skipped' | 'failed';

export interface IngestResult {
  status: IngestStatus;
  msgid?: string;
  relPath?: string;
  error?: string;
  /** 因超过账号 sync.maxAttachmentMB 而跳过的附件数（正文照常归档） */
  skippedAttachments?: number;
}

export type IngestFn = (ref: RawMailRef) => Promise<IngestResult>;

/** 传给 provider 的时间窗口（YYYY-MM-DD；null 表示该端不设界）。 */
export interface SyncWindow {
  since: string | null;
  until: string | null;
}

export type SyncWindowSource = 'call' | 'config' | 'default' | 'archive_baseline';

/** 返回给调用方的生效窗口与来源。lookback_days 为 null 表示 since 直接给出。 */
export interface EffectiveSyncWindow extends SyncWindow {
  lookback_days: number | null;
  /** 下界（since / lookbackDays）来源 */
  source: SyncWindowSource;
  /** until 来源；未设 until 为 null */
  until_source: 'call' | 'config' | null;
}

/** 正在分段续传的大邮件进度（IMAP 管线：慢邮件按块取回并跨调用续传；没有则为空）。 */
export interface PartialFetchProgress {
  uid: number;
  /** 已落盘的原始字节数 */
  received_bytes: number;
  /** 服务器报告的总字节数（未知时为 null） */
  total_bytes: number | null;
}

export interface ProviderSyncResult {
  mode: 'full' | 'incremental';
  cursor: Record<string, unknown>;
  /** 游标失效回退全量时的原因（history_expired / delta_expired / delta_scope_changed / uidvalidity_changed） */
  reset?: string;
  checked: number;
  added: number;
  skipped: number;
  failed: number;
  /** 下载前按远端消息 ID 判重直接跳过的数量 */
  preSkipped: number;
  /** 因超过账号 sync.maxAttachmentMB 而跳过的附件数 */
  skippedAttachments?: number;
  /** 本轮是否完整跑完（false 表示预算用尽 / 被取消，进度已保存可续传） */
  complete?: boolean;
  /** 本次调用处理的邮件数（含下载前判重跳过） */
  processed?: number;
  /** 剩余待处理数（可知时；null 表示未知或已完成） */
  remaining?: number | null;
  /** 正在分段续传的大邮件进度（没有则为空） */
  partial?: PartialFetchProgress;
}

export interface AccountSyncSummary {
  account: string;
  provider: MailProvider;
  mode: 'full' | 'incremental' | 'ids' | 'failed' | 'not_processed';
  added: number;
  skipped: number;
  /** 下载前按远端消息 ID 判重直接跳过的数量 */
  preSkipped: number;
  /** 因超过账号 sync.maxAttachmentMB 而跳过的附件数 */
  skippedAttachments: number;
  failed: number;
  cursor_reset: boolean;
  reset_reason?: string;
  /** 本次生效的时间窗口与来源（只约束全量分支） */
  window: EffectiveSyncWindow;
  /** 本账号本轮是否完成（预算用尽 / 被取消 / 未轮到均为 false） */
  completed: boolean;
  /** 本次调用处理的邮件数 */
  processed: number;
  /** 剩余待处理数（可知时；null 表示未知或已完成） */
  remaining: number | null;
  /** 正在分段续传的大邮件进度（没有则为空） */
  partial?: PartialFetchProgress;
  /** 未完成原因：调用时长 / 数量预算用尽，被取消，或未轮到 */
  incomplete_reason?: 'budget' | 'cancelled' | 'not_processed';
  error?: string;
  last_sync_at: string | null;
}

export interface SyncRunSummary {
  accounts: AccountSyncSummary[];
  added: number;
  skipped: number;
  preSkipped: number;
  skippedAttachments: number;
  failed: number;
  /** 是否还有未完成的同步（存在未完成的归档，需用户明确要求后才可继续） */
  hasMore: boolean;
  /** hasMore 为 true 时的中文提示 */
  hint?: string;
  untrusted_notice: string;
}

export interface CursorState {
  provider: string;
  cursor: Record<string, unknown> | null;
  lastSyncAt: string | null;
  lastResult: string | null;
}
