#!/usr/bin/env node
import { redact } from '../../shared/guard.js';
import { createImContext, startServer } from './runtime.js';
import { registerAllImTools } from './tools/index.js';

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
  // 装配顺序：加载 IM 域配置 → createPaths → createAudit → createGuard（拒绝名单为空）→ createConfigState。
  const ctx = createImContext(process.env);
  const tools = registerAllImTools(ctx);
  const handle = await startServer(ctx, tools);

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    try {
      await handle.close();
    } catch (err) {
      process.stderr.write(
        `[im-archive] 关闭失败：${redact(err instanceof Error ? err.message : err)}\n`,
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
    `[im-archive] 启动失败：${redact(err instanceof Error ? err.message : err)}\n`,
  );
  process.exitCode = 1;
});
