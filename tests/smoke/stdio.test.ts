import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const entryPath = join(projectRoot, 'src', 'index.ts');
const memoryEntryPath = join(projectRoot, 'packages', 'memory-mcp', 'src', 'index.ts');
const imEntryPath = join(projectRoot, 'packages', 'im-archive', 'src', 'index.ts');

interface RpcMessage {
  jsonrpc?: string;
  id?: number | string;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

class StdioRpcClient {
  private readonly proc: ChildProcessWithoutNullStreams;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (reason: Error) => void }
  >();
  readonly stdoutLines: string[] = [];
  readonly stderrText: string[] = [];
  private readonly exitPromise: Promise<number | null>;

  constructor(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
    this.proc = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    this.exitPromise = new Promise<number | null>((resolveExit) => {
      this.proc.once('exit', (code, signal) => {
        for (const [, entry] of this.pending) {
          entry.reject(new Error(`进程提前退出 code=${String(code)} signal=${String(signal)}`));
        }
        this.pending.clear();
        resolveExit(code);
      });
    });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => {
      this.onStdout(chunk);
    });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk: string) => {
      this.stderrText.push(chunk);
    });
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = this.buffer.slice(0, newlineIndex).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newlineIndex + 1);
      newlineIndex = this.buffer.indexOf('\n');
      if (line.trim() === '') continue;
      this.stdoutLines.push(line);
      let message: RpcMessage;
      try {
        message = JSON.parse(line) as RpcMessage;
      } catch {
        continue;
      }
      if (typeof message.id === 'number' && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id);
        if (!entry) continue;
        this.pending.delete(message.id);
        if (message.error) entry.reject(new Error(message.error.message ?? 'JSON-RPC error'));
        else entry.resolve(message.result ?? {});
      }
    }
  }

  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId;
    this.nextId += 1;
    const payload: Record<string, unknown> = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;
    return new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const payload: Record<string, unknown> = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async closeAndWait(timeoutMs = 5000): Promise<number | null> {
    this.proc.stdin.end();
    return await new Promise<number | null>((resolveExit) => {
      const timer = setTimeout(() => {
        this.proc.kill();
        resolveExit(null);
      }, timeoutMs);
      void this.exitPromise.then((code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });
  }

  kill(): void {
    if (!this.proc.killed) this.proc.kill();
  }
}

function prepareEnv(): { tempRoot: string; env: NodeJS.ProcessEnv } {
  const tempRoot = mkdtempSync(join(tmpdir(), 'aa-smoke-'));
  const home = join(tempRoot, 'home');
  const inbox = join(tempRoot, 'inbox');
  const configPath = join(tempRoot, 'config.json');
  mkdirSync(home, { recursive: true });
  writeFileSync(
    configPath,
    JSON.stringify({ inboxProjectRoot: inbox, accounts: [] }),
    'utf8',
  );
  return { tempRoot, env: { ...process.env, AA_HOME: home, AA_CONFIG: configPath, AA_UNATTENDED: '' } };
}

function prepareImEnv(): { tempRoot: string; env: NodeJS.ProcessEnv } {
  const tempRoot = mkdtempSync(join(tmpdir(), 'im-smoke-'));
  const home = join(tempRoot, 'home');
  const inbox = join(tempRoot, 'inbox');
  const configPath = join(tempRoot, 'config.json');
  mkdirSync(home, { recursive: true });
  writeFileSync(
    configPath,
    JSON.stringify({
      inboxProjectRoot: inbox,
      wechat: { sourceDirs: [], layout: '3x' },
      qq: { sourceDirs: [] },
    }),
    'utf8',
  );
  return { tempRoot, env: { ...process.env, AA_HOME: home, AA_CONFIG: configPath, AA_UNATTENDED: '' } };
}

function prepareMemoryEnv(): { tempRoot: string; env: NodeJS.ProcessEnv } {
  const tempRoot = mkdtempSync(join(tmpdir(), 'memory-smoke-'));
  const configPath = join(tempRoot, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      globalDir: join(tempRoot, 'memory'),
      auditFile: join(tempRoot, 'audit.log'),
      memory: { maxLines: 300, maxBytes: 25600 },
    }),
    'utf8',
  );
  // 无项目根场景：MEMORY_PROJECT_ROOT 指向不存在的目录，项目层应报告 available:false 并给出原因。
  return {
    tempRoot,
    env: {
      ...process.env,
      MEMORY_MCP_CONFIG: configPath,
      MEMORY_PROJECT_ROOT: join(tempRoot, 'no-such-project'),
      AA_UNATTENDED: '',
    },
  };
}

describe('stdio MCP 冒烟（源码经 tsx 启动）', () => {
  let tempRoot = '';
  let client: StdioRpcClient | null = null;

  afterEach(() => {
    client?.kill();
    client = null;
    if (tempRoot !== '') {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = '';
    }
  });

  it('initialize → tools/list 为已注册工具集合 → tools/call status → stdout 纯 JSON-RPC 且干净退出', async () => {
    const prepared = prepareEnv();
    tempRoot = prepared.tempRoot;
    client = new StdioRpcClient(process.execPath, ['--import', 'tsx', entryPath], {
      cwd: projectRoot,
      env: prepared.env,
    });

    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'aa-smoke', version: '0.0.0' },
    });
    const serverInfo = init.serverInfo as { name?: string } | undefined;
    expect(serverInfo?.name).toBe('admin-assistant');
    expect(init.capabilities).toBeTruthy();

    client.notify('notifications/initialized');

    const list = await client.request('tools/list', {});
    const tools = list.tools as
      | Array<{ name: string; description?: string; inputSchema?: { type?: string } }>
      | undefined;
    expect(Array.isArray(tools)).toBe(true);
    // 工具清单 = 邮箱 server 8 个工具（status + mail 6 + memory_handoff）；IM 归档见 packages/im-archive；
    // 必须与预期集合完全一致：不允许清单外工具、不允许重名、不允许缺失。
    const names = tools?.map((tool) => tool.name) ?? [];
    const expectedToolNames = [
      'status',
      'mail_sync',
      'mail_list',
      'mail_search',
      'mail_delete',
      'mail_export',
      'mail_auth',
      'memory_handoff',
    ];
    expect([...names].sort()).toEqual([...expectedToolNames].sort());
    const statusTool = tools?.find((tool) => tool.name === 'status');
    expect(statusTool?.inputSchema?.type).toBe('object');
    expect(typeof statusTool?.description).toBe('string');

    const call = await client.request('tools/call', { name: 'status', arguments: {} });
    expect(call.isError).not.toBe(true);
    const content = call.content as Array<{ type: string; text: string }> | undefined;
    expect(content?.[0]?.type).toBe('text');
    const summary = JSON.parse(content?.[0]?.text ?? '{}') as {
      configured?: boolean;
      archive?: { root?: string } | null;
      accounts?: unknown[];
      pendingIssues?: unknown[];
    };
    expect(summary.configured).toBe(true);
    expect(summary.archive?.root).toBe(join(tempRoot, 'inbox', 'resources', '文档汇总'));
    expect(summary.accounts).toEqual([]);
    expect(Array.isArray(summary.pendingIssues)).toBe(true);

    const exitCode = await client.closeAndWait();
    expect(exitCode).toBe(0);

    expect(client.stdoutLines.length).toBeGreaterThanOrEqual(3);
    const parsed = client.stdoutLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const message of parsed) {
      expect(message.jsonrpc).toBe('2.0');
    }
    const responses = parsed.filter((message) => message.id !== undefined);
    expect(responses.length).toBe(3);
  });

  it('记忆 server：initialize → tools/list 为 5 个记忆工具 → memory_index 可调用 → 干净退出', async () => {
    const prepared = prepareMemoryEnv();
    tempRoot = prepared.tempRoot;
    client = new StdioRpcClient(process.execPath, ['--import', 'tsx', memoryEntryPath], {
      cwd: projectRoot,
      env: prepared.env,
    });

    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'memory-smoke', version: '0.0.0' },
    });
    const serverInfo = init.serverInfo as { name?: string } | undefined;
    expect(serverInfo?.name).toBe('memory');

    client.notify('notifications/initialized');

    const list = await client.request('tools/list', {});
    const tools = list.tools as Array<{ name: string }> | undefined;
    const names = tools?.map((tool) => tool.name) ?? [];
    expect([...names].sort()).toEqual(
      ['memory_compact', 'memory_index', 'memory_read', 'memory_search', 'memory_write'].sort(),
    );

    const call = await client.request('tools/call', { name: 'memory_index', arguments: {} });
    expect(call.isError).not.toBe(true);
    const content = call.content as Array<{ type: string; text: string }> | undefined;
    expect(content?.[0]?.type).toBe('text');
    const indexResult = JSON.parse(content?.[0]?.text ?? '{}') as {
      currentProject?: unknown;
      currentProjectReason?: unknown;
      project?: { available?: boolean; reason?: unknown };
      warnings?: unknown[];
    };
    expect(indexResult.currentProject).toBe(null);
    expect(indexResult.project?.available).toBe(false);
    const reasonText = `${String(indexResult.currentProjectReason ?? '')}\n${String(
      indexResult.project?.reason ?? '',
    )}\n${(indexResult.warnings ?? []).join('\n')}`;
    expect(reasonText).toContain('MEMORY_PROJECT_ROOT');

    const exitCode = await client.closeAndWait();
    expect(exitCode).toBe(0);

    const parsed = client.stdoutLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const message of parsed) {
      expect(message.jsonrpc).toBe('2.0');
    }
    expect(parsed.filter((message) => message.id !== undefined).length).toBe(3);
  });

  it('IM 归档 server：initialize → tools/list 为 13 个 IM 工具 → status 可调用 → 干净退出', async () => {
    const prepared = prepareImEnv();
    tempRoot = prepared.tempRoot;
    client = new StdioRpcClient(process.execPath, ['--import', 'tsx', imEntryPath], {
      cwd: projectRoot,
      env: prepared.env,
    });

    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'im-smoke', version: '0.0.0' },
    });
    const serverInfo = init.serverInfo as { name?: string } | undefined;
    expect(serverInfo?.name).toBe('im-archive');

    client.notify('notifications/initialized');

    const list = await client.request('tools/list', {});
    const tools = list.tools as Array<{ name: string }> | undefined;
    const names = tools?.map((tool) => tool.name) ?? [];
    expect([...names].sort()).toEqual(
      [
        'status',
        'wechat_archive',
        'wechat_list',
        'wechat_delete',
        'wechat_export',
        'wechat_note',
        'wechat_chat_import',
        'qq_archive',
        'qq_list',
        'qq_export',
        'qq_delete',
        'qq_note',
        'qq_chat_import',
      ].sort(),
    );

    const call = await client.request('tools/call', { name: 'status', arguments: {} });
    expect(call.isError).not.toBe(true);
    const content = call.content as Array<{ type: string; text: string }> | undefined;
    expect(content?.[0]?.type).toBe('text');
    const summary = JSON.parse(content?.[0]?.text ?? '{}') as {
      configured?: boolean;
      archive?: { root?: string } | null;
      baseline?: { wechat?: { exists?: boolean }; qq?: { exists?: boolean } } | null;
      pendingIssues?: unknown[];
    };
    expect(summary.configured).toBe(true);
    expect(summary.archive?.root).toBe(join(tempRoot, 'inbox', 'resources', '文档汇总'));
    expect(summary.baseline?.wechat?.exists).toBe(false);
    expect(summary.baseline?.qq?.exists).toBe(false);
    expect(Array.isArray(summary.pendingIssues)).toBe(true);

    const exitCode = await client.closeAndWait();
    expect(exitCode).toBe(0);

    const parsed = client.stdoutLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const message of parsed) {
      expect(message.jsonrpc).toBe('2.0');
    }
    expect(parsed.filter((message) => message.id !== undefined).length).toBe(3);
  });
});
