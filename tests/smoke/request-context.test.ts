// 工具请求上下文：ToolDef.handler 收到 req；请求带进度令牌时 notify 发 notifications/progress 且 progress 单调递增；失败只记录不抛出。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildToolRequestContext, runTool, type McpRequestContextLike } from '../../src/server.js';
import type { ToolDef, ToolReq } from '../../src/tools/types.js';
import { makeCtx, makeTestEnv } from '../core/helpers.js';

describe('工具请求上下文（signal / 进度通知）', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    vi.restoreAllMocks();
  });

  it('ToolDef.handler 能收到 req（runTool 透传）', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const ctx = makeCtx(env.env);
    const seen: Array<ToolReq | undefined> = [];
    const def: ToolDef = {
      name: 'echo',
      description: 'echo',
      inputSchema: { type: 'object' },
      handler: async (_args, req) => {
        seen.push(req);
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
      },
    };
    const controller = new AbortController();
    const req: ToolReq = { signal: controller.signal, onProgress: () => undefined };
    const result = await runTool(ctx, def, {}, req);
    expect(result.isError).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(req);
    expect(seen[0]?.signal).toBe(controller.signal);

    // 旧调用方式（不传 req）仍可用
    const result2 = await runTool(ctx, def, {});
    expect(result2.isError).toBeUndefined();
    expect(seen[1]).toBeUndefined();
  });

  it('带进度令牌时 onProgress 调用 mcpReq.notify 发 notifications/progress，且 progress 单调递增', () => {
    const notifications: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const notify = vi.fn(async (notification: { method: string; params?: Record<string, unknown> }) => {
      notifications.push(notification);
    });
    const signal = new AbortController().signal;
    const serverCtx: McpRequestContextLike = {
      mcpReq: { signal, _meta: { progressToken: 'tok-1' }, notify },
    };
    const req = buildToolRequestContext(serverCtx, () => undefined);
    expect(req.signal).toBe(signal);
    expect(typeof req.onProgress).toBe('function');

    req.onProgress?.(20, 100, '同步中');
    req.onProgress?.(5); // 小于上次 → 递增到 21
    req.onProgress?.(25);

    expect(notify).toHaveBeenCalledTimes(3);
    expect(notifications[0]).toEqual({
      method: 'notifications/progress',
      params: { progressToken: 'tok-1', progress: 20, total: 100, message: '同步中' },
    });
    expect(notifications[1]?.params).toEqual({ progressToken: 'tok-1', progress: 21 });
    expect(notifications[2]?.params).toEqual({ progressToken: 'tok-1', progress: 25 });
  });

  it('请求不带进度令牌时不提供 onProgress，且不调用 notify', () => {
    const notify = vi.fn(async () => undefined);
    const signal = new AbortController().signal;
    const serverCtx: McpRequestContextLike = { mcpReq: { signal, _meta: {}, notify } };
    const req = buildToolRequestContext(serverCtx, () => undefined);
    expect(req.signal).toBe(signal);
    expect(req.onProgress).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();

    const noMeta = buildToolRequestContext({ mcpReq: { notify } }, () => undefined);
    expect(noMeta.onProgress).toBeUndefined();
    expect(noMeta.signal).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
  });

  it('notify 同步抛错或异步拒绝时只记录、不抛出', async () => {
    const logs: string[] = [];
    const syncThrow = buildToolRequestContext(
      {
        mcpReq: {
          _meta: { progressToken: 'tok-sync' },
          notify: () => {
            throw new Error('sync notify failed');
          },
        },
      },
      (message) => logs.push(message),
    );
    expect(() => syncThrow.onProgress?.(10)).not.toThrow();
    expect(logs.join('\n')).toContain('进度通知发送失败');
    expect(logs.join('\n')).toContain('sync notify failed');

    const asyncLogs: string[] = [];
    const asyncReject = buildToolRequestContext(
      {
        mcpReq: {
          _meta: { progressToken: 'tok-async' },
          notify: async () => {
            throw new Error('async notify failed');
          },
        },
      },
      (message) => asyncLogs.push(message),
    );
    expect(() => asyncReject.onProgress?.(1)).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(asyncLogs.join('\n')).toContain('进度通知发送失败');
    expect(asyncLogs.join('\n')).toContain('async notify failed');
  });

  it('mail_sync 每处理 20 封调用一次 onProgress（累计已处理数）', async () => {
    const { setProviderOverride, clearProviderOverrides } = await import('../../src/mail/providers/index.js');
    const { createGmailProvider } = await import('../../src/mail/providers/gmail.js');
    const { makeMailTestEnv, makeSimpleMail } = await import('../mail/fixtures.js');
    const { registerMailTools } = await import('../../src/tools/mail.js');
    const ids = Array.from({ length: 45 }, (_, i) => `prog-${i + 1}`);
    const env = makeMailTestEnv((testEnv) => [
      {
        id: 'gmail-progress',
        provider: 'gmail',
        address: 'me@example.com',
        secretRef: { type: 'file', path: `${testEnv.home}/tokens/gmail-progress.json` },
        oauth: { clientId: 'dummy-client-id' },
      },
    ]);
    cleanups.push(env.cleanup);
    const messages = new Map<string, Buffer>();
    for (const id of ids) {
      messages.set(id, makeSimpleMail({ messageId: `${id}@example.com`, subject: id, text: id }));
    }
    setProviderOverride(
      'gmail-progress',
      createGmailProvider({
        getProfile: async () => ({ historyId: '100' }),
        listHistory: async () => ({ messageIds: [], lastHistoryId: '100' }),
        listMessageIds: async () => ids,
        getRaw: async (id) => ({ raw: messages.get(id)! }),
      }),
    );
    try {
      const tool = registerMailTools(env.ctx).find((item) => item.name === 'mail_sync')!;
      const progress: number[] = [];
      const result = await tool.handler(
        { mode: 'archive' },
        {
          onProgress: (value) => progress.push(value),
        },
      );
      expect(result.isError).toBeUndefined();
      const json = JSON.parse(result.content[0]?.text ?? '{}') as { added: number; hasMore: boolean };
      expect(json.added).toBe(45);
      expect(json.hasMore).toBe(false);
      expect(progress).toEqual([20, 40]);
    } finally {
      clearProviderOverrides();
    }
  });
});
