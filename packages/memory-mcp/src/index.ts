#!/usr/bin/env node
import { redact } from '../../shared/guard.js';
import { createMemoryContext, startMemoryServer } from './runtime.js';
import { cleanupStaleLock } from './service.js';
import { registerMemoryTools } from './tools.js';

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
  const ctx = createMemoryContext(process.env);
  try {
    cleanupStaleLock(ctx.config.globalDir);
  } catch (err) {
    process.stderr.write(
      `[memory-mcp] 清理陈旧锁失败：${redact(err instanceof Error ? err.message : err)}\n`,
    );
  }
  const tools = registerMemoryTools(ctx);
  const handle = await startMemoryServer(ctx, tools);

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    try {
      await handle.close();
    } catch (err) {
      process.stderr.write(
        `[memory-mcp] 关闭失败：${redact(err instanceof Error ? err.message : err)}\n`,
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
    `[memory-mcp] 启动失败：${redact(err instanceof Error ? err.message : err)}\n`,
  );
  process.exitCode = 1;
});
