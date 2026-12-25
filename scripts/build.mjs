// 构建：esbuild 单文件 bundle（CJS）→ Node SEA 生成 dist/admin-assistant.exe；
// 若本机 SEA 步骤不可用，退化为 dist/index.cjs + dist/admin-assistant.cmd 启动器（不静默失败，打印原因）。
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(rootDir, 'dist');
const bundlePath = join(distDir, 'index.cjs');
const seaConfigPath = join(distDir, 'sea-config.json');
const blobPath = join(distDir, 'sea-prep.blob');
const exeName = process.platform === 'win32' ? 'admin-assistant.exe' : 'admin-assistant';
const exePath = join(distDir, exeName);
const cmdPath = join(distDir, 'admin-assistant.cmd');

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

// 1) 单文件 bundle（CJS；SEA 的 main 必须是单个 CJS 脚本）
await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'index.ts')],
  outfile: bundlePath,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  sourcemap: false,
  minify: false,
  legalComments: 'none',
  logLevel: 'warning',
});
console.log(`[build] bundle -> ${bundlePath}`);

// 退化方案启动器（依赖本机 Node）
writeFileSync(cmdPath, '@echo off\r\nnode "%~dp0index.cjs" %*\r\n', 'utf8');

function runSeaConfig() {
  const seaConfig = {
    main: bundlePath,
    output: blobPath,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
  };
  writeFileSync(seaConfigPath, JSON.stringify(seaConfig, null, 2), 'utf8');
  execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], {
    cwd: rootDir,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
}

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

const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

try {
  runSeaConfig();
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
  console.log(`[build] SEA executable -> ${exePath}`);
} catch (err) {
  const stderr = err && err.stderr ? String(err.stderr).trim().split('\n').slice(-2).join(' ') : '';
  console.warn(
    `[build] SEA 打包不可用，退化为单文件 bundle + dist/admin-assistant.cmd 启动器：${
      err && err.message ? err.message : String(err)
    }${stderr ? `（${stderr}）` : ''}`,
  );
}

console.log('[build] done');
