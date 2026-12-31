// 打包产物冒烟：分别 spawn 邮箱 / IM 归档 / 记忆三个 server 的产物（SEA exe 或退化方案的 .cmd 启动器），
// 完成 initialize / tools/list / 一次 tools/call，验证 stdout 纯 JSON-RPC 与干净退出。
// 运行前需先执行 npm run build。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const distDir = join(projectRoot, 'dist');
const exeSuffix = process.platform === 'win32' ? '.exe' : '';

const ADMIN_TOOLS = [
  'status',
  'mail_sync',
  'mail_list',
  'mail_search',
  'mail_delete',
  'mail_export',
  'mail_auth',
  'memory_handoff',
];

const IM_TOOLS = [
  'status',
  'wechat_archive',
  'wechat_list',
  'wechat_export',
  'wechat_delete',
  'wechat_note',
  'wechat_chat_import',
  'qq_archive',
  'qq_list',
  'qq_export',
  'qq_delete',
  'qq_note',
  'qq_chat_import',
];

const MEMORY_TOOLS = [
  'memory_index',
  'memory_read',
  'memory_search',
  'memory_write',
  'memory_compact',
];

const TARGETS = [
  {
    label: 'admin-assistant',
    serverName: 'admin-assistant',
    exe: `admin-assistant${exeSuffix}`,
    cmd: 'admin-assistant.cmd',
    expectedTools: ADMIN_TOOLS,
    callTool: 'status',
    prepare(tempRoot) {
      const home = join(tempRoot, 'home');
      const inbox = join(tempRoot, 'inbox');
      const configPath = join(tempRoot, 'config.json');
      mkdirSync(home, { recursive: true });
      writeFileSync(
        configPath,
        JSON.stringify({ inboxProjectRoot: inbox, accounts: [] }),
        'utf8',
      );
      return {
        env: { ...process.env, AA_HOME: home, AA_CONFIG: configPath, AA_UNATTENDED: '' },
        verify(text) {
          const summary = JSON.parse(text);
          if (summary.configured !== true) throw new Error('status.configured 应为 true');
          const expectedRoot = join(inbox, 'resources', '文档汇总');
          if (!summary.archive || summary.archive.root !== expectedRoot) {
            throw new Error(`status.archive.root 不符合预期：${JSON.stringify(summary.archive)}`);
          }
        },
      };
    },
  },
  {
    label: 'im-archive',
    serverName: 'im-archive',
    exe: `im-archive${exeSuffix}`,
    cmd: 'im-archive.cmd',
    expectedTools: IM_TOOLS,
    callTool: 'status',
    prepare(tempRoot) {
      const home = join(tempRoot, 'home');
      const inbox = join(tempRoot, 'inbox');
      const configPath = join(tempRoot, 'config.json');
      mkdirSync(home, { recursive: true });
      writeFileSync(
        configPath,
        JSON.stringify({ inboxProjectRoot: inbox, wechat: { sourceDirs: [], layout: '3x' } }),
        'utf8',
      );
      return {
        env: { ...process.env, AA_HOME: home, AA_CONFIG: configPath, AA_UNATTENDED: '' },
        verify(text) {
          const summary = JSON.parse(text);
          if (summary.configured !== true) throw new Error('status.configured 应为 true');
          const expectedRoot = join(inbox, 'resources', '文档汇总');
          if (!summary.archive || summary.archive.root !== expectedRoot) {
            throw new Error(`status.archive.root 不符合预期：${JSON.stringify(summary.archive)}`);
          }
          if (Object.prototype.hasOwnProperty.call(summary, 'baseline') && summary.baseline !== null) {
            if (
              typeof summary.baseline !== 'object' ||
              typeof summary.baseline.wechat !== 'object' ||
              typeof summary.baseline.qq !== 'object'
            ) {
              throw new Error(`status.baseline 结构不符合预期：${JSON.stringify(summary.baseline)}`);
            }
          }
        },
      };
    },
  },
  {
    label: 'memory-mcp',
    serverName: 'memory',
    exe: `memory-mcp${exeSuffix}`,
    cmd: 'memory-mcp.cmd',
    expectedTools: MEMORY_TOOLS,
    callTool: 'memory_index',
    prepare(tempRoot) {
      const configPath = join(tempRoot, 'memory-config.json');
      writeFileSync(
        configPath,
        JSON.stringify({
          globalDir: join(tempRoot, 'memory'),
          auditFile: join(tempRoot, 'audit.log'),
          memory: { maxLines: 300, maxBytes: 25600 },
        }),
        'utf8',
      );
      return {
        env: {
          ...process.env,
          MEMORY_MCP_CONFIG: configPath,
          MEMORY_PROJECT_ROOT: join(tempRoot, 'no-such-project'),
          AA_UNATTENDED: '',
        },
        verify(text) {
          const summary = JSON.parse(text);
          if (summary.currentProject !== null) {
            throw new Error(
              `无项目根时 currentProject 应为 null，实际：${JSON.stringify(summary.currentProject)}`,
            );
          }
          if (!summary.project || summary.project.available !== false) {
            throw new Error(`无项目根时 project.available 应为 false：${JSON.stringify(summary.project)}`);
          }
          const reasonText = `${String(summary.currentProjectReason ?? '')}\n${String(
            summary.project.reason ?? '',
          )}\n${(summary.warnings ?? []).join('\n')}`;
          if (!reasonText.includes('MEMORY_PROJECT_ROOT')) {
            throw new Error(`无项目根时缺少明确原因（应说明 MEMORY_PROJECT_ROOT）：${reasonText}`);
          }
        },
      };
    },
  },
];

async function runTarget(target) {
  const exePath = join(distDir, target.exe);
  const cmdPath = join(distDir, target.cmd);
  const useExe = existsSync(exePath);
  const useCmd = !useExe && existsSync(cmdPath);
  if (!useExe && !useCmd) {
    throw new Error(
      `[artifact-smoke] ${target.label}: 未找到打包产物（dist/${target.exe} 或 dist/${target.cmd}），请先运行 npm run build`,
    );
  }

  // 临时目录前缀要短：路径里 ≥40 位的字母数字混合串会被脱敏规则遮成 [REDACTED]，
  // 导致 status.archive.root 断言对不上（长路径被遮盖是既有脱敏行为的已知限制）。
  const tempRoot = mkdtempSync(join(tmpdir(), 'aasmoke-'));
  const { env, verify } = target.prepare(tempRoot);
  const command = useExe ? exePath : cmdPath;
  // 故意把工作目录设在一个空临时子目录（既不是项目根，也不含配置文件），
  // 验证产物不依赖 cwd：配置/数据路径全部来自环境变量与配置内的绝对路径。
  const runCwd = join(tempRoot, 'cwd');
  mkdirSync(runCwd, { recursive: true });
  const proc = spawn(command, [], {
    cwd: runCwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: useCmd,
  });

  const stdoutLines = [];
  const stderrText = [];
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  const exitPromise = new Promise((resolveExit) => {
    proc.once('exit', (code, signal) => {
      for (const [, entry] of pending) {
        entry.reject(new Error(`进程提前退出 code=${String(code)} signal=${String(signal)}`));
      }
      pending.clear();
      resolveExit(code);
    });
  });

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buffer += chunk;
    let idx = buffer.indexOf('\n');
    while (idx >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf('\n');
      if (line.trim() === '') continue;
      stdoutLines.push(line);
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof message.id === 'number' && pending.has(message.id)) {
        const entry = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) entry.reject(new Error(message.error.message ?? 'JSON-RPC error'));
        else entry.resolve(message.result ?? {});
      }
    }
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    stderrText.push(chunk);
  });

  function request(method, params) {
    const id = nextId;
    nextId += 1;
    const payload = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;
    return new Promise((resolvePromise, rejectPromise) => {
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      proc.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  function notify(method, params) {
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async function closeAndWait(timeoutMs = 8000) {
    proc.stdin.end();
    return await new Promise((resolveExit) => {
      const timer = setTimeout(() => {
        proc.kill();
        resolveExit(null);
      }, timeoutMs);
      void exitPromise.then((code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });
  }

  try {
    const init = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'aa-artifact-smoke', version: '0.0.0' },
    });
    const serverInfo = init.serverInfo;
    if (!serverInfo || serverInfo.name !== target.serverName) {
      throw new Error(`initialize 返回不符合预期：${JSON.stringify(init)}`);
    }

    notify('notifications/initialized');

    const list = await request('tools/list', {});
    const names = (list.tools ?? []).map((tool) => tool.name);
    // 工具清单必须与预期集合完全一致：不允许多、不允许少、不允许重名
    // （对着旧产物跑不会误判通过）。
    if (new Set(names).size !== names.length) {
      throw new Error(`tools/list 出现重名工具：${JSON.stringify(names)}`);
    }
    const unexpected = names.filter((name) => !target.expectedTools.includes(name));
    if (unexpected.length > 0) {
      throw new Error(`tools/list 出现清单外工具：${JSON.stringify(unexpected)}`);
    }
    const missing = target.expectedTools.filter((name) => !names.includes(name));
    if (missing.length > 0) {
      throw new Error(`tools/list 缺少已注册工具：${JSON.stringify(missing)}`);
    }

    const call = await request('tools/call', { name: target.callTool, arguments: {} });
    if (call.isError === true) {
      throw new Error(`${target.callTool} 返回 isError: ${JSON.stringify(call)}`);
    }
    const text = call.content && call.content[0] ? call.content[0].text : '';
    verify(text);

    const code = await closeAndWait();
    if (code !== 0) throw new Error(`进程退出码应为 0，实际：${String(code)}`);

    if (stdoutLines.length < 3) throw new Error(`stdout JSON-RPC 行数不足：${stdoutLines.length}`);
    let responses = 0;
    for (const line of stdoutLines) {
      const message = JSON.parse(line);
      if (message.jsonrpc !== '2.0') throw new Error(`stdout 出现非 JSON-RPC 行：${line}`);
      if (message.id !== undefined) responses += 1;
    }
    if (responses !== 3) throw new Error(`JSON-RPC 响应数量应为 3，实际：${responses}`);

    console.log(
      `[artifact-smoke] ${target.label} ok (${useExe ? 'SEA executable' : 'cmd launcher'}): ${
        useExe ? exePath : cmdPath
      }`,
    );
  } catch (err) {
    const stderr = stderrText.join('').trim();
    throw new Error(
      `${err && err.stack ? err.stack : String(err)}${
        stderr !== '' ? `\n[artifact-smoke] ${target.label} stderr: ${stderr.split('\n').slice(-10).join('\n')}` : ''
      }`,
    );
  } finally {
    if (!proc.killed) {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

const killer = setTimeout(() => {
  console.error('[artifact-smoke] 超时（90s）');
  process.exit(1);
}, 90000);

async function main() {
  for (const target of TARGETS) {
    await runTarget(target);
  }
}

main()
  .catch((err) => {
    console.error(`[artifact-smoke] FAIL: ${err && err.message ? err.message : String(err)}`);
    process.exitCode = 1;
  })
  .finally(() => {
    clearTimeout(killer);
  });
