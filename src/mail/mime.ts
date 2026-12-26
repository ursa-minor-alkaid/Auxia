// MIME 解析辅助：头部归一化、Message-ID、安全文件名、正文选择。
// 字符集解码（GBK / GB18030 / UTF-8）、quoted-printable / base64 解码由 mailparser 完成（内部使用 iconv-lite）。
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import iconv from 'iconv-lite';
import type { Headers as MailHeaders, HeaderValue } from 'mailparser';
import { htmlToMarkdown, textToMarkdown } from './html-to-markdown.js';

export interface HeaderInfo {
  msgid: string;
  subject: string;
  from: string;
  to: string;
  /** ISO 8601（UTC） */
  date: string;
  /** YYYY-MM */
  month: string;
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string').join(', ');
  return '';
}

function addressText(value: HeaderValue | undefined): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    return value
      .map((item) => addressText(item as HeaderValue))
      .filter((item) => item !== '')
      .join(', ');
  }
  if (value instanceof Date) return '';
  if (typeof value === 'object') {
    const obj = value as { text?: unknown; value?: unknown };
    if (typeof obj.text === 'string') return obj.text.trim();
    if (Array.isArray(obj.value)) {
      const parts: string[] = [];
      for (const item of obj.value as Array<{ name?: unknown; address?: unknown; group?: unknown }>) {
        if (Array.isArray(item.group)) continue;
        const name = typeof item.name === 'string' ? item.name.trim() : '';
        const address = typeof item.address === 'string' ? item.address.trim() : '';
        if (name && address) parts.push(`${name} <${address}>`);
        else if (address) parts.push(address);
        else if (name) parts.push(name);
      }
      return parts.join(', ');
    }
  }
  return '';
}

export function normalizeMessageId(raw: unknown, fallback: string): string {
  let text = typeof raw === 'string' ? raw : '';
  text = text.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, '').trim();
  while (text.startsWith('<')) text = text.slice(1);
  while (text.endsWith('>')) text = text.slice(0, -1);
  text = text.trim();
  if (text === '') text = fallback.replace(/[\u0000-\u001f\u007f\s]+/g, '');
  if (text === '') text = `unknown-${Date.now()}`;
  return text.slice(0, 512);
}

/** 生成安全的文件名主干：只允许 [A-Za-z0-9._@-]；被改写或过长时追加哈希防碰撞。 */
export function safeFileStem(msgid: string): string {
  const cleaned = msgid
    .replace(/[^A-Za-z0-9._@-]+/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');
  const truncated = cleaned.slice(0, 120);
  if (truncated !== '' && truncated === msgid && truncated.length <= 120) return truncated;
  const hash = createHash('sha256').update(msgid).digest('hex').slice(0, 8);
  const base = truncated === '' ? 'msg' : truncated;
  return `${base}-${hash}`;
}

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** 附件文件名净化：去路径、去控制字符与 Windows 非法字符，防目录穿越。 */
export function safeAttachmentName(name: string | undefined, index: number): string {
  let base = typeof name === 'string' ? name : '';
  base = base.split(/[\\/]/).pop() ?? '';
  base = base.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[<>:"|?*]/g, '_').trim();
  base = base.replace(/[. ]+$/g, '').replace(/^\.+/, '');
  if (base === '') base = `attachment-${index + 1}`;
  if (WINDOWS_RESERVED.test(base)) base = `_${base}`;
  if (base.length > 120) {
    const dot = base.lastIndexOf('.');
    const ext = dot > 0 && base.length - dot <= 16 ? base.slice(dot) : '';
    base = base.slice(0, 120 - ext.length) + ext;
  }
  return base;
}

export function uniqueAttachmentPath(dir: string, desired: string): string {
  const dot = desired.lastIndexOf('.');
  const stem = dot > 0 ? desired.slice(0, dot) : desired;
  const ext = dot > 0 ? desired.slice(dot) : '';
  let candidate = join(dir, desired);
  let n = 1;
  while (existsSync(candidate)) {
    candidate = join(dir, `${stem} (${n})${ext}`);
    n += 1;
  }
  return candidate;
}

export function parseHeaderInfo(
  headers: MailHeaders,
  provider: string,
  providerId: string,
  internalDate?: string,
  rawHeaderLines?: ReadonlyArray<{ key: string; line: string }>,
): HeaderInfo {
  let subject = asString(headers.get('subject')).replace(/\s+/g, ' ').trim();
  const rawSubjectBytes = rawHeaderValueBytes(rawHeaderLines, 'subject');
  if (rawSubjectBytes !== null) {
    subject = decodeSubjectFallback(rawSubjectBytes, subject).replace(/\s+/g, ' ').trim();
  }
  const from = addressText(headers.get('from'));
  const to = addressText(headers.get('to'));

  let date: Date | null = null;
  if (rawHeaderLines !== undefined) {
    // mailparser 在 Date 头缺失或非法时会回退为当前时间，因此以原始 Date 头为准。
    const rawDateBytes = rawHeaderValueBytes(rawHeaderLines, 'date');
    if (rawDateBytes !== null) {
      const parsed = parseDateValue(rawDateBytes.toString('latin1').trim());
      if (parsed) date = parsed;
    }
  } else {
    date = parseDateValue(headers.get('date'));
  }
  if (!date && internalDate) {
    date = parseDateValue(internalDate);
  }
  if (!date) date = new Date();
  const iso = date.toISOString();

  const rawMid = asString(headers.get('message-id'));
  const msgid = normalizeMessageId(rawMid, `${provider}:${providerId}`);

  return {
    msgid,
    subject,
    from,
    to,
    date: iso,
    month: iso.slice(0, 7),
  };
}

function parseDateValue(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

/**
 * mailparser 的 headerLines 把原始头部行按 latin1（每字符对应一个原始字节）保存；
 * 取出指定头部第一个逻辑行的原始字节（折叠行去掉 CRLF 保留空白）。没有该头部返回 null。
 */
function rawHeaderValueBytes(
  rawHeaderLines: ReadonlyArray<{ key: string; line: string }> | undefined,
  key: string,
): Buffer | null {
  if (!rawHeaderLines) return null;
  const found = rawHeaderLines.find((item) => typeof item?.key === 'string' && item.key.toLowerCase() === key);
  if (!found || typeof found.line !== 'string') return null;
  const colon = found.line.indexOf(':');
  if (colon < 0) return null;
  const unfolded = found.line.slice(colon + 1).replace(/\r?\n(?=[ \t])/g, '');
  return Buffer.from(unfolded, 'latin1');
}

/**
 * 主题兜底：仅当 mailparser 解码结果含替换字符 U+FFFD 且原始字节非纯 ASCII 时，
 * 用 GB18030 重新解码原始字节；结果不含 U+FFFD 才采用。RFC 2047 编码词是纯 ASCII，不受影响。
 */
export function decodeSubjectFallback(rawBytes: Buffer, decoded: string): string {
  if (!decoded.includes('\uFFFD')) return decoded;
  if (rawBytes.length === 0) return decoded;
  if (!rawBytes.some((byte) => byte >= 0x80)) return decoded;
  try {
    const candidate = iconv.decode(rawBytes, 'gb18030');
    if (candidate.trim() !== '' && !candidate.includes('\uFFFD')) return candidate;
  } catch {
    // 解码失败时保留原解码结果
  }
  return decoded;
}

export function renderBodyMarkdown(html: string | false | undefined, text: string | false | undefined): string {
  const fromHtml = typeof html === 'string' && html.trim() !== '' ? htmlToMarkdown(html) : '';
  if (fromHtml !== '') return fromHtml;
  const fromText = typeof text === 'string' && text.trim() !== '' ? textToMarkdown(text) : '';
  return fromText;
}
