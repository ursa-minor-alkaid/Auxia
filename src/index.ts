#!/usr/bin/env node
import { loadConfig } from './core/config.js';
import { createConfigState, createPaths } from './core/paths.js';
import { createAudit } from './core/audit.js';
import { createGuard, redact } from './core/guard.js';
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

async function main(): Promise<void> {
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
