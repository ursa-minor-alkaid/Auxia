// 配置热加载：每次 runTool 前按修改时间与大小检查；有效则原地更新 config / paths，无效则沿用旧配置并记录原因。
import { statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runTool } from '../../src/server.js';
import { registerStatusTools } from '../../src/tools/status.js';
import type { ToolDef, ToolCtx } from '../../src/tools/types.js';
import { makeCtx, makeTestEnv, writeJson, type TestEnv } from './helpers.js';

interface StatusJson {
  configured: boolean;
  config: {
    path: string;
    error?: string;
    loaded_at: string;
    mtime: string | null;
    reload_error: string | null;
  };
  archive: { root: string } | null;
  accounts: Array<{ id: string }>;
  pendingIssues: string[];
}

describe('配置热加载（runTool 入口）', () => {
  const envs: TestEnv[] = [];

  afterEach(() => {
    for (const env of envs.splice(0)) env.cleanup();
  });

  function setup(): { env: TestEnv; ctx: ToolCtx; statusTool: ToolDef } {
    const env = makeTestEnv();
    envs.push(env);
    const ctx = makeCtx(env.env);
    const statusTool = registerStatusTools(ctx)[0]!;
    return { env, ctx, statusTool };
  }

  async function callStatus(ctx: ToolCtx, tool: ToolDef): Promise<{ text: string; json: StatusJson; isError?: boolean }> {
    const result = await runTool(ctx, tool, {});
    const text = result.content[0]?.text ?? '';
    return { text, json: JSON.parse(text) as StatusJson, isError: result.isError };
  }

  it('修改配置新增账号与 inboxProjectRoot 后下一次调用即生效（原地更新对象）；非法配置沿用旧配置并在 status 报告原因；改回后恢复', async () => {
    const { env, ctx, statusTool } = setup();
    const configRef = ctx.config;
    const pathsRef = ctx.paths;

    const first = await callStatus(ctx, statusTool);
    expect(first.isError).toBeUndefined();
    expect(first.json.configured).toBe(true);
    expect(first.json.accounts).toEqual([]);
    expect(first.json.archive?.root).toBe(join(env.inbox, 'resources', '文档汇总'));
    expect(typeof first.json.config.loaded_at).toBe('string');
    expect(typeof first.json.config.mtime).toBe('string');
    expect(first.json.config.reload_error).toBeNull();

    await new Promise((resolve) => setTimeout(resolve, 15));
    const inbox2 = join(env.root, 'inbox-project-2');
    const validAfterChange = {
      inboxProjectRoot: inbox2,
      accounts: [{ id: 'new-acc', provider: 'gmail' }],
      wechat: { sourceDirs: [], layout: '4x' },
    };
    writeJson(env.configPath, validAfterChange);

    const second = await callStatus(ctx, statusTool);
    expect(second.json.configured).toBe(true);
    expect(second.json.accounts.map((item) => item.id)).toEqual(['new-acc']);
    expect(second.json.archive?.root).toBe(join(inbox2, 'resources', '文档汇总'));
    expect(second.json.config.reload_error).toBeNull();
    expect(second.json.config.loaded_at).not.toBe(first.json.config.loaded_at);
    // 引用保持原地更新，工具闭包无需重新注册
    expect(ctx.config).toBe(configRef);
    expect(ctx.paths).toBe(pathsRef);
    expect(ctx.config.inboxProjectRoot).toBe(inbox2);
    expect(ctx.paths.archive?.root).toBe(join(inbox2, 'resources', '文档汇总'));
    const loadedAfterValid = second.json.config.loaded_at;

    // 写入非法配置（provider 非法）：下一次工具仍按旧配置执行，status 报告原因且加载时间不变
    await new Promise((resolve) => setTimeout(resolve, 15));
    writeJson(env.configPath, {
      inboxProjectRoot: join(env.root, 'inbox-should-not-use'),
      accounts: [{ id: 'bad-acc', provider: 'not-a-provider' }],
      wechat: { sourceDirs: [], layout: '4x' },
    });
    const invalid = await callStatus(ctx, statusTool);
    expect(invalid.isError).toBeUndefined();
    expect(invalid.json.configured).toBe(true);
    expect(invalid.json.accounts.map((item) => item.id)).toEqual(['new-acc']);
    expect(invalid.json.archive?.root).toBe(join(inbox2, 'resources', '文档汇总'));
    expect(invalid.json.config.loaded_at).toBe(loadedAfterValid);
    expect(invalid.json.config.reload_error).toBeTruthy();
    expect(invalid.json.config.reload_error).toContain('provider');
    expect(invalid.json.config.reload_error).not.toContain('not-a-provider');
    expect(invalid.json.pendingIssues.join('\n')).toContain('配置重载失败');
    expect(ctx.config.inboxProjectRoot).toBe(inbox2);
    expect(ctx.paths.archive?.root).toBe(join(inbox2, 'resources', '文档汇总'));

    // 非法配置未变时再次调用：仍沿用旧配置，原因保留
    const invalidAgain = await callStatus(ctx, statusTool);
    expect(invalidAgain.json.config.loaded_at).toBe(loadedAfterValid);
    expect(invalidAgain.json.config.reload_error).toContain('provider');
    expect(invalidAgain.json.accounts.map((item) => item.id)).toEqual(['new-acc']);

    // 改回合法配置：恢复重载并清空失败原因
    await new Promise((resolve) => setTimeout(resolve, 15));
    writeJson(env.configPath, {
      inboxProjectRoot: inbox2,
      accounts: [
        { id: 'new-acc', provider: 'gmail' },
        { id: 'second-acc', provider: 'imap' },
      ],
      wechat: { sourceDirs: [], layout: '4x' },
    });
    const recovered = await callStatus(ctx, statusTool);
    expect(recovered.json.configured).toBe(true);
    expect(recovered.json.accounts.map((item) => item.id)).toEqual(['new-acc', 'second-acc']);
    expect(recovered.json.config.reload_error).toBeNull();
    expect(recovered.json.config.loaded_at).not.toBe(loadedAfterValid);
    expect(recovered.json.pendingIssues.join('\n')).not.toContain('配置重载失败');
  });

  it('配置文件修改时间与大小都没变化时不会重复读取（内容改了但 mtime/大小不变仍用旧配置）', async () => {
    const env = makeTestEnv();
    envs.push(env);
    const base = {
      inboxProjectRoot: env.inbox,
      accounts: [{ id: 'acc-aaaaaaaa', provider: 'gmail' }],
      wechat: { sourceDirs: [], layout: '3x' },
    };
    writeJson(env.configPath, base);
    const ctx = makeCtx(env.env);
    const statusTool = registerStatusTools(ctx)[0]!;

    const first = await callStatus(ctx, statusTool);
    expect(first.json.accounts.map((item) => item.id)).toEqual(['acc-aaaaaaaa']);
    const statBefore = statSync(env.configPath);
    const mtimeMs = Math.trunc(statBefore.mtimeMs);
    const sizeBefore = statBefore.size;

    // 同大小替换内容（账号 id 等长）并还原修改时间：签名不变
    writeJson(env.configPath, {
      ...base,
      accounts: [{ id: 'acc-bbbbbbbb', provider: 'gmail' }],
    });
    const statAfterWrite = statSync(env.configPath);
    expect(statAfterWrite.size).toBe(sizeBefore);
    utimesSync(env.configPath, new Date(mtimeMs), new Date(mtimeMs));
    const restored = statSync(env.configPath);
    // 若文件系统未能还原到同一毫秒，则跳过“不重读”断言（当前 Windows 临时目录应一致）
    if (Math.trunc(restored.mtimeMs) === mtimeMs && restored.size === sizeBefore) {
      const second = await callStatus(ctx, statusTool);
      expect(second.json.accounts.map((item) => item.id)).toEqual(['acc-aaaaaaaa']);
      expect(ctx.config.accounts[0]?.id).toBe('acc-aaaaaaaa');
      expect(second.json.config.loaded_at).toBe(first.json.config.loaded_at);
    }

    // 真正修改大小/时间后才会重载
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [
        { id: 'acc-bbbbbbbb', provider: 'gmail' },
        { id: 'acc-cccccccc', provider: 'imap' },
      ],
      wechat: { sourceDirs: [], layout: '3x' },
    });
    const third = await callStatus(ctx, statusTool);
    expect(third.json.accounts.map((item) => item.id)).toEqual(['acc-bbbbbbbb', 'acc-cccccccc']);
  });

  it('status 描述写明改配置后无需重启与重载失败沿用上次有效配置', () => {
    const { statusTool } = setup();
    expect(statusTool.description).toContain('改配置后无需重启');
    expect(statusTool.description).toContain('沿用上次有效配置');
  });
});
