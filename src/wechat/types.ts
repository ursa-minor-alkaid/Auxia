export type WechatKind = 'file' | 'video';
export type WechatItemType = WechatKind | 'note' | 'chat';
export type RawRowStatus = 'archived' | 'duplicate';

/** 原样层月清单行（wechat/raw/{3x|4x}/YYYY-MM/manifest.csv）。 */
export interface RawManifestRow {
  /** 原路径（源目录内文件的绝对路径）。 */
  sourcePath: string;
  size: number;
  /** 源文件 mtime（epoch 毫秒，取整）。 */
  mtimeMs: number;
  sha1: string;
  /** 归档相对路径：相对 `<归档根>/resources/文档汇总`，统一用 `/`，如 wechat/raw/3x/2026-01/file/a.pdf。 */
  archiveRelPath: string;
  kind: WechatKind;
  fileName: string;
  status: RawRowStatus;
  updatedAt: string;
}

/** 人工投递聊天记录月清单行（wechat/raw/chat/YYYY-MM/manifest.csv）。 */
export interface ChatManifestRow {
  /** 投递内容字节的 sha1（十六进制全串）。 */
  sha1: string;
  /** 字节大小。 */
  size: number;
  /** 字符数（UTF-8 解码后的字符数）。 */
  chars: number;
  /** 行数（按 CRLF / CR / LF 分行；结尾换行不额外计一行）。 */
  lines: number;
  /** 来源会话 / 群名。 */
  group: string;
  timeRange: string;
  provider: string;
  /** 归档相对路径（相对归档根），统一用 `/`，如 wechat/raw/chat/2026-01/产品群-20260115-093000-abcd1234.txt。 */
  archiveRelPath: string;
  fileName: string;
  status: RawRowStatus;
  /** 投递时间（ISO 8601）。 */
  deliveredAt: string;
}

/** 派生层清单行（wechat/manifest.csv）：派生文件 ← 原样层 sha1 的映射。 */
export interface DerivedManifestRow {
  /** 派生相对路径：相对归档根（归档根外目标记录绝对路径）。 */
  derivedPath: string;
  sourceType: 'export' | 'export-note' | 'export-chat' | 'other';
  /** 原样层文件 sha1；人工片段等非原样层来源为空。 */
  rawSha1: string;
  /** 原样层归档相对路径（相对归档根）；非原样层来源为空。 */
  rawArchiveRelPath: string;
  createdAt: string;
  note: string;
}

export interface WechatListItem {
  /** 稳定 ID：相对 `wechat/` 的归档路径（如 raw/3x/2026-01/file/a.pdf）。 */
  id: string;
  type: WechatItemType;
  date: string;
  path: string;
  size: number;
  summary: string;
  trusted: false;
}

export interface WechatFilter {
  since?: string;
  until?: string;
  keyword?: string;
  type?: WechatItemType | 'all';
  limit?: number;
}

export interface PendingRetrySample {
  path: string;
  reason: 'locked' | 'unstable';
}

export interface ArchiveReport {
  added: number;
  skipped: number;
  duplicates: number;
  excluded: number;
  /** 扩展名不在白名单内而跳过的文件数。 */
  excludedByExtension: number;
  /** 修改时间早于回溯窗口而跳过的文件数。 */
  excludedByAge: number;
  pendingRetry: {
    count: number;
    reasons: { locked: number; unstable: number };
    samples: PendingRetrySample[];
  };
  failed: {
    count: number;
    samples: Array<{ path: string; error: string }>;
  };
  manifestsWritten: string[];
  messages: string[];
}
