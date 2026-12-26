// 打包产物冒烟：spawn dist/admin-assistant.exe（或退化方案的 dist/admin-assistant.cmd），
// 完成 initialize / tools/list / tools/call status，验证 stdout 纯 JSON-RPC 与干净退出。
// 运行前需先执行 npm run build。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const distDir = join(projectRoot, 'dist');
const exePath = join(distDir, process.platform === 'win32' ? 'admin-assistant.exe' : 'admin-assistant');
const cmdPath = join(distDir, 'admin-assistant.cmd');

const useExe = existsSync(exePath);
const useCmd = !useExe && existsSync(cmdPath);
if (!useExe && !useCmd) {
  console.error('[artifact-smoke] 未找到打包产物（dist/admin-assistant.exe 或 .cmd），请先运行 npm run build');
  process.exit(1);
}

const tempRoot = mkdtempSync(join(tmpdir(), 'aa-artifact-smoke-'));
const home = join(tempRoot, 'home');
const inbox = join(tempRoot, 'inbox');
const configPath = join(tempRoot, 'config.json');
mkdirSync(home, { recursive: true });
writeFileSync(
  configPath,
  JSON.stringify({ inboxProjectRoot: inbox, accounts: [], wechat: { sourceDirs: [], layout: '3x' } }),
  'utf8',
);

const env = { ...process.env, AA_HOME: home, AA_CONFIG: configPath, AA_UNATTENDED: '' };
const command = useExe ? exePath : cmdPath;
// 故意把工作目录设在一个空临时子目录（既不是项目根，也不含 config.json），
// 验证产物不依赖 cwd：配置/归档路径全部来自 AA_CONFIG / AA_HOME 与配置内的绝对路径。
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
let exitCode = null;
const exitPromise = new Promise((resolveExit) => {
  proc.once('exit', (code, signal) => {
    exitCode = code;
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

const killer = setTimeout(() => {
  console.error('[artifact-smoke] 超时（45s）');
  proc.kill();
  process.exit(1);
}, 45000);

async function main() {
  const init = await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'aa-artifact-smoke', version: '0.0.0' },
  });
  const serverInfo = init.serverInfo;
  if (!serverInfo || serverInfo.name !== 'admin-assistant') {
    throw new Error(`initialize 返回不符合预期：${JSON.stringify(init)}`);
  }

  notify('notifications/initialized');

  const list = await request('tools/list', {});
  const names = (list.tools ?? []).map((tool) => tool.name);
  // 工具清单 = status + 归档三件套已注册的工具，必须与 expectedToolNames 完全一致：
  // 不允许清单外工具，也不允许重名；缺少清单内工具同样失败（对着旧产物跑不会误判通过）。
  const expectedToolNames = [
    'status',
    'mail_sync',
    'mail_list',
    'mail_search',
    'mail_delete',
    'mail_export',
    'wechat_archive',
    'wechat_list',
    'wechat_delete',
    'wechat_export',
    'wechat_note',
    'memory_index',
    'memory_propose',
    'memory_commit',
    'memory_read',
    'memory_search',
    'memory_compact',
  ];
  if (!names.includes('status')) {
    throw new Error(`tools/list 应包含 status，实际：${JSON.stringify(names)}`);
  }
  if (new Set(names).size !== names.length) {
    throw new Error(`tools/list 出现重名工具：${JSON.stringify(names)}`);
  }
  const unexpected = names.filter((name) => !expectedToolNames.includes(name));
  if (unexpected.length > 0) {
    throw new Error(`tools/list 出现清单外工具：${JSON.stringify(unexpected)}`);
  }
  const missing = expectedToolNames.filter((name) => !names.includes(name));
  if (missing.length > 0) {
    throw new Error(`tools/list 缺少已注册工具：${JSON.stringify(missing)}`);
  }

  const call = await request('tools/call', { name: 'status', arguments: {} });
  if (call.isError === true) throw new Error(`status 返回 isError: ${JSON.stringify(call)}`);
  const text = call.content && call.content[0] ? call.content[0].text : '';
  const summary = JSON.parse(text);
  if (summary.configured !== true) throw new Error('status.configured 应为 true');
  const expectedRoot = join(inbox, 'resources', '文档汇总');
  if (!summary.archive || summary.archive.root !== expectedRoot) {
    throw new Error(`status.archive.root 不符合预期：${JSON.stringify(summary.archive)}`);
  }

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
    `[artifact-smoke] ok (${useExe ? 'SEA executable' : 'cmd launcher'}): ${useExe ? exePath : cmdPath}`,
  );
}

main()
  .catch((err) => {
    console.error(`[artifact-smoke] FAIL: ${err && err.stack ? err.stack : String(err)}`);
    if (stderrText.join('').trim() !== '') {
      console.error(`[artifact-smoke] stderr: ${stderrText.join('').trim().split('\n').slice(-10).join('\n')}`);
    }
    process.exitCode = 1;
  })
  .finally(() => {
    clearTimeout(killer);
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
  });
