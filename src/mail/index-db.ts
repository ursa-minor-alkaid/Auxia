// SQLite 索引（内置 node:sqlite，不依赖 better-sqlite3）。
// FTS5 使用 trigram 分词器，detail 必须为默认 full（detail='none' 会让 >=4 字中文查询报 phrase queries 错误）。
// mail_list / mail_search 只访问索引（不读取正文 .md 文件）；LIKE 慢速路径使用索引内 body_text。
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MailFilter, MailListEntry, MailRecord, MailSearchHit, StoredMailRecord, CursorState } from './types.js';
import type { MailProvider } from '../core/config.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  msgid TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  provider TEXT NOT NULL,
  date TEXT NOT NULL,
  from_addr TEXT NOT NULL,
  to_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  attachments TEXT NOT NULL DEFAULT '[]',
  att_dir TEXT,
  rel_path TEXT NOT NULL,
  body_text TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_account_date ON messages(account, date);
CREATE INDEX IF NOT EXISTS idx_messages_date ON messages(date);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  msgid UNINDEXED,
  subject,
  from_addr,
  to_addr,
  body,
  tokenize='trigram'
);
CREATE TABLE IF NOT EXISTS sync_state (
  account TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  cursor_json TEXT,
  last_sync_at TEXT,
  last_result TEXT
);
CREATE TABLE IF NOT EXISTS message_refs (
  account TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  msgid TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (account, remote_id)
);
CREATE INDEX IF NOT EXISTS idx_message_refs_msgid ON message_refs(msgid);
CREATE TABLE IF NOT EXISTS sync_progress (
  account TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  mode TEXT NOT NULL,
  start_cursor TEXT,
  state_json TEXT NOT NULL,
  processed INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

type Row = Record<string, unknown>;

function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  return String(value);
}

function asNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function likePattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
}

function parseAttachments(raw: unknown): string[] {
  try {
    const parsed: unknown = JSON.parse(asText(raw));
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    // 忽略损坏的附件列表
  }
  return [];
}

function mapRecord(row: Row): MailRecord {
  const attDirRaw = row.att_dir;
  return {
    msgid: asText(row.msgid),
    account: asText(row.account),
    provider: asText(row.provider) as MailProvider,
    date: asText(row.date),
    from: asText(row.from_addr),
    to: asText(row.to_addr),
    subject: asText(row.subject),
    attachments: parseAttachments(row.attachments),
    attDir: typeof attDirRaw === 'string' && attDirRaw !== '' ? attDirRaw : null,
    relPath: asText(row.rel_path),
    size: asNumber(row.size),
    createdAt: asText(row.created_at),
  };
}

export function buildSnippet(text: string, query: string, radius = 60): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized === '') return '';
  const lower = normalized.toLowerCase();
  const needle = query.toLowerCase();
  const idx = lower.indexOf(needle);
  if (idx < 0) return normalized.slice(0, radius * 2);
  const start = Math.max(0, idx - radius);
  const end = Math.min(normalized.length, idx + query.length + radius);
  const before = start > 0 ? '…' : '';
  const after = end < normalized.length ? '…' : '';
  return `${before}${normalized.slice(start, idx)}[${normalized.slice(idx, idx + query.length)}]${normalized.slice(idx + query.length, end)}${after}`;
}

interface WhereClause {
  sql: string;
  params: string[];
}

function buildFilterWhere(filter: MailFilter): WhereClause {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.account !== undefined) {
    clauses.push('account = ?');
    params.push(filter.account);
  }
  if (filter.since !== undefined) {
    clauses.push('date >= ?');
    params.push(filter.since);
  }
  if (filter.until !== undefined) {
    clauses.push('date <= ?');
    params.push(filter.until);
  }
  if (filter.before !== undefined) {
    clauses.push('date < ?');
    params.push(filter.before);
  }
  if (filter.from !== undefined) {
    clauses.push("from_addr LIKE ? ESCAPE '\\'");
    params.push(likePattern(filter.from));
  }
  if (filter.subject !== undefined) {
    clauses.push("subject LIKE ? ESCAPE '\\'");
    params.push(likePattern(filter.subject));
  }
  if (filter.keyword !== undefined) {
    const pattern = likePattern(filter.keyword);
    clauses.push(
      "(subject LIKE ? ESCAPE '\\' OR from_addr LIKE ? ESCAPE '\\' OR to_addr LIKE ? ESCAPE '\\' OR body_text LIKE ? ESCAPE '\\')",
    );
    params.push(pattern, pattern, pattern, pattern);
  }
  return {
    sql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

export interface SyncProgressRecord {
  account: string;
  provider: string;
  mode: 'full' | 'incremental';
  /** 开始这批同步时的库内游标（用于校验续传是否仍有效） */
  startCursor: Record<string, unknown> | null;
  /** provider 自定义续传状态 */
  state: Record<string, unknown>;
  /** 累计已处理数（含此前未完成批次） */
  processed: number;
  startedAt: string;
  updatedAt: string;
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // 忽略损坏 JSON
  }
  return null;
}

export class MailIndex {
  private readonly db: DatabaseSync;
  readonly dbPath: string;

  private constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
  }

  static open(dbPath: string): MailIndex {
    mkdirSync(dirname(dbPath), { recursive: true });
    return new MailIndex(dbPath);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // 已关闭
    }
  }

  hasMsgid(msgid: string): boolean {
    const row = this.db.prepare('SELECT 1 AS one FROM messages WHERE msgid = ?').get(msgid) as Row | undefined;
    return row !== undefined;
  }

  getRecord(msgid: string): StoredMailRecord | null {
    const row = this.db
      .prepare(
        'SELECT msgid, account, provider, date, from_addr, to_addr, subject, attachments, att_dir, rel_path, body_text, size, created_at FROM messages WHERE msgid = ?',
      )
      .get(msgid) as Row | undefined;
    if (!row) return null;
    return { ...mapRecord(row), bodyText: asText(row.body_text) };
  }

  insertRecord(record: MailRecord, bodyText: string): void {
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          'INSERT INTO messages (msgid, account, provider, date, from_addr, to_addr, subject, attachments, att_dir, rel_path, body_text, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          record.msgid,
          record.account,
          record.provider,
          record.date,
          record.from,
          record.to,
          record.subject,
          JSON.stringify(record.attachments),
          record.attDir,
          record.relPath,
          bodyText,
          record.size,
          record.createdAt,
        );
      this.db
        .prepare('INSERT INTO messages_fts (msgid, subject, from_addr, to_addr, body) VALUES (?, ?, ?, ?, ?)')
        .run(record.msgid, record.subject, record.from, record.to, bodyText);
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 忽略回滚失败
      }
      throw err;
    }
  }

  countByAccount(account: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM messages WHERE account = ?').get(account) as Row | undefined;
    return row ? asNumber(row.c) : 0;
  }

  hasRef(account: string, remoteId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS one FROM message_refs WHERE account = ? AND remote_id = ?')
      .get(account, remoteId) as Row | undefined;
    return row !== undefined;
  }

  addRef(account: string, remoteId: string, msgid: string): void {
    this.db
      .prepare(
        'INSERT INTO message_refs (account, remote_id, msgid, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(account, remote_id) DO UPDATE SET msgid = excluded.msgid, created_at = excluded.created_at',
      )
      .run(account, remoteId, msgid, new Date().toISOString());
  }

  removeRefsByMsgid(msgid: string): void {
    this.db.prepare('DELETE FROM message_refs WHERE msgid = ?').run(msgid);
  }

  countRefsByAccount(account: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM message_refs WHERE account = ?')
      .get(account) as Row | undefined;
    return row ? asNumber(row.c) : 0;
  }

  list(filter: MailFilter): { entries: MailRecord[]; total: number } {
    const where = buildFilterWhere(filter);
    const totalRow = this.db.prepare(`SELECT COUNT(*) AS c FROM messages ${where.sql}`).get(...where.params) as Row | undefined;
    const total = totalRow ? asNumber(totalRow.c) : 0;
    const limit = filter.limit ?? 20;
    const offset = filter.offset ?? 0;
    const rows = this.db
      .prepare(
        `SELECT msgid, account, provider, date, from_addr, to_addr, subject, attachments, att_dir, rel_path, size, created_at FROM messages ${where.sql} ORDER BY date DESC, msgid ASC LIMIT ? OFFSET ?`,
      )
      .all(...where.params, limit, offset) as Row[];
    return { entries: rows.map(mapRecord), total };
  }

  /** 按条件取出全部匹配的 msgid 与日期（不分页；可选 limit 仅用于预览样例）。 */
  listMsgids(filter: MailFilter, options: { limit?: number } = {}): { total: number; rows: Array<{ msgid: string; date: string }> } {
    const where = buildFilterWhere(filter);
    const totalRow = this.db.prepare(`SELECT COUNT(*) AS c FROM messages ${where.sql}`).get(...where.params) as Row | undefined;
    const total = totalRow ? asNumber(totalRow.c) : 0;
    const limitSql = options.limit !== undefined ? ' LIMIT ?' : '';
    const params = options.limit !== undefined ? [...where.params, Math.max(0, Math.floor(options.limit))] : where.params;
    const rows = this.db
      .prepare(`SELECT msgid, date FROM messages ${where.sql} ORDER BY date ASC, msgid ASC${limitSql}`)
      .all(...params) as Row[];
    return {
      total,
      rows: rows.map((row) => ({ msgid: asText(row.msgid), date: asText(row.date) })),
    };
  }

  searchFts(query: string, opts: { account?: string; limit: number }): { hits: MailSearchHit[]; total: number } {
    const phrase = `"${query.replace(/"/g, '""')}"`;
    const accountSql = opts.account !== undefined ? 'AND messages.account = ?' : '';
    const accountParams = opts.account !== undefined ? [opts.account] : [];
    const fromSql = 'FROM messages_fts JOIN messages ON messages.msgid = messages_fts.msgid WHERE messages_fts MATCH ?';
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS c ${fromSql} ${accountSql}`)
      .get(phrase, ...accountParams) as Row | undefined;
    const total = countRow ? asNumber(countRow.c) : 0;
    const rows = this.db
      .prepare(
        `SELECT messages.msgid AS msgid, messages.account AS account, messages.provider AS provider, messages.date AS date, messages.from_addr AS from_addr, messages.subject AS subject, messages.rel_path AS rel_path, snippet(messages_fts, 4, '[', ']', '…', 12) AS snippet, bm25(messages_fts, 0.0, 2.0, 1.0, 1.0, 1.0) AS score ${fromSql} ${accountSql} ORDER BY score ASC, messages.date DESC LIMIT ?`,
      )
      .all(phrase, ...accountParams, opts.limit) as Row[];
    const hits: MailSearchHit[] = rows.map((row) => {
      let snippet = asText(row.snippet);
      if (snippet.trim() === '') {
        const subject = asText(row.subject);
        const from = asText(row.from_addr);
        snippet = subject !== '' ? subject : from;
      }
      return {
        id: asText(row.msgid),
        account: asText(row.account),
        provider: asText(row.provider) as MailProvider,
        date: asText(row.date),
        from: asText(row.from_addr),
        subject: asText(row.subject),
        path: asText(row.rel_path),
        snippet,
        score: Number(asNumber(row.score).toPrecision(6)),
      };
    });
    return { hits, total };
  }

  searchLike(query: string, opts: { account?: string; limit: number }): { hits: MailSearchHit[]; total: number } {
    const pattern = likePattern(query);
    const clauses = [
      "(subject LIKE ? ESCAPE '\\' OR from_addr LIKE ? ESCAPE '\\' OR to_addr LIKE ? ESCAPE '\\' OR body_text LIKE ? ESCAPE '\\')",
    ];
    const params: Array<string | number> = [pattern, pattern, pattern, pattern];
    if (opts.account !== undefined) {
      clauses.push('account = ?');
      params.push(opts.account);
    }
    const where = `WHERE ${clauses.join(' AND ')}`;
    const countRow = this.db.prepare(`SELECT COUNT(*) AS c FROM messages ${where}`).get(...params) as Row | undefined;
    const total = countRow ? asNumber(countRow.c) : 0;
    const rows = this.db
      .prepare(
        `SELECT msgid, account, provider, date, from_addr, to_addr, subject, rel_path, body_text FROM messages ${where} ORDER BY date DESC, msgid ASC LIMIT ?`,
      )
      .all(...params, opts.limit) as Row[];
    const hits: MailSearchHit[] = rows.map((row) => {
      const bodyText = asText(row.body_text);
      const queryLower = query.toLowerCase();
      const bodyLower = bodyText.toLowerCase();
      let snippet: string;
      if (bodyLower.includes(queryLower)) snippet = buildSnippet(bodyText, query);
      else if (asText(row.subject).toLowerCase().includes(queryLower)) snippet = asText(row.subject);
      else snippet = buildSnippet(`${asText(row.from_addr)} ${asText(row.subject)}`, query);
      return {
        id: asText(row.msgid),
        account: asText(row.account),
        provider: asText(row.provider) as MailProvider,
        date: asText(row.date),
        from: asText(row.from_addr),
        subject: asText(row.subject),
        path: asText(row.rel_path),
        snippet,
        score: null,
      };
    });
    return { hits, total };
  }

  getCursor(account: string): CursorState | null {
    const row = this.db
      .prepare('SELECT account, provider, cursor_json, last_sync_at, last_result FROM sync_state WHERE account = ?')
      .get(account) as Row | undefined;
    if (!row) return null;
    let cursor: Record<string, unknown> | null = null;
    const raw = asText(row.cursor_json);
    if (raw !== '') {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          cursor = parsed as Record<string, unknown>;
        }
      } catch {
        cursor = null;
      }
    }
    return {
      provider: asText(row.provider),
      cursor,
      lastSyncAt: row.last_sync_at === null || row.last_sync_at === undefined ? null : asText(row.last_sync_at),
      lastResult: row.last_result === null || row.last_result === undefined ? null : asText(row.last_result),
    };
  }

  setCursor(
    account: string,
    provider: MailProvider,
    cursor: Record<string, unknown> | null,
    lastSyncAt: string,
    lastResult: string,
  ): void {
    this.db
      .prepare(
        'INSERT INTO sync_state (account, provider, cursor_json, last_sync_at, last_result) VALUES (?, ?, ?, ?, ?) ON CONFLICT(account) DO UPDATE SET provider = excluded.provider, cursor_json = excluded.cursor_json, last_sync_at = excluded.last_sync_at, last_result = excluded.last_result',
      )
      .run(account, provider, cursor === null ? null : JSON.stringify(cursor), lastSyncAt, lastResult);
  }

  getProgress(account: string): SyncProgressRecord | null {
    const row = this.db
      .prepare(
        'SELECT account, provider, mode, start_cursor, state_json, processed, started_at, updated_at FROM sync_progress WHERE account = ?',
      )
      .get(account) as Row | undefined;
    if (!row) return null;
    const state = parseJsonObject(row.state_json);
    if (!state) return null;
    const modeRaw = asText(row.mode);
    if (modeRaw !== 'full' && modeRaw !== 'incremental') return null;
    const startCursorRaw = typeof row.start_cursor === 'string' ? parseJsonObject(row.start_cursor) : null;
    return {
      account: asText(row.account),
      provider: asText(row.provider),
      mode: modeRaw,
      startCursor: startCursorRaw,
      state,
      processed: asNumber(row.processed),
      startedAt: asText(row.started_at),
      updatedAt: asText(row.updated_at),
    };
  }

  setProgress(record: SyncProgressRecord): void {
    this.db
      .prepare(
        'INSERT INTO sync_progress (account, provider, mode, start_cursor, state_json, processed, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(account) DO UPDATE SET provider = excluded.provider, mode = excluded.mode, start_cursor = excluded.start_cursor, state_json = excluded.state_json, processed = excluded.processed, started_at = excluded.started_at, updated_at = excluded.updated_at',
      )
      .run(
        record.account,
        record.provider,
        record.mode,
        record.startCursor === null ? null : JSON.stringify(record.startCursor),
        JSON.stringify(record.state),
        record.processed,
        record.startedAt,
        record.updatedAt,
      );
  }

  clearProgress(account: string): void {
    this.db.prepare('DELETE FROM sync_progress WHERE account = ?').run(account);
  }

  listProgress(): SyncProgressRecord[] {
    const rows = this.db
      .prepare('SELECT account FROM sync_progress ORDER BY account ASC')
      .all() as Row[];
    const out: SyncProgressRecord[] = [];
    for (const row of rows) {
      const record = this.getProgress(asText(row.account));
      if (record) out.push(record);
    }
    return out;
  }

  deleteRecord(msgid: string): StoredMailRecord | null {
    const record = this.getRecord(msgid);
    if (!record) return null;
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM messages_fts WHERE msgid = ?').run(msgid);
      this.db.prepare('DELETE FROM messages WHERE msgid = ?').run(msgid);
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 忽略
      }
      throw err;
    }
    return record;
  }

  /** 仅用于测试断言：统计 FTS 行数。 */
  countFtsRows(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM messages_fts').get() as Row | undefined;
    return row ? asNumber(row.c) : 0;
  }
}

/**
 * 只读判定远端消息是否已归档（search 模式用）：只读打开 index.db，用 message_refs（account + remote_id）
 * 或 messages.msgid 判断；不创建库、不写任何表。库不存在 / 表缺失 / 损坏时返回空集合。
 */
export function readArchivedFlags(
  dbPath: string | null,
  account: string,
  remoteIds: readonly string[],
): Set<string> {
  const flags = new Set<string>();
  if (!dbPath || remoteIds.length === 0 || !existsSync(dbPath)) return flags;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const refStmt = db.prepare('SELECT 1 AS one FROM message_refs WHERE account = ? AND remote_id = ?');
    const msgStmt = db.prepare('SELECT 1 AS one FROM messages WHERE msgid = ?');
    for (const remoteId of remoteIds) {
      if (flags.has(remoteId)) continue;
      if (refStmt.get(account, remoteId) !== undefined) {
        flags.add(remoteId);
        continue;
      }
      if (msgStmt.get(remoteId) !== undefined) flags.add(remoteId);
    }
  } catch {
    // 只读判定失败按未归档处理
  } finally {
    try {
      db?.close();
    } catch {
      // 关闭失败不影响结果
    }
  }
  return flags;
}

export function toListEntry(record: MailRecord, mailRoot: string): MailListEntry {
  const date = record.date.slice(0, 19).replace('T', ' ');
  const from = record.from === '' ? '(未知发件人)' : record.from;
  const subject = record.subject === '' ? '(无主题)' : record.subject;
  const summaryRaw = `${date} | ${from} | ${subject}`.replace(/\s+/g, ' ').trim();
  return {
    id: record.msgid,
    account: record.account,
    provider: record.provider,
    date: record.date,
    from: record.from,
    to: record.to,
    subject: record.subject,
    path: join(mailRoot, record.relPath),
    rel_path: record.relPath,
    attachments: record.attachments.length,
    summary: summaryRaw.length > 160 ? `${summaryRaw.slice(0, 157)}...` : summaryRaw,
  };
}

export function toSearchHit(hit: MailSearchHit, mailRoot: string): MailSearchHit {
  return { ...hit, path: join(mailRoot, hit.path) };
}
