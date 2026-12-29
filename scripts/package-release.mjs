// 发布打包：把三个 SEA 可执行文件、README、LICENSE 与 docs/ 打成 Release 附件 zip，
// 并生成 SHA256SUMS.txt。运行前需先执行 npm run build；输出到 dist/。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(rootDir, 'dist');
const buildDir = join(rootDir, 'build', 'release');

const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
const version = pkg.version;
const exeNames = ['admin-assistant.exe', 'im-archive.exe', 'memory-mcp.exe'];

if (process.platform !== 'win32') {
  console.error('[package] Release 包面向 Windows x64（三个 SEA exe），只能在 Windows 上打包');
  process.exit(1);
}
for (const name of exeNames) {
  if (!existsSync(join(distDir, name))) {
    console.error(`[package] 缺少 dist/${name}，请先运行 npm run build`);
    process.exit(1);
  }
}

const baseName = `Auxia-${version}-win-x64`;
const stageDir = join(buildDir, baseName);
const zipPath = join(distDir, `${baseName}.zip`);
const sumsPath = join(distDir, 'SHA256SUMS.txt');

rmSync(stageDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });
for (const name of exeNames) cpSync(join(distDir, name), join(stageDir, name));
cpSync(join(rootDir, 'README.md'), join(stageDir, 'README.md'));
cpSync(join(rootDir, 'LICENSE'), join(stageDir, 'LICENSE'));
cpSync(join(rootDir, 'docs'), join(stageDir, 'docs'), { recursive: true });

/** 把字符串安全地放进 PowerShell 单引号字面量。 */
function psQuote(value) {
  return `'${value.replace(/'/g, "''")}'`;
}

rmSync(zipPath, { force: true });
execFileSync(
  'powershell.exe',
  [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `Compress-Archive -Path ${psQuote(join(stageDir, '*'))} -DestinationPath ${psQuote(zipPath)} -Force`,
  ],
  { cwd: rootDir, stdio: ['ignore', 'ignore', 'inherit'] },
);
if (!existsSync(zipPath) || statSync(zipPath).size === 0) {
  console.error(`[package] 未生成 zip：${zipPath}`);
  process.exit(1);
}

/** 计算文件的 SHA-256。 */
async function sha256(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

const entries = [
  [await sha256(zipPath), `${baseName}.zip`],
  ...(await Promise.all(exeNames.map(async (name) => [await sha256(join(distDir, name)), name]))),
];
writeFileSync(sumsPath, entries.map(([hash, name]) => `${hash}  ${name}`).join('\n') + '\n', 'utf8');
rmSync(stageDir, { recursive: true, force: true });

const sizeMB = (statSync(zipPath).size / 1024 / 1024).toFixed(1);
console.log(`[package] ${baseName}.zip -> ${zipPath} (${sizeMB} MB)`);
console.log(`[package] checksums -> ${sumsPath}`);
