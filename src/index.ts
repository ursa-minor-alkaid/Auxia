#!/usr/bin/env node
import { loadConfig } from './core/config.js';
import { createConfigState, createPaths } from './core/paths.js';
import { createAudit } from './core/audit.js';
import { createGuard, redact } from './core/guard.js';
import { runM365DeviceAuthTerminal, runM365LoopbackAuthTerminal } from './mail/m365-auth.js';
import { openExternalBrowser } from './mail/oauth.js';
import { registerAllTools } from './tools/index.js';
import { startServer } from './server.js';
import type { ToolCtx } from './tools/types.js';

// 任何日志必须走 stderr；stdout 只允许输出 JSON-RPC。
console.log = (...args: unknown[]): void => {
  console.error(...args);
};
console.info = (...args: unknown[]): void => {
  console.error(...args);
};
console.warn = (...args: unknown[]): void => {
  console.error(...args);
};
console.debug = (...args: unknown[]): void => {
  console.error(...args);
};

interface AuthCliRequest {
  accountId: string;
  loopback: boolean;
}

/** 解析 `--auth <accountId>` / `--auth=<accountId>` 与 `--loopback`（存在时不启动 MCP stdio，在终端跑授权流程）。 */
function parseAuthArg(argv: string[]): AuthCliRequest | null {
  let found = false;
  let accountId = '';
  let loopback = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--auth') {
      found = true;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        accountId = next.trim();
        i += 1;
      }
    } else if (arg.startsWith('--auth=')) {
      found = true;
      accountId = arg.slice('--auth='.length).trim();
    } else if (arg === '--loopback') {
      loopback = true;
    }
  }
  return found ? { accountId, loopback } : null;
}

/** 终端授权入口（exe --auth / CLI 共用 m365-auth 的同一函数）；绝不打印任何令牌。 */
async function runAuthCli(accountIdRaw: string, loopback: boolean): Promise<void> {
  const accountId = accountIdRaw.trim();
  if (accountId === '') {
    process.stderr.write('用法：admin-assistant --auth <accountId> [--loopback]\n');
    process.exitCode = 1;
    return;
  }
  const config = loadConfig(process.env);
  if (!config.configured) {
    process.stderr.write(`未配置：${config.error ?? '缺少 config.json'}\n`);
    process.exitCode = 1;
    return;
  }
  const account = config.accounts.find((item) => item.id === accountId);
  if (!account) {
    process.stderr.write(`未找到账号：${accountId}\n`);
    process.exitCode = 1;
    return;
  }
  if (account.provider !== 'm365') {
    process.stderr.write(`--auth 仅支持 m365 账号（当前账号 provider=${account.provider}）\n`);
    process.exitCode = 1;
    return;
  }
  const paths = createPaths(config, process.env);
  const audit = createAudit(paths.home.auditLog);
  const guard = createGuard({ audit, env: process.env });
  const configState = createConfigState(paths.home.configFile);
  const ctx: ToolCtx = { config, paths, audit, guard, configState };
  const ensured = await paths.ensure(['mail']);
  const failed = ensured.failed.find((item) => item.path === paths.home.tokens);
  if (failed) {
    process.stderr.write('tokens 目录不可用，请检查 ~/.admin-assistant 的磁盘与权限\n');
    process.exitCode = 1;
    return;
  }
  const methodLabel = loopback ? 'loopback' : 'device';
  try {
    const { tokenPath } = loopback
      ? await runM365LoopbackAuthTerminal(ctx, account, { openBrowser: openExternalBrowser })
      : await runM365DeviceAuthTerminal(ctx, account);
    try {
      audit.record({
        action: 'mail_auth',
        target: account.id,
        result: 'ok',
        detail: `provider=m365 method=${methodLabel}`,
      });
    } catch {
      // 审计写入失败不影响授权结果
    }
    process.stdout.write(`授权完成，token 已保存到：${tokenPath}\n`);
  } catch (err) {
    const message = guard.redact(err instanceof Error ? err.message : String(err));
    try {
      audit.record({
        action: 'mail_auth',
        target: account.id,
        result: 'error',
        detail: `method=${methodLabel} ${message}`,
      });
    } catch {
      // 审计写入失败不影响错误回报
    }
    process.stderr.write(`授权失败：${message}\n`);
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const authRequest = parseAuthArg(process.argv.slice(1));
  if (authRequest) {
    await runAuthCli(authRequest.accountId, authRequest.loopback);
    return;
  }

  const config = loadConfig(process.env);
  const paths = createPaths(config, process.env);
  const audit = createAudit(paths.home.auditLog);
  const guard = createGuard({ audit, env: process.env });
  const configState = createConfigState(paths.home.configFile);
  const ctx: ToolCtx = { config, paths, audit, guard, configState };

  const tools = registerAllTools(ctx);
  const handle = await startServer(ctx, tools);

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    try {
      await handle.close();
    } catch (err) {
      process.stderr.write(
        `[admin-assistant] 关闭失败：${redact(err instanceof Error ? err.message : err)}\n`,
      );
    }
  };

  const shutdownAndExit = (): void => {
    const fallback = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1500);
      timer.unref();
    });
    void Promise.race([shutdown(), fallback]).finally(() => {
      process.exit(0);
    });
  };

  process.once('SIGINT', shutdownAndExit);
  process.once('SIGTERM', shutdownAndExit);
  process.stdin.once('end', shutdownAndExit);
  process.stdin.once('close', shutdownAndExit);

  // serveStdio 已接管 stdin/stdout；stdin 关闭或收到信号后干净退出。
}

main().catch((err: unknown) => {
  process.stderr.write(
    `[admin-assistant] 启动失败：${redact(err instanceof Error ? err.message : err)}\n`,
  );
  process.exitCode = 1;
});
