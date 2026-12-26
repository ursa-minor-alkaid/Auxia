import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, resolveConfigPath } from '../../src/core/config.js';
import { cleanupTempDir, makeTempDir, makeTestEnv, validConfig, writeJson } from './helpers.js';

describe('config 加载与校验', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) cleanupTempDir(dir);
  });

  function tempDir(): string {
    const dir = makeTempDir();
    dirs.push(dir);
    return dir;
  }

  it('读取合法配置：凭据只允许 secretRef 引用', () => {
    const env = makeTestEnv();
    dirs.push(env.root);
    writeJson(env.configPath, {
      inboxProjectRoot: env.inbox,
      accounts: [
        {
          id: 'qq-main',
          provider: 'imap',
          address: '10001@qq.com',
          secretRef: { type: 'file', path: '~/.admin-assistant/tokens/qq-main.json' },
          imap: { host: 'imap.qq.com', port: 993, secure: true, user: '10001@qq.com' },
        },
        {
          id: 'gmail-main',
          provider: 'gmail',
          secretRef: { type: 'env', name: 'AA_GMAIL_TOKEN' },
        },
      ],
      wechat: { sourceDirs: ['D:/wechat/3x'], layout: '3x' },
      memory: { maxLines: 200, maxBytes: 25600, maxEntries: 100 },
    });
    const config = loadConfig(env.env);
    expect(config.configured).toBe(true);
    expect(config.inboxProjectRoot).toBe(env.inbox);
    expect(config.accounts).toHaveLength(2);
    expect(config.accounts[0]?.secretRef).toEqual({
      type: 'file',
      path: '~/.admin-assistant/tokens/qq-main.json',
    });
    expect(config.accounts[1]?.secretRef).toEqual({ type: 'env', name: 'AA_GMAIL_TOKEN' });
    expect(config.wechat.layout).toBe('3x');
    expect(config.memory.maxBytes).toBe(25600);
  });

  it('配置文件不存在时返回未配置而非崩溃', () => {
    const dir = tempDir();
    const config = loadConfig({ AA_CONFIG: join(dir, 'missing.json'), AA_HOME: join(dir, 'home') });
    expect(config.configured).toBe(false);
    expect(config.error).toContain('未配置');
    expect(config.accounts).toEqual([]);
  });

  it('默认路径使用 AA_HOME/config.json', () => {
    const dir = tempDir();
    writeJson(join(dir, 'config.json'), validConfig(join(dir, 'inbox')));
    const env = { AA_HOME: dir };
    expect(resolveConfigPath(env)).toBe(join(dir, 'config.json'));
    expect(loadConfig(env).configured).toBe(true);
  });

  it('缺少 inboxProjectRoot 给出明确中文错误', () => {
    const dir = tempDir();
    const configPath = join(dir, 'config.json');
    writeJson(configPath, { accounts: [], wechat: { sourceDirs: [], layout: '3x' } });
    const config = loadConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') });
    expect(config.configured).toBe(false);
    expect(config.error).toContain('inboxProjectRoot');
  });

  it('拒绝内联凭据且错误信息不回显取值', () => {
    const dir = tempDir();
    const configPath = join(dir, 'config.json');
    writeJson(configPath, {
      ...validConfig(join(dir, 'inbox')),
      accounts: [
        { id: 'qq-main', provider: 'imap', password: 'dummyInlineSecretValue' },
      ],
    });
    const config = loadConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') });
    expect(config.configured).toBe(false);
    expect(config.error).toContain('内联');
    expect(config.error).not.toContain('dummyInlineSecretValue');
  });

  it('拒绝非法 provider / 重复 id / 非法 layout / 非法 secretRef', () => {
    const dir = tempDir();
    const configPath = join(dir, 'config.json');
    const base = validConfig(join(dir, 'inbox'));

    writeJson(configPath, { ...base, accounts: [{ id: 'a', provider: 'pop3' }] });
    expect(loadConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') }).error).toContain('provider');

    writeJson(configPath, {
      ...base,
      accounts: [
        { id: 'a', provider: 'gmail' },
        { id: 'a', provider: 'outlook' },
      ],
    });
    expect(loadConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') }).error).toContain('重复');

    writeJson(configPath, { ...base, wechat: { sourceDirs: [], layout: '5x' } });
    expect(loadConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') }).error).toContain('layout');

    writeJson(configPath, {
      ...base,
      accounts: [{ id: 'a', provider: 'gmail', secretRef: { type: 'inline', value: 'x' } }],
    });
    expect(loadConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') }).error).toContain('secretRef');
  });

  it('代理配置：支持顶层与账号级覆盖，拒绝非法协议与带凭据的代理', () => {
    const dir = tempDir();
    const configPath = join(dir, 'config.json');
    const base = validConfig(join(dir, 'inbox'));

    writeJson(configPath, {
      ...base,
      proxy: 'http://127.0.0.1:7890',
      accounts: [
        { id: 'gmail', provider: 'imap', proxy: 'socks5://127.0.0.1:1080' },
        { id: 'outlook', provider: 'outlook' },
      ],
    });
    const config = loadConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') });
    expect(config.configured).toBe(true);
    expect(config.proxy).toBe('http://127.0.0.1:7890');
    expect(config.accounts[0]).toMatchObject({ proxy: 'socks5://127.0.0.1:1080' });
    expect(config.accounts[1]).not.toHaveProperty('proxy');

    writeJson(configPath, { ...base, proxy: 'ftp://127.0.0.1:21' });
    const badScheme = loadConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') });
    expect(badScheme.configured).toBe(false);
    expect(badScheme.error).toContain('协议');
    expect(badScheme.error).not.toContain('ftp://');

    writeJson(configPath, { ...base, proxy: 'http://user:pass@127.0.0.1:7890' });
    const withCreds = loadConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') });
    expect(withCreds.configured).toBe(false);
    expect(withCreds.error).toContain('用户名或密码');
    expect(withCreds.error).not.toContain('user');
    expect(withCreds.error).not.toContain('pass');

    writeJson(configPath, {
      ...base,
      accounts: [{ id: 'gmail', provider: 'imap', proxy: 'http://user:pass@127.0.0.1:7890' }],
    });
    const accountCreds = loadConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') });
    expect(accountCreds.configured).toBe(false);
    expect(accountCreds.error).toContain('accounts[0].proxy');
    expect(accountCreds.error).toContain('用户名或密码');

    writeJson(configPath, { ...base, proxy: 'not a url' });
    const badUrl = loadConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') });
    expect(badUrl.configured).toBe(false);
    expect(badUrl.error).toContain('URL');
  });

  it('非法 JSON 与非对象根节点都返回未配置', () => {
    const dir = tempDir();
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, '{ not json', 'utf8');
    expect(loadConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') }).error).toContain('合法 JSON');

    writeFileSync(configPath, '[]', 'utf8');
    const notObject = loadConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') });
    expect(notObject.configured).toBe(false);
    expect(notObject.error).toContain('JSON 对象');
  });
});
