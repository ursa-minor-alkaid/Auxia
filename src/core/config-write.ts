// 配置文件写回：目前只支持增改顶层 mailArchiveRoot 字段（全局归档目录首次询问、之后自动沿用）。
// 保留其它字段、未知键与原有缩进；临时文件 + rename 原子写；失败返回中文原因且调用方不得继续归档。
import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

export type WriteMailArchiveRootResult = { ok: true } | { ok: false; error: string };

function detectIndent(text: string): string | number {
  const match = /\n([ \t]+)"/.exec(text);
  if (match && match[1] !== undefined && match[1] !== '') return match[1];
  return 2;
}

/** 读 config.json → 仅增改 mailArchiveRoot → 原子写回（保留其它字段、未知键与原有缩进）。 */
export function writeMailArchiveRoot(configPath: string, archiveRoot: string): WriteMailArchiveRootResult {
  let text: string;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { ok: false, error: `无法读取配置文件（${code ?? '读取失败'}）` };
  }
  const hasBom = text.charCodeAt(0) === 0xfeff;
  const body = hasBom ? text.slice(1) : text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    return { ok: false, error: '配置文件不是合法 JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: '配置文件根节点不是对象' };
  }
  const record = parsed as Record<string, unknown>;
  record.mailArchiveRoot = archiveRoot;
  const indent = detectIndent(body);
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const trailingNewline = /\r?\n$/.test(body);
  let output = JSON.stringify(record, null, indent);
  if (eol === '\r\n') output = output.replace(/\n/g, '\r\n');
  if (trailingNewline) output += eol;
  if (hasBom) output = `\uFEFF${output}`;

  const tmpPath = `${configPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, output, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, configPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // 忽略临时文件清理失败
    }
    const code = (err as NodeJS.ErrnoException).code;
    return { ok: false, error: `写入配置文件失败（${code ?? '写入失败'}）` };
  }
  return { ok: true };
}
