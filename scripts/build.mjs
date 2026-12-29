// 构建：esbuild 单文件 bundle（CJS）→ Node SEA 生成可执行文件。
// 三个 target：行政助手（src/index.ts）、IM 归档 server（packages/im-archive）与记忆 server（packages/memory-mcp）。
// 若本机 SEA 步骤不可用，退化为 bundle + .cmd 启动器（不静默失败，打印原因）；
// 若某个 target 的入口不存在，打印警告并跳过，末尾汇总各 target 状态。
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(rootDir, 'dist');

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');

const exeSuffix = process.platform === 'win32' ? '.exe' : '';

const TARGETS = [
  {
    name: 'admin-assistant',
    entryCandidates: [join(rootDir, 'src', 'index.ts')],
    bundle: 'index.cjs',
    seaConfig: 'sea-config.json',
    blob: 'sea-prep.blob',
    exe: `admin-assistant${exeSuffix}`,
    cmd: 'admin-assistant.cmd',
  },
  {
    name: 'im-archive',
    entryCandidates: [join(rootDir, 'packages', 'im-archive', 'src', 'index.ts')],
    bundle: 'index-im.cjs',
    seaConfig: 'sea-config-im.json',
    blob: 'sea-prep-im.blob',
    exe: `im-archive${exeSuffix}`,
    cmd: 'im-archive.cmd',
  },
  {
    name: 'memory-mcp',
    entryCandidates: [
      join(rootDir, 'packages', 'memory-mcp', 'src', 'index.ts'),
      join(rootDir, 'packages', 'memory-mcp', 'src', 'main.ts'),
    ],
    bundle: 'index-memory.cjs',
    seaConfig: 'sea-config-memory.json',
    blob: 'sea-prep-memory.blob',
    exe: `memory-mcp${exeSuffix}`,
    cmd: 'memory-mcp.cmd',
  },
];

const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

function cliFromPkgJson(pkgPath) {
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const binField = pkg.bin;
    const rel = typeof binField === 'string' ? binField : binField?.postject;
    if (rel) {
      const cli = resolve(dirname(pkgPath), rel);
      if (existsSync(cli)) return cli;
    }
  } catch {
    // ignore
  }
  return null;
}

function findPostjectCli() {
  try {
    const pkgPath = require.resolve('postject/package.json');
    const cli = cliFromPkgJson(pkgPath);
    if (cli) return cli;
  } catch {
    // 某些包通过 exports 禁止解析 package.json，下面走直接路径
  }
  const direct = join(rootDir, 'node_modules', 'postject', 'package.json');
  if (existsSync(direct)) {
    const cli = cliFromPkgJson(direct);
    if (cli) return cli;
  }
  return null;
}

function resolveEntry(target) {
  for (const candidate of target.entryCandidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function buildBundle(target, entry) {
  const outfile = join(distDir, target.bundle);
  await esbuild.build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    sourcemap: false,
    minify: false,
    legalComments: 'none',
    logLevel: 'warning',
  });
  console.log(`[build] ${target.name}: bundle -> ${outfile}`);
  return outfile;
}

function runSea(target, bundlePath) {
  const seaConfigPath = join(distDir, target.seaConfig);
  const blobPath = join(distDir, target.blob);
  const exePath = join(distDir, target.exe);
  const cmdPath = join(distDir, target.cmd);

  writeFileSync(
    seaConfigPath,
    JSON.stringify(
      {
        main: bundlePath,
        output: blobPath,
        disableExperimentalSEAWarning: true,
        useSnapshot: false,
        useCodeCache: false,
      },
      null,
      2,
    ),
    'utf8',
  );
  execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], {
    cwd: rootDir,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  copyFileSync(process.execPath, exePath);
  if (process.platform === 'darwin') {
    execFileSync('codesign', ['--remove-signature', exePath], { stdio: 'ignore' });
  }
  const postjectCli = findPostjectCli();
  if (!postjectCli) throw new Error('未找到 postject CLI（请先 npm install）');
  execFileSync(
    process.execPath,
    [postjectCli, exePath, 'NODE_SEA_BLOB', blobPath, '--sentinel-fuse', SEA_FUSE],
    { cwd: rootDir, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  if (process.platform === 'darwin') {
    execFileSync('codesign', ['--sign', '-', exePath], { stdio: 'ignore' });
  }
  rmSync(cmdPath, { force: true });
  console.log(`[build] ${target.name}: SEA executable -> ${exePath}`);
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

const results = [];
for (const target of TARGETS) {
  const entry = resolveEntry(target);
  if (!entry) {
    console.warn(
      `[build] ${target.name}: 未找到入口（${target.entryCandidates.join(' / ')}），跳过该 target`,
    );
    results.push({ name: target.name, status: 'skipped' });
    continue;
  }

  const bundlePath = await buildBundle(target, entry);
  const cmdPath = join(distDir, target.cmd);
  // 退化方案启动器（依赖本机 Node）
  writeFileSync(cmdPath, `@echo off\r\nnode "%~dp0${target.bundle}" %*\r\n`, 'utf8');

  try {
    runSea(target, bundlePath);
    results.push({ name: target.name, status: 'sea' });
  } catch (err) {
    const stderr = err && err.stderr ? String(err.stderr).trim().split('\n').slice(-2).join(' ') : '';
    console.warn(
      `[build] ${target.name}: SEA 打包不可用，退化为单文件 bundle + dist/${target.cmd} 启动器：${
        err && err.message ? err.message : String(err)
      }${stderr ? `（${stderr}）` : ''}`,
    );
    results.push({ name: target.name, status: 'bundle' });
  }
}

console.log(`[build] done: ${results.map((r) => `${r.name}=${r.status}`).join(', ')}`);
