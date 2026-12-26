import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { redact } from './guard.js';

export interface AuditEntry {
  action: string;
  target?: string;
  result: string;
  detail?: string;
  ts?: string;
}

export interface AuditRecord {
  ts: string;
  action: string;
  target: string;
  result: string;
  detail: string;
}

export interface Audit {
  readonly logPath: string;
  /** 追加一条 JSONL 审计；写入前所有字符串字段统一脱敏。 */
  record(entry: AuditEntry): AuditRecord;
}

export function createAudit(logPath: string): Audit {
  return {
    logPath,
    record(entry: AuditEntry): AuditRecord {
      const record: AuditRecord = {
        ts: entry.ts ?? new Date().toISOString(),
        action: redact(entry.action),
        target: redact(entry.target ?? ''),
        result: redact(entry.result),
        detail: redact(entry.detail ?? ''),
      };
      mkdirSync(dirname(logPath), { recursive: true });
      appendFileSync(logPath, `${JSON.stringify(record)}\n`, 'utf8');
      return record;
    },
  };
}
