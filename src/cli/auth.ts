#!/usr/bin/env node
// 交互式邮箱授权 CLI（不暴露为 MCP 工具）：
//   node --import tsx src/cli/auth.ts <accountId> [--client-id <应用程序(客户端) ID>]
// 只做 OAuth 授权并把 token 落盘到账号 secretRef 指定的 token 文件；绝不打印任何 token / 授权码。
import { loadConfig } from '../core/config.js';
import { createConfigState, createPaths } from '../core/paths.js';
import { createAudit } from '../core/audit.js';
import { createGuard, redact } from '../core/guard.js';
import { runAccountAuth } from '../mail/oauth.js';
import { extractAuthErrorText, formatOutlookAuthError } from '../mail/outlook-setup.js';
import type { ToolCtx } from '../tools/types.js';

const USAGE =
  '用法：node --import tsx src/cli/auth.ts <accountId> [--client-id <应用程序(客户端) ID>] [--device | --loopback]';

function parseArgs(argv: string[]): {
  accountId: string;
  clientIdFlag?: string;
  device: boolean;
  loopback: boolean;
} {
  let accountId = '';
  let clientIdFlag: string | undefined;
  let device = false;
  let loopback = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--client-id') {
      clientIdFlag = (argv[i + 1] ?? '').trim();
      i += 1;
    } else if (arg.startsWith('--client-id=')) {
      clientIdFlag = arg.slice('--client-id='.length).trim();
    } else if (arg === '--device') {
      device = true;
    } else if (arg === '--loopback') {
      loopback = true;
    } else if (!arg.startsWith('--') && accountId === '') {
      accountId = arg.trim();
    }
  }
  return { accountId, ...(clientIdFlag === undefined ? {} : { clientIdFlag }), device, loopback };
}

async function main(): Promise<void> {
  const { accountId, clientIdFlag, device, loopback } = parseArgs(process.argv.slice(2));
  if (accountId === '') {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  const config = loadConfig(process.env);
  if (!config.configured) {
    console.error(`未配置：${config.error ?? '缺少 config.json'}`);
    process.exitCode = 1;
    return;
  }
  const account = config.accounts.find((item) => item.id === accountId);
  if (!account) {
    console.error(`未找到账号：${accountId}`);
    process.exitCode = 1;
    return;
  }

  const paths = createPaths(config, process.env);
  const audit = createAudit(paths.home.auditLog);
  const guard = createGuard({ audit, env: process.env });
  const configState = createConfigState(paths.home.configFile);
  const ctx: ToolCtx = { config, paths, audit, guard, configState };
  const ensured = await paths.ensure();
  const failed = ensured.failed.find((item) => item.path === paths.home.tokens);
  if (failed) {
    console.error('tokens 目录不可用，请检查 ~/.admin-assistant 的磁盘与权限');
    process.exitCode = 1;
    return;
  }

  try {
    const result = await runAccountAuth(ctx, account, {
      ...(clientIdFlag !== undefined ? { clientIdFlag } : {}),
      ...(device ? { device: true } : {}),
      ...(loopback ? { loopback: true } : {}),
      isTTY: Boolean(process.stdin.isTTY),
      input: process.stdin,
      output: process.stdout,
    });
    if (result.kind === 'imap') {
      console.log(result.message);
      return;
    }
    if (result.kind === 'cancelled') {
      console.log('已取消授权。');
      return;
    }
    audit.record({ action: 'mail_auth', target: account.id, result: 'ok', detail: `provider=${result.kind}` });
    console.log(`授权完成，token 已保存到：${result.tokenPath}`);
  } catch (err) {
    const raw = extractAuthErrorText(err);
    const message = account.provider === 'outlook' ? formatOutlookAuthError(raw) : raw;
    process.stderr.write(`授权失败：${redact(message)}\n`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  const message = redact(err instanceof Error ? err.message : String(err));
  process.stderr.write(`授权失败：${message}\n`);
  process.exitCode = 1;
});
