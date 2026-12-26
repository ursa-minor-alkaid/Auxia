// 邮箱测试 fixtures：构造 GBK / quoted-printable / base64 附件名 / HTML / 注入样本等原始 MIME 邮件。
import iconv from 'iconv-lite';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { newTally, ingestOne, type MailProvider } from '../../src/mail/providers/types.js';
import { RefreshFailedError } from '../../src/mail/errors.js';
import type { ProviderSyncResult } from '../../src/mail/types.js';
import type { MailProvider as MailProviderKind } from '../../src/core/config.js';
import type { ToolCtx } from '../../src/tools/types.js';
import { makeCtx, makeTestEnv, writeJson, type TestEnv } from '../core/helpers.js';

export interface AttachmentFixture {
  filename: string;
  content: Buffer | string;
  contentType?: string;
  filenameStyle?: 'plain' | 'rfc2047-utf8' | 'rfc2047-gbk' | 'rfc2231';
  transfer?: 'base64' | 'quoted-printable' | '8bit';
}

export interface MailFixtureOptions {
  messageId?: string | null;
  subject?: string;
  subjectCharset?: 'UTF-8' | 'GBK' | 'GB18030';
  fromName?: string;
  fromAddress?: string;
  fromCharset?: 'UTF-8' | 'GBK' | 'GB18030';
  to?: string;
  date?: string;
  text?: string;
  html?: string;
  bodyCharset?: 'UTF-8' | 'GBK' | 'GB18030';
  bodyTransfer?: 'quoted-printable' | 'base64' | '8bit';
  attachments?: AttachmentFixture[];
}

function encodeBytes(text: string, charset: string): Buffer {
  if (charset.toUpperCase() === 'UTF-8') return Buffer.from(text, 'utf8');
  return iconv.encode(text, charset);
}

function isAscii(text: string): boolean {
  return /^[\x20-\x7E]*$/.test(text);
}

function encodeHeaderWord(text: string, charset: 'UTF-8' | 'GBK' | 'GB18030' = 'UTF-8'): string {
  if (isAscii(text)) return text;
  return `=?${charset}?B?${encodeBytes(text, charset).toString('base64')}?=`;
}

export function quotedPrintable(bytes: Buffer): string {
  const parts: string[] = [];
  let line = '';
  const flush = (): void => {
    parts.push(line);
    line = '';
  };
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    let token: string;
    if (b === 0x0d) continue;
    if (b === 0x0a) {
      flush();
      continue;
    }
    if ((b >= 33 && b <= 126 && b !== 61) || b === 32 || b === 9) token = String.fromCharCode(b);
    else token = `=${b.toString(16).toUpperCase().padStart(2, '0')}`;
    if (line.length + token.length > 74) {
      parts.push(`${line}=`);
      line = '';
    }
    line += token;
  }
  if (line !== '') flush();
  return parts.join('\r\n');
}

export function wrapBase64(bytes: Buffer): string {
  const b64 = bytes.toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join('\r\n');
}

function encodeBody(text: string, charset: string, transfer: string): { encoded: string; cte: string } {
  const bytes = encodeBytes(text, charset);
  if (transfer === 'quoted-printable') return { encoded: quotedPrintable(bytes), cte: 'quoted-printable' };
  if (transfer === 'base64') return { encoded: wrapBase64(bytes), cte: 'base64' };
  return { encoded: bytes.toString('latin1'), cte: '8bit' };
}

function attachmentNameHeader(filename: string, style: AttachmentFixture['filenameStyle']): {
  typeName: string;
  dispName: string;
} {
  switch (style) {
    case 'rfc2047-gbk': {
      const val = encodeHeaderWord(filename, 'GBK');
      return { typeName: `name="${val}"`, dispName: `filename="${val}"` };
    }
    case 'rfc2047-utf8': {
      const val = encodeHeaderWord(filename, 'UTF-8');
      return { typeName: `name="${val}"`, dispName: `filename="${val}"` };
    }
    case 'rfc2231': {
      const val = `UTF-8''${encodeURIComponent(filename)}`;
      return { typeName: `name*=${val}`, dispName: `filename*=${val}` };
    }
    case 'plain':
    default:
      return { typeName: `name="${filename}"`, dispName: `filename="${filename}"` };
  }
}

function renderAttachment(att: AttachmentFixture, boundary: string): string {
  const contentType = att.contentType ?? 'application/octet-stream';
  const names = attachmentNameHeader(att.filename, att.filenameStyle);
  const bytes = typeof att.content === 'string' ? Buffer.from(att.content, 'utf8') : att.content;
  const transfer = att.transfer ?? 'base64';
  let encoded: string;
  let cte: string;
  if (transfer === 'base64') {
    encoded = wrapBase64(bytes);
    cte = 'base64';
  } else if (transfer === 'quoted-printable') {
    encoded = quotedPrintable(bytes);
    cte = 'quoted-printable';
  } else {
    encoded = bytes.toString('latin1');
    cte = '8bit';
  }
  return [
    `--${boundary}`,
    `Content-Type: ${contentType}; ${names.typeName}`,
    `Content-Disposition: attachment; ${names.dispName}`,
    `Content-Transfer-Encoding: ${cte}`,
    '',
    encoded,
  ].join('\r\n');
}

function renderTextPart(
  text: string,
  mimeType: 'text/plain' | 'text/html',
  charset: string,
  transfer: string,
): string {
  const { encoded, cte } = encodeBody(text, charset, transfer);
  return [
    `Content-Type: ${mimeType}; charset=${charset}`,
    `Content-Transfer-Encoding: ${cte}`,
    '',
    encoded,
  ].join('\r\n');
}

export function makeRawMail(options: MailFixtureOptions): Buffer {
  const subjectCharset = options.subjectCharset ?? 'UTF-8';
  const fromCharset = options.fromCharset ?? 'UTF-8';
  const bodyCharset = options.bodyCharset ?? 'UTF-8';
  const bodyTransfer = options.bodyTransfer ?? 'quoted-printable';
  const fromName = options.fromName ?? '测试发件人';
  const fromAddress = options.fromAddress ?? 'sender@example.com';
  const to = options.to ?? 'recipient@example.com';
  const date = options.date ?? 'Mon, 05 Jan 2026 08:00:00 +0800';

  const headers: string[] = [];
  headers.push(`From: ${encodeHeaderWord(fromName, fromCharset)} <${fromAddress}>`);
  headers.push(`To: ${to}`);
  if (options.subject !== undefined) headers.push(`Subject: ${encodeHeaderWord(options.subject, subjectCharset)}`);
  if (options.messageId !== null) {
    const messageId = options.messageId ?? `msg-${Date.now()}@example.com`;
    headers.push(`Message-ID: <${messageId}>`);
  }
  headers.push(`Date: ${date}`);
  headers.push('MIME-Version: 1.0');

  const attachments = options.attachments ?? [];
  const hasHtml = options.html !== undefined;
  const hasText = options.text !== undefined;
  const boundaryMixed = 'mixed-boundary-001';
  const boundaryAlt = 'alt-boundary-001';

  let bodyEntity: string;
  let partHeaders: string;
  let topHeaderLines: string[];

  if (hasHtml && hasText) {
    bodyEntity = [
      `--${boundaryAlt}`,
      renderTextPart(options.text!, 'text/plain', bodyCharset, bodyTransfer),
      '',
      `--${boundaryAlt}`,
      renderTextPart(options.html!, 'text/html', bodyCharset, bodyTransfer),
      '',
      `--${boundaryAlt}--`,
    ].join('\r\n');
    partHeaders = `Content-Type: multipart/alternative; boundary="${boundaryAlt}"`;
    topHeaderLines = [partHeaders];
  } else {
    const single = hasHtml
      ? renderTextPart(options.html!, 'text/html', bodyCharset, bodyTransfer)
      : renderTextPart(options.text ?? '', 'text/plain', bodyCharset, bodyTransfer);
    const firstBreak = single.indexOf('\r\n\r\n');
    partHeaders = single.slice(0, firstBreak);
    bodyEntity = single.slice(firstBreak + 4);
    topHeaderLines = partHeaders.split('\r\n');
  }

  let bodyBlock: string;
  if (attachments.length > 0) {
    headers.push(`Content-Type: multipart/mixed; boundary="${boundaryMixed}"`);
    const parts: string[] = [`--${boundaryMixed}`, partHeaders, '', bodyEntity, ''];
    for (const att of attachments) parts.push(renderAttachment(att, boundaryMixed));
    parts.push(`--${boundaryMixed}--`);
    bodyBlock = parts.join('\r\n');
  } else {
    headers.push(...topHeaderLines);
    bodyBlock = bodyEntity;
  }

  return Buffer.concat([Buffer.from(`${headers.join('\r\n')}\r\n\r\n`, 'latin1'), Buffer.from(bodyBlock, 'latin1')]);
}

export interface MockMessage {
  providerId: string;
  raw: Buffer;
}

export function makeSimpleMail(options: {
  messageId?: string | null;
  subject: string;
  text?: string;
  html?: string;
  fromName?: string;
  fromAddress?: string;
  to?: string;
  date?: string;
  bodyCharset?: 'UTF-8' | 'GBK' | 'GB18030';
  bodyTransfer?: 'quoted-printable' | 'base64' | '8bit';
  attachments?: AttachmentFixture[];
}): Buffer {
  return makeRawMail({
    messageId: options.messageId === undefined ? `msg-${Math.random().toString(36).slice(2, 10)}@example.com` : options.messageId,
    subject: options.subject,
    text: options.text,
    html: options.html,
    fromName: options.fromName ?? '测试发件人',
    fromAddress: options.fromAddress ?? 'sender@example.com',
    to: options.to ?? 'recipient@example.com',
    date: options.date ?? 'Mon, 05 Jan 2026 08:00:00 +0800',
    bodyCharset: options.bodyCharset ?? 'UTF-8',
    bodyTransfer: options.bodyTransfer ?? 'quoted-printable',
    attachments: options.attachments,
  });
}

export interface FakeProviderState {
  syncCalls: number;
  fetchCalls: number;
}

export class FakeMailProvider implements MailProvider {
  readonly provider: MailProviderKind;
  state: FakeProviderState = { syncCalls: 0, fetchCalls: 0 };
  pending: MockMessage[] = [];
  throwOnSync: Error | null = null;

  constructor(provider: MailProviderKind, private readonly initial: MockMessage[]) {
    this.provider = provider;
  }

  async sync({ cursor, ingest }: Parameters<MailProvider['sync']>[0]): Promise<ProviderSyncResult> {
    this.state.syncCalls += 1;
    if (this.throwOnSync) throw this.throwOnSync;
    const list = cursor === null ? [...this.initial] : this.pending.splice(0);
    const tally = newTally();
    for (const message of list) {
      this.state.fetchCalls += 1;
      try {
        await ingestOne(ingest, message.providerId, message.raw, tally);
      } catch (err) {
        if (err instanceof RefreshFailedError) throw err;
        tally.checked += 1;
        tally.failed += 1;
      }
    }
    return {
      mode: cursor === null ? 'full' : 'incremental',
      cursor: { version: 1 },
      checked: tally.checked,
      added: tally.added,
      skipped: tally.skipped,
      failed: tally.failed,
      preSkipped: tally.preSkipped,
      skippedAttachments: tally.skippedAttachments,
    };
  }
}

export interface MailTestEnv {
  env: TestEnv;
  ctx: ToolCtx;
  mailRoot: string;
  dbPath: string;
  cleanup(): void;
}

export function makeMailTestEnv(
  accounts: Array<Record<string, unknown>> | ((env: TestEnv) => Array<Record<string, unknown>>),
  extraConfig: Record<string, unknown> = {},
): MailTestEnv {
  const env = makeTestEnv();
  writeJson(env.configPath, {
    inboxProjectRoot: env.inbox,
    accounts: typeof accounts === 'function' ? accounts(env) : accounts,
    wechat: { sourceDirs: [], layout: '4x' },
    ...extraConfig,
  });
  const ctx = makeCtx(env.env);
  const mailRoot = join(env.inbox, 'resources', '文档汇总', 'mail');
  return {
    env,
    ctx,
    mailRoot,
    dbPath: join(mailRoot, 'index.db'),
    cleanup: () => env.cleanup(),
  };
}

export function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(dir, name);
      const stat = statSync(full);
      if (stat.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(root);
  return out;
}
