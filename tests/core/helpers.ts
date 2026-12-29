import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAudit } from '../../src/core/audit.js';
import { loadConfig } from '../../src/core/config.js';
import { createGuard } from '../../src/core/guard.js';
import { createConfigState, createPaths } from '../../src/core/paths.js';
import type { ToolCtx } from '../../src/tools/types.js';

export function makeTempDir(prefix = 'aa-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function cleanupTempDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export function writeJson(filePath: string, value: unknown): void {
  writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

export type TestConfigDomain = 'mail' | 'im';

/** 按域构造合法配置片段：mail 只给 accounts，im 只给 wechat（qq 可选）。 */
export function validConfig(
  inboxProjectRoot: string,
  domains: readonly TestConfigDomain[] = ['mail', 'im'],
): Record<string, unknown> {
  const config: Record<string, unknown> = { inboxProjectRoot };
  if (domains.includes('mail')) config.accounts = [];
  if (domains.includes('im')) config.wechat = { sourceDirs: [], layout: '3x' };
  return config;
}

export interface TestEnv {
  root: string;
  home: string;
  inbox: string;
  configPath: string;
  env: NodeJS.ProcessEnv;
  cleanup(): void;
}

/** 隔离的测试环境：AA_HOME 指向临时目录，AA_CONFIG 指向临时 config.json。 */
export function makeTestEnv(configValue?: unknown): TestEnv {
  const root = makeTempDir();
  const home = join(root, 'admin-home');
  const inbox = join(root, 'inbox-project');
  const configPath = join(root, 'config.json');
  writeJson(configPath, configValue ?? validConfig(inbox));
  const env: NodeJS.ProcessEnv = { AA_CONFIG: configPath, AA_HOME: home };
  return { root, home, inbox, configPath, env, cleanup: () => cleanupTempDir(root) };
}

export function makeCtx(env: NodeJS.ProcessEnv): ToolCtx {
  const config = loadConfig(env);
  const paths = createPaths(config, env);
  const audit = createAudit(paths.home.auditLog);
  const guard = createGuard({ audit, env });
  const configState = createConfigState(paths.home.configFile);
  return { config, paths, audit, guard, configState };
}
