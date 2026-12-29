import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/core/config.js';
import { createPaths } from '../../src/core/paths.js';
import { makeTestEnv, validConfig, writeJson } from './helpers.js';

describe('paths 目录解析与按需创建', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  it('解析归档与全局目录并按需创建，不创建配置文件 / 审计文件', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const config = loadConfig(env.env);
    const paths = createPaths(config, env.env);

    const archiveRoot = join(env.inbox, 'resources', '文档汇总');
    expect(paths.archive?.root).toBe(archiveRoot);
    // 未配置 mailArchiveRoot：邮件根回退旧项目内目录（来源 legacy），但 ensure() 不再创建它。
    expect(paths.archive?.mail).toBe(join(archiveRoot, 'mail'));
    expect(paths.archive?.mailSource).toBe('legacy');
    expect(paths.home.root).toBe(env.home);
    expect(paths.home.auditLog).toBe(join(env.home, 'audit.log'));
    expect(paths.home).not.toHaveProperty('memory');
    expect(paths.archive).not.toHaveProperty('memory');

    const first = await paths.ensure();
    for (const dir of [
      archiveRoot,
      join(archiveRoot, 'wechat', 'raw'),
      join(archiveRoot, 'wechat', 'derived'),
      join(archiveRoot, 'wechat', 'derived', 'notes'),
      join(env.home, 'tokens'),
    ]) {
      expect(existsSync(dir), dir).toBe(true);
    }
    expect(existsSync(join(archiveRoot, 'mail'))).toBe(false);
    expect(existsSync(join(archiveRoot, 'memory'))).toBe(false);
    expect(existsSync(join(env.home, 'memory'))).toBe(false);
    expect(first.created).not.toContain(join(archiveRoot, 'mail'));
    expect(first.failed).toEqual([]);
    expect(existsSync(join(env.home, 'audit.log'))).toBe(false);
    expect(existsSync(join(env.home, 'config.json'))).toBe(false);

    const second = await paths.ensure();
    expect(second.created).toEqual([]);
    expect(second.existing).toContain(join(archiveRoot, 'wechat', 'derived'));
    expect(second.failed).toEqual([]);
  });

  it('配置 mailArchiveRoot 后邮件根为 <mailArchiveRoot>/mail；ensure(["mail"]) 只创建邮件根，不创建共享 archive.root', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    const mailArchiveRoot = join(env.root, 'global-mail-archive');
    writeJson(env.configPath, {
      ...validConfig(env.inbox),
      mailArchiveRoot,
    });
    const config = loadConfig(env.env);
    const paths = createPaths(config, env.env);
    expect(paths.archive?.mailSource).toBe('config');
    expect(paths.archive?.mail).toBe(join(mailArchiveRoot, 'mail'));
    expect(paths.archive?.mailIndexDb).toBe(join(mailArchiveRoot, 'mail', 'index.db'));

    const ensured = await paths.ensure(['mail']);
    expect(ensured.failed).toEqual([]);
    expect(existsSync(join(mailArchiveRoot, 'mail'))).toBe(true);
    expect(existsSync(join(env.inbox, 'resources', '文档汇总'))).toBe(false);
  });

  it('未配置时不产生 archive，仅创建全局目录', async () => {
    const env = makeTestEnv();
    cleanups.push(env.cleanup);
    writeJson(env.configPath, { accounts: [], wechat: { sourceDirs: [], layout: '3x' } });
    const config = loadConfig(env.env);
    expect(config.configured).toBe(false);

    const paths = createPaths(config, env.env);
    expect(paths.archive).toBeNull();
    await paths.ensure();
    expect(existsSync(join(env.home, 'memory'))).toBe(false);
    expect(existsSync(join(env.home, 'tokens'))).toBe(true);
    expect(existsSync(join(env.inbox, 'resources', '文档汇总'))).toBe(false);
  });
});
