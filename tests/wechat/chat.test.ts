import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeCtx, makeTestEnv, writeJson } from '../core/helpers.js';
import { CHAT_IMPORT_MAX_BYTES, importWechatChat } from '../../src/wechat/chat.js';
import {
  listChatManifestLocations,
  parseChatManifest,
  parseDerivedManifest,
} from '../../src/wechat/manifest.js';
import { chatRawManifestPath, checkWriteTarget } from '../../src/wechat/paths.js';
import { registerWechatTools } from '../../src/tools/wechat.js';
import type { ToolCtx } from '../../src/tools/types.js';
import { listFilesRecursive, sha1Of, snapshotTree, writeFixture } from './sim.js';

const CHAT_LINE_1 = '管理员：明天上午9点交材料';
const CHAT_LINE_2 = '张三：收到，准时提交';
/** 故意带 CRLF 与结尾换行：验证原样落盘、不做 CRLF→LF 归一、行数不含结尾空行。 */
const CRLF_CONTENT = `${CHAT_LINE_1}\r\n${CHAT_LINE_2}\r\n`;
const SOURCE_GROUP = '产品群';
const TIME_RANGE = '2026-01-01 ~ 2026-01-31';
const PROVIDER = '张三';
const FIXED_NOW = new Date(2026, 0, 15, 9, 30, 0);
const CHAT_MANIFEST_HEADER =
  'sha1,大小,字符数,行数,来源会话,时间范围,提供人,归档相对路径,文件名,状态,投递时间';

function getTool(ctx: ToolCtx, name: string) {
  const tool = registerWechatTools(ctx).find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`工具未注册：${name}`);
  return tool;
}

interface CallOutcome {
  text: string;
  json: Record<string, any> | null;
  isError: boolean;
}

async function callTool(
  ctx: ToolCtx,
  name: string,
  args: Record<string, unknown> = {},
): Promise<CallOutcome> {
  const result = await getTool(ctx, name).handler(args);
  const text = result.content[0]?.text ?? '';
  let json: Record<string, any> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object') json = parsed as Record<string, any>;
  } catch {
    json = null;
  }
  return { text, json, isError: result.isError === true };
}

function archiveOf(ctx: ToolCtx) {
  const archive = ctx.paths.archive;
  if (!archive) throw new Error('测试环境未配置归档根目录');
  return archive;
}

describe('微信聊天记录人工投递（wechat_chat_import）', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  it('内联投递：原样落盘到 wechat/raw/chat/<YYYY-MM>/、保留 CRLF、写月清单并返回计数', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const sourceDir = join(env.root, 'wechat-source');
    mkdirSync(sourceDir, { recursive: true });
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [sourceDir], layout: '3x' },
    });
    const ctx = makeCtx(env.env);
    const archive = archiveOf(ctx);
    const sha1 = sha1Of(CRLF_CONTENT);

    const res = await importWechatChat(ctx, {
      content: CRLF_CONTENT,
      group: SOURCE_GROUP,
      timeRange: TIME_RANGE,
      provider: PROVIDER,
      date: '2026-01-15',
      now: FIXED_NOW,
    });

    const expectedName = `产品群-20260115-093000-${sha1.slice(0, 8)}.txt`;
    expect(res.duplicate).toBe(false);
    expect(res.fileName).toBe(expectedName);
    expect(res.path).toBe(join(archive.wechatRaw, 'chat', '2026-01', expectedName));
    expect(res.id).toBe(`raw/chat/2026-01/${expectedName}`);
    expect(res.archiveRelPath).toBe(`wechat/raw/chat/2026-01/${expectedName}`);
    expect(res.sha1Prefix).toBe(sha1.slice(0, 8));
    expect(res.size).toBe(Buffer.byteLength(CRLF_CONTENT, 'utf8'));
    expect(res.chars).toBe(CRLF_CONTENT.length);
    expect(res.lines).toBe(2);

    // 原样落盘：字节与原始投递完全一致，CRLF 不被归一为 LF。
    expect(readFileSync(res.path).equals(Buffer.from(CRLF_CONTENT, 'utf8'))).toBe(true);
    expect(readFileSync(res.path, 'utf8')).toContain('\r\n');

    // 月清单：表头精确 + 一行记录。
    const manifestPath = chatRawManifestPath(archive, '2026-01');
    expect(res.manifestPath).toBe(manifestPath);
    expect(readFileSync(manifestPath, 'utf8').split('\n')[0]).toBe(CHAT_MANIFEST_HEADER);
    const rows = parseChatManifest(manifestPath);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      sha1,
      size: Buffer.byteLength(CRLF_CONTENT, 'utf8'),
      chars: CRLF_CONTENT.length,
      lines: 2,
      group: SOURCE_GROUP,
      timeRange: TIME_RANGE,
      provider: PROVIDER,
      archiveRelPath: `wechat/raw/chat/2026-01/${expectedName}`,
      fileName: expectedName,
      status: 'archived',
      deliveredAt: FIXED_NOW.toISOString(),
    });
    expect([...listFilesRecursive(join(archive.wechatRaw, 'chat'))].sort()).toEqual(
      ['2026-01/manifest.csv', `2026-01/${expectedName}`].sort(),
    );
    expect(listChatManifestLocations(archive)).toEqual([{ month: '2026-01', filePath: manifestPath }]);

    // 返回摘要不回传正文。
    expect(JSON.stringify(res)).not.toContain(CHAT_LINE_1);
    expect(JSON.stringify(res)).not.toContain(CHAT_LINE_2);
  });

  it('wechat_chat_import 工具：返回路径 + 计数 + rule/untrusted，不返回正文；同月重复投递去重', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const ctx = makeCtx(env.env);
    const archive = archiveOf(ctx);
    const args = {
      content: '周五下午开会\r\n请准时参加',
      group: '行政群',
      timeRange: '2026-01-10 ~ 2026-01-12',
      provider: '李四',
      date: '2026-01-12',
    };

    const first = await callTool(ctx, 'wechat_chat_import', args);
    expect(first.isError).toBe(false);
    expect(first.json?.ok).toBe(true);
    expect(first.json?.duplicate).toBe(false);
    expect(first.json?.chars).toBe((args.content as string).length);
    expect(first.json?.lines).toBe(2);
    expect(first.json?.sha1Prefix).toBe(sha1Of(args.content as string).slice(0, 8));
    expect(first.json?.path.startsWith(join(archive.wechatRaw, 'chat', '2026-01'))).toBe(true);
    expect(first.json?.rule).toContain('不自动抓取聊天记录');
    expect(first.json?.rule).toContain('不解密微信数据库');
    expect(first.json?.rule).toContain('不做 UI 自动化');
    expect(first.json?.rule).toContain('不读取微信数据目录');
    expect(first.json?.rule).toContain('聊天记录仅归档用户主动投递的内容');
    expect(first.json?.untrusted).toContain('不可信');
    expect(first.text).not.toContain('周五下午开会');
    expect(first.text).not.toContain('请准时参加');

    // 同月同内容再次投递：不重复落盘，返回既有路径并标记 duplicate。
    const second = await callTool(ctx, 'wechat_chat_import', args);
    expect(second.isError).toBe(false);
    expect(second.json?.duplicate).toBe(true);
    expect(second.json?.path).toBe(first.json?.path);
    expect(second.json?.sha1Prefix).toBe(first.json?.sha1Prefix);
    expect(second.json?.chars).toBe(first.json?.chars);
    expect(second.json?.lines).toBe(first.json?.lines);
    expect(
      listFilesRecursive(join(archive.wechatRaw, 'chat')).filter((file) => file.endsWith('.txt')),
    ).toHaveLength(1);
    expect(parseChatManifest(chatRawManifestPath(archive, '2026-01'))).toHaveLength(1);

    // 全部 wechat 工具 description 同步新口径。
    for (const tool of registerWechatTools(ctx)) {
      expect(tool.description).toContain('不自动抓取聊天记录');
      expect(tool.description).toContain('不做 UI 自动化');
      expect(tool.description).toContain('不读取微信数据目录');
      expect(tool.description).toContain('聊天记录仅归档用户主动投递的内容');
      expect(tool.description).toContain('不推断文件属于哪个聊天');
    }

    // 互斥 / 必填 / 取值校验（均不落盘）。
    const bad = (overrides: Record<string, unknown>) =>
      callTool(ctx, 'wechat_chat_import', { ...args, ...overrides });
    expect((await bad({ filePath: join(env.root, 'x.txt') })).isError).toBe(true);
    expect(
      (await callTool(ctx, 'wechat_chat_import', { group: 'g', timeRange: 'r', provider: 'p' })).isError,
    ).toBe(true);
    expect((await bad({ group: '' })).isError).toBe(true);
    expect((await bad({ timeRange: '   ' })).isError).toBe(true);
    expect((await bad({ provider: undefined })).isError).toBe(true);
    expect((await bad({ content: '   ' })).isError).toBe(true);
    expect((await bad({ date: '2026-13-40' })).isError).toBe(true);
    expect((await bad({ date: '20260112' })).isError).toBe(true);
    expect(parseChatManifest(chatRawManifestPath(archive, '2026-01'))).toHaveLength(1);

    // 会话标签复用 sanitizeSourceLabel：路径穿越字符被清洗，仍落在 wechat/raw/chat/<月>/ 内。
    const traversal = await callTool(ctx, 'wechat_chat_import', {
      content: '边界测试内容',
      group: '../../raw/evil',
      timeRange: TIME_RANGE,
      provider: '李四',
      date: '2026-01-12',
    });
    expect(traversal.isError).toBe(false);
    const traversalPath = traversal.json?.path as string;
    expect(traversalPath.startsWith(join(archive.wechatRaw, 'chat', '2026-01'))).toBe(true);
    expect(traversal.json?.fileName).not.toContain('..');
    expect(traversal.json?.fileName).not.toContain('/');
    expect(traversal.json?.fileName).not.toContain('\\');
    expect(parseChatManifest(chatRawManifestPath(archive, '2026-01'))).toHaveLength(2);

    // 审计记录 action，且不含投递正文。
    const auditLog = readFileSync(join(env.home, 'audit.log'), 'utf8');
    expect(auditLog).toContain('"action":"wechat_chat_import"');
    expect(auditLog).not.toContain('周五下午开会');
    expect(auditLog).not.toContain('请准时参加');
  });

  it('filePath 投递：仅接受 .txt/.md/.log；拒绝 .db、db_storage、sourceDirs 与超 5 MB', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const sourceDir = join(env.root, 'wechat-source');
    const incoming = join(env.root, 'incoming');
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [sourceDir], layout: '3x' },
    });
    writeFixture(join(sourceDir, 'FileStorage', 'File', '2026-01', '资料.pdf'), 'PDF-RAW', new Date().toISOString());
    const sourceTxt = join(sourceDir, 'FileStorage', 'File', '2026-01', '微信里来的.txt');
    writeFixture(sourceTxt, 'SOURCE-TXT', new Date().toISOString());

    const textFile = join(incoming, '群聊记录.txt');
    writeFixture(textFile, CRLF_CONTENT, new Date().toISOString());
    const mdFile = join(incoming, '补充.md');
    writeFixture(mdFile, 'MD-CONTENT', new Date().toISOString());
    const logFile = join(incoming, '补充.log');
    writeFixture(logFile, 'LOG-CONTENT', new Date().toISOString());
    const dbFile = join(incoming, 'message.db');
    writeFixture(dbFile, 'DB', new Date().toISOString());
    const walFile = join(incoming, 'message.db-wal');
    writeFixture(walFile, 'WAL', new Date().toISOString());
    const sqliteFile = join(incoming, 'message.sqlite');
    writeFixture(sqliteFile, 'SQLITE', new Date().toISOString());
    const pdfFile = join(incoming, '记录.pdf');
    writeFixture(pdfFile, 'PDF', new Date().toISOString());
    const pngFile = join(incoming, '聊天截图.png');
    writeFixture(pngFile, 'PNG-BYTES', new Date().toISOString());
    const hugeFile = join(incoming, '超大.txt');
    writeFileSync(hugeFile, Buffer.alloc(CHAT_IMPORT_MAX_BYTES + 1, 0x61));
    const dbStorageFile = join(env.root, 'fake-data', 'db_storage', 'msg.txt');
    writeFixture(dbStorageFile, 'DB-STORAGE-TEXT', new Date().toISOString());

    const ctx = makeCtx(env.env);
    const archive = archiveOf(ctx);
    const sourceSnapshot = snapshotTree(sourceDir);
    const incomingSnapshot = snapshotTree(incoming);

    const base = { group: SOURCE_GROUP, timeRange: TIME_RANGE, provider: PROVIDER, date: '2026-01-15' };
    const valid = await callTool(ctx, 'wechat_chat_import', { ...base, filePath: textFile });
    expect(valid.isError).toBe(false);
    // 文件投递同样原样落盘（字节一致、保留 CRLF）。
    expect(readFileSync(valid.json?.path as string).equals(Buffer.from(CRLF_CONTENT, 'utf8'))).toBe(true);
    expect(valid.json?.lines).toBe(2);
    expect(valid.json?.chars).toBe(CRLF_CONTENT.length);
    expect(valid.text).not.toContain(CHAT_LINE_1);
    // .md / .log 也允许。
    expect((await callTool(ctx, 'wechat_chat_import', { ...base, filePath: mdFile })).isError).toBe(false);
    expect((await callTool(ctx, 'wechat_chat_import', { ...base, filePath: logFile })).isError).toBe(false);

    const chatRoot = join(archive.wechatRaw, 'chat');
    const filesBeforeRejects = [...listFilesRecursive(chatRoot)].sort();
    const manifestBefore = parseChatManifest(chatRawManifestPath(archive, '2026-01')).length;
    expect(manifestBefore).toBe(3);

    const rejects: Array<[string, string, string]> = [
      [dbFile, 'message.db', '数据库'],
      [walFile, 'message.db-wal', '数据库'],
      [sqliteFile, 'message.sqlite', '数据库'],
      [pdfFile, '记录.pdf', '.txt'],
      [pngFile, '聊天截图.png', '读图'],
      [dbStorageFile, 'db_storage', 'db_storage'],
      [sourceTxt, '微信里来的.txt', 'sourceDirs'],
      [hugeFile, '超大.txt', '5 MB'],
    ];
    for (const [filePath, label, needle] of rejects) {
      const outcome = await callTool(ctx, 'wechat_chat_import', { ...base, filePath });
      expect(outcome.isError, label).toBe(true);
      expect(outcome.text, label).toContain(needle);
      expect(outcome.text, label).not.toContain('明天上午9点交材料');
    }

    // 被拒绝的投递不落盘、不动清单；源目录与投递目录零变化（硬拒绝发生在读文件之前）。
    expect([...listFilesRecursive(chatRoot)].sort()).toEqual(filesBeforeRejects);
    expect(parseChatManifest(chatRawManifestPath(archive, '2026-01')).length).toBe(manifestBefore);
    expect(snapshotTree(sourceDir)).toEqual(sourceSnapshot);
    expect(snapshotTree(incoming)).toEqual(incomingSnapshot);
  });

  it('浏览 / 导出 / 删除覆盖 chat：type=chat、export-chat 派生清单、清理 chat 清单行与派生行', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const sourceDir = join(env.root, 'wechat-source');
    writeFixture(
      join(sourceDir, 'FileStorage', 'File', '2026-01', '合同.pdf'),
      'PDF-CHAT-DOMAIN',
      new Date().toISOString(),
    );
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [sourceDir], layout: '3x' },
    });
    const ctx = makeCtx(env.env);
    const archive = archiveOf(ctx);
    const sourceSnapshot = snapshotTree(sourceDir);

    const archived = await callTool(ctx, 'wechat_archive');
    expect(archived.isError).toBe(false);
    expect(archived.json?.added).toBe(1);

    const imported = await importWechatChat(ctx, {
      content: CRLF_CONTENT,
      group: SOURCE_GROUP,
      timeRange: TIME_RANGE,
      provider: PROVIDER,
      date: '2026-01-15',
      now: FIXED_NOW,
    });
    expect(imported.duplicate).toBe(false);
    const chatId = imported.id;
    const chatRel = imported.archiveRelPath;

    // wechat_list：type=chat 只返回 chat 项；不返回正文；不做全文检索。
    const listed = await callTool(ctx, 'wechat_list', {});
    expect(listed.isError).toBe(false);
    expect(listed.json?.total).toBe(2); // 1 raw + 1 chat
    expect(listed.text).not.toContain(CHAT_LINE_1);
    expect(listed.text).not.toContain('PDF-CHAT-DOMAIN');
    const chatItems = (listed.json?.items as Array<Record<string, any>>).filter(
      (item) => item.type === 'chat',
    );
    expect(chatItems).toHaveLength(1);
    expect(chatItems[0]?.id).toBe(chatId);
    expect(chatItems[0]?.path).toBe(imported.path);
    expect(chatItems[0]?.date).toBe('2026-01-15');
    expect(chatItems[0]?.size).toBe(imported.size);
    expect(chatItems[0]?.summary).toContain(`会话「${SOURCE_GROUP}」`);
    expect(chatItems[0]?.summary).toContain('不可信');
    expect(chatItems[0]?.trusted).toBe(false);
    expect((await callTool(ctx, 'wechat_list', { type: 'chat' })).json?.total).toBe(1);
    expect((await callTool(ctx, 'wechat_list', { type: 'note' })).json?.total).toBe(0);
    expect((await callTool(ctx, 'wechat_list', { type: 'file' })).json?.total).toBe(1);
    expect(
      (await callTool(ctx, 'wechat_list', { type: 'chat', keyword: SOURCE_GROUP })).json?.total,
    ).toBe(1);
    expect(
      (await callTool(ctx, 'wechat_list', { type: 'chat', since: '2026-01-16' })).json?.total,
    ).toBe(0);
    // 聊天正文不做全文检索。
    expect(
      (await callTool(ctx, 'wechat_list', { type: 'chat', keyword: CHAT_LINE_1 })).json?.total,
    ).toBe(0);

    // wechat_export：chat 导出派生行 sourceType=export-chat，引用原样层 chat sha1 / 路径。
    const exported = await callTool(ctx, 'wechat_export', { type: 'chat' });
    expect(exported.isError).toBe(false);
    expect(exported.json?.exported).toBe(1);
    const exportPath = exported.json?.exportPath as string;
    expect(exportPath.startsWith(join(archive.wechatDerived, 'exports'))).toBe(true);
    expect(readFileSync(join(exportPath, imported.fileName)).equals(Buffer.from(CRLF_CONTENT, 'utf8'))).toBe(
      true,
    );
    const derivedManifestPath = join(archive.wechat, 'manifest.csv');
    const derivedRows = parseDerivedManifest(derivedManifestPath);
    expect(derivedRows).toHaveLength(1);
    expect(derivedRows[0]?.sourceType).toBe('export-chat');
    expect(derivedRows[0]?.rawSha1).toBe(sha1Of(CRLF_CONTENT));
    expect(derivedRows[0]?.rawArchiveRelPath).toBe(chatRel);
    expect(readFileSync(derivedManifestPath, 'utf8')).toContain('export-chat');

    // 导出目标不得写进 wechat/raw/chat（raw 例外只用于 chat 投递，不用于导出）。
    const toChatRaw = await callTool(ctx, 'wechat_export', {
      type: 'chat',
      dest: join(archive.wechatRaw, 'chat', 'evil-export'),
    });
    expect(toChatRaw.isError).toBe(true);
    expect(existsSync(join(archive.wechatRaw, 'chat', 'evil-export'))).toBe(false);

    // wechat_delete：删除 chat 文件并清理 chat 清单行（保留表头）与引用它的派生行；清单文件不可删。
    const manifestPath = chatRawManifestPath(archive, '2026-01');
    const manifestId = 'raw/chat/2026-01/manifest.csv';
    const deleted = await callTool(ctx, 'wechat_delete', { ids: [chatId, manifestId] });
    expect(deleted.isError).toBe(false);
    expect(deleted.json?.deleted).toBe(1);
    const deleteItems = deleted.json?.items as Array<Record<string, any>>;
    expect(deleteItems.find((item) => item.id === chatId)?.deleted).toBe(true);
    expect(deleteItems.find((item) => item.id === manifestId)?.reason).toBe('forbidden');
    expect(existsSync(imported.path)).toBe(false);
    expect(existsSync(manifestPath)).toBe(true);
    expect(readFileSync(manifestPath, 'utf8').split('\n')[0]).toBe(CHAT_MANIFEST_HEADER);
    expect(parseChatManifest(manifestPath)).toHaveLength(0);
    expect(readFileSync(manifestPath, 'utf8')).not.toContain(imported.fileName);
    expect(parseDerivedManifest(derivedManifestPath)).toHaveLength(0);
    expect(readFileSync(derivedManifestPath, 'utf8')).not.toContain(sha1Of(CRLF_CONTENT));
    expect((await callTool(ctx, 'wechat_list', { type: 'chat' })).json?.total).toBe(0);

    // 删除后可重新投递（同内容不再视为 duplicate）。
    const reimported = await importWechatChat(ctx, {
      content: CRLF_CONTENT,
      group: SOURCE_GROUP,
      timeRange: TIME_RANGE,
      provider: PROVIDER,
      date: '2026-01-15',
      now: FIXED_NOW,
    });
    expect(reimported.duplicate).toBe(false);
    expect(existsSync(reimported.path)).toBe(true);
    expect(parseChatManifest(manifestPath)).toHaveLength(1);

    // raw 归档不受 chat 投递影响；源目录始终零变化。
    expect(listFilesRecursive(join(archive.wechatRaw, '3x'))).toContain('2026-01/file/合同.pdf');
    expect(snapshotTree(sourceDir)).toEqual(sourceSnapshot);
  });

  it('写入防护：仅精确放行 wechat/raw/chat/ 子树，其他 raw 子目录仍拒绝', () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const sourceDir = join(env.root, 'wechat-source');
    mkdirSync(sourceDir, { recursive: true });
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [],
      wechat: { sourceDirs: [sourceDir], layout: '3x' },
    });
    const ctx = makeCtx(env.env);
    const archive = archiveOf(ctx);

    expect(checkWriteTarget(ctx, join(archive.wechatRaw, 'chat')).forbidden).toBe(false);
    expect(checkWriteTarget(ctx, join(archive.wechatRaw, 'chat', '2026-01', 'a.txt')).forbidden).toBe(false);
    expect(checkWriteTarget(ctx, join(archive.wechatRaw, 'chat', '2026-01', 'manifest.csv')).forbidden).toBe(
      false,
    );
    expect(checkWriteTarget(ctx, join(archive.wechatRaw, '3x', '2026-01', 'file', 'a.pdf')).forbidden).toBe(true);
    expect(checkWriteTarget(ctx, join(archive.wechatRaw, '4x', '2026-01', 'file', 'a.pdf')).forbidden).toBe(true);
    expect(checkWriteTarget(ctx, join(archive.wechatRaw, 'file', 'a.pdf')).forbidden).toBe(true);
    expect(checkWriteTarget(ctx, join(archive.wechatRaw, 'a.txt')).forbidden).toBe(true);
    expect(checkWriteTarget(ctx, join(archive.wechatRaw, 'chatx', 'a.txt')).forbidden).toBe(true);
    expect(checkWriteTarget(ctx, join(sourceDir, 'x.txt')).forbidden).toBe(true);
    expect(checkWriteTarget(ctx, join(archive.wechatDerived, 'x.txt')).forbidden).toBe(false);
  });
});
