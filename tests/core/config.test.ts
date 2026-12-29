import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_ALLOWED_EXTENSIONS,
  DEFAULT_BACKUP_LOOKBACK_DAYS,
  DEFAULT_BATCH_SIZE,
  DEFAULT_PROPOSAL_TTL_HOURS,
  DEFAULT_SYNC_LOOKBACK_DAYS,
  loadConfig,
  resolveConfigPath,
} from '../../src/core/config.js';
import { loadImConfig } from '../../packages/im-archive/src/config.js';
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
    expect(loadImConfig(env.env).wechat.layout).toBe('3x');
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
    const imBad = loadImConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') });
    expect(imBad.configured).toBe(false);
    expect(imBad.error).toContain('layout');
    expect(loadConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') }).configured).toBe(true);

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

  it('默认常量与缺省字段兼容：旧配置没有新增字段仍然通过', () => {
    expect(DEFAULT_SYNC_LOOKBACK_DAYS).toBe(105);
    expect(DEFAULT_BATCH_SIZE).toBe(20);
    expect(DEFAULT_BACKUP_LOOKBACK_DAYS).toBe(60);
    expect(DEFAULT_PROPOSAL_TTL_HOURS).toBe(24);
    expect([...DEFAULT_ALLOWED_EXTENSIONS]).toEqual([
      '.doc',
      '.docx',
      '.xls',
      '.xlsx',
      '.ppt',
      '.pptx',
      '.pdf',
      '.md',
      '.txt',
      '.jpg',
      '.jpeg',
      '.png',
      '.gif',
      '.bmp',
      '.webp',
      '.tif',
      '.tiff',
      '.heic',
    ]);

    const dir = tempDir();
    const configPath = join(dir, 'config.json');
    writeJson(configPath, {
      ...validConfig(join(dir, 'inbox')),
      accounts: [{ id: 'old-acc', provider: 'gmail' }],
      wechat: { sourceDirs: [], layout: '3x' },
      memory: { maxLines: 200 },
    });
    const config = loadConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') });
    expect(config.configured).toBe(true);
    expect(config.memoryProjectRoot).toBeUndefined();
    expect(loadImConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') }).wechat.backupPolicy).toBeUndefined();
    expect(config.memory.proposalTtlHours).toBeUndefined();
    expect(config.accounts[0]).not.toHaveProperty('sync');
    expect(config.accounts[0]).not.toHaveProperty('rateLimit');
  });

  it('账号级 sync 校验：合法值保留、每类非法值给出中文错误', () => {
    const dir = tempDir();
    const configPath = join(dir, 'config.json');
    const base = validConfig(join(dir, 'inbox'));
    const withAccount = (extra: Record<string, unknown>) => ({
      ...base,
      accounts: [{ id: 'gmail', provider: 'gmail', ...extra }],
    });
    const load = () => loadConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') });

    writeJson(configPath, {
      ...base,
      accounts: [
        {
          id: 'gmail',
          provider: 'gmail',
          sync: {
            lookbackDays: 0,
            since: '2026-01-01',
            until: '2026-02-28',
            maxAttachmentMB: 12.5,
            batchSize: 100,
          },
        },
      ],
    });
    const ok = load();
    expect(ok.configured).toBe(true);
    expect(ok.accounts[0]?.sync).toEqual({
      lookbackDays: 0,
      since: '2026-01-01',
      until: '2026-02-28',
      maxAttachmentMB: 12.5,
      batchSize: 100,
    });

    const invalidCases: Array<[Record<string, unknown>, string]> = [
      [{ sync: { lookbackDays: -1 } }, 'lookbackDays'],
      [{ sync: { lookbackDays: 1.5 } }, 'lookbackDays'],
      [{ sync: { since: '2026-2-3' } }, 'since'],
      [{ sync: { since: '2026-02-30' } }, 'since'],
      [{ sync: { until: '2026-13-01' } }, 'until'],
      [{ sync: { maxAttachmentMB: 0 } }, 'maxAttachmentMB'],
      [{ sync: { maxAttachmentMB: -5 } }, 'maxAttachmentMB'],
      [{ sync: { batchSize: 0 } }, 'batchSize'],
      [{ sync: { batchSize: 101 } }, 'batchSize'],
      [{ sync: { batchSize: 1.5 } }, 'batchSize'],
      [{ sync: 'yes' }, 'sync'],
    ];
    for (const [extra, keyword] of invalidCases) {
      writeJson(configPath, withAccount(extra));
      const bad = load();
      expect(bad.configured).toBe(false);
      expect(bad.error).toContain(keyword);
    }
  });

  it('账号级 rateLimit 校验：合法值保留、范围/顺序/类型非法拒绝', () => {
    const dir = tempDir();
    const configPath = join(dir, 'config.json');
    const base = validConfig(join(dir, 'inbox'));
    const withAccount = (extra: Record<string, unknown>) => ({
      ...base,
      accounts: [{ id: 'qq', provider: 'imap', ...extra }],
    });
    const load = () => loadConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') });

    writeJson(configPath, {
      ...base,
      accounts: [
        {
          id: 'qq',
          provider: 'imap',
          rateLimit: {
            minIntervalMs: 0,
            maxIntervalMs: 0,
            backoffBaseMs: 1000,
            backoffMaxMs: 1000,
            maxRetries: 10,
          },
        },
      ],
    });
    const ok = load();
    expect(ok.configured).toBe(true);
    expect(ok.accounts[0]?.rateLimit).toEqual({
      minIntervalMs: 0,
      maxIntervalMs: 0,
      backoffBaseMs: 1000,
      backoffMaxMs: 1000,
      maxRetries: 10,
    });

    const invalidCases: Array<[Record<string, unknown>, string]> = [
      [{ rateLimit: { minIntervalMs: -1 } }, 'minIntervalMs'],
      [{ rateLimit: { maxIntervalMs: '10' } }, 'maxIntervalMs'],
      [{ rateLimit: { backoffBaseMs: -1 } }, 'backoffBaseMs'],
      [{ rateLimit: { backoffMaxMs: -0.1 } }, 'backoffMaxMs'],
      [{ rateLimit: { minIntervalMs: 100, maxIntervalMs: 50 } }, 'maxIntervalMs 不得小于 minIntervalMs'],
      [{ rateLimit: { backoffBaseMs: 100, backoffMaxMs: 99 } }, 'backoffMaxMs 不得小于 backoffBaseMs'],
      [{ rateLimit: { maxRetries: -1 } }, 'maxRetries'],
      [{ rateLimit: { maxRetries: 11 } }, 'maxRetries'],
      [{ rateLimit: { maxRetries: 1.5 } }, 'maxRetries'],
      [{ rateLimit: [] }, 'rateLimit'],
    ];
    for (const [extra, keyword] of invalidCases) {
      writeJson(configPath, withAccount(extra));
      const bad = load();
      expect(bad.configured).toBe(false);
      expect(bad.error).toContain(keyword);
    }
  });

  it('wechat.backupPolicy 校验：合法值与非法值', () => {
    const dir = tempDir();
    const configPath = join(dir, 'config.json');
    const base = validConfig(join(dir, 'inbox'));
    const load = () => loadImConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') });

    writeJson(configPath, {
      ...base,
      wechat: {
        sourceDirs: ['D:/wechat'],
        layout: '4x',
        backupPolicy: { lookbackDays: 0, allowedExtensions: ['.pdf', '.JPG'] },
      },
    });
    const ok = load();
    expect(ok.configured).toBe(true);
    expect(ok.wechat.backupPolicy).toEqual({ lookbackDays: 0, allowedExtensions: ['.pdf', '.JPG'] });

    const invalidCases: Array<[Record<string, unknown>, string]> = [
      [{ sourceDirs: [], layout: '3x', backupPolicy: { lookbackDays: -1 } }, 'lookbackDays'],
      [{ sourceDirs: [], layout: '3x', backupPolicy: { lookbackDays: 1.5 } }, 'lookbackDays'],
      [{ sourceDirs: [], layout: '3x', backupPolicy: { allowedExtensions: [] } }, 'allowedExtensions'],
      [{ sourceDirs: [], layout: '3x', backupPolicy: { allowedExtensions: ['pdf'] } }, 'allowedExtensions'],
      [{ sourceDirs: [], layout: '3x', backupPolicy: { allowedExtensions: ['.'] } }, 'allowedExtensions'],
      [{ sourceDirs: [], layout: '3x', backupPolicy: { allowedExtensions: ['.p!df'] } }, 'allowedExtensions'],
      [{ sourceDirs: [], layout: '3x', backupPolicy: { allowedExtensions: [1] } }, 'allowedExtensions'],
      [{ sourceDirs: [], layout: '3x', backupPolicy: [] }, 'backupPolicy'],
    ];
    for (const [wechat, keyword] of invalidCases) {
      writeJson(configPath, { ...base, wechat });
      const bad = load();
      expect(bad.configured).toBe(false);
      expect(bad.error).toContain(keyword);
    }
  });

  it('qq 段可选：缺省时使用 { sourceDirs: [] }，合法字段保留、非法字段拒绝', () => {
    const dir = tempDir();
    const configPath = join(dir, 'config.json');
    const base = validConfig(join(dir, 'inbox'));
    const load = () => loadImConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') });

    // 旧配置没有 qq 段仍然通过，并补默认值。
    writeJson(configPath, base);
    const legacy = load();
    expect(legacy.configured).toBe(true);
    expect(legacy.qq).toEqual({ sourceDirs: [] });

    writeJson(configPath, {
      ...base,
      qq: {
        sourceDirs: ['D:/qq/file'],
        backupPolicy: { lookbackDays: 0, allowedExtensions: ['.pdf', '.JPG'] },
        excludedDirs: ['CustomDir'],
      },
    });
    const ok = load();
    expect(ok.configured).toBe(true);
    expect(ok.qq).toEqual({
      sourceDirs: ['D:/qq/file'],
      backupPolicy: { lookbackDays: 0, allowedExtensions: ['.pdf', '.JPG'] },
      excludedDirs: ['CustomDir'],
    });

    const invalidCases: Array<[unknown, string]> = [
      ['yes', 'qq'],
      [{ sourceDirs: 'D:/qq' }, 'sourceDirs'],
      [{ sourceDirs: [123] }, 'sourceDirs'],
      [{ sourceDirs: [], excludedDirs: [''] }, 'excludedDirs'],
      [{ sourceDirs: [], excludedDirs: 'x' }, 'excludedDirs'],
      [{ sourceDirs: [], backupPolicy: [] }, 'backupPolicy'],
      [{ sourceDirs: [], backupPolicy: { lookbackDays: -1 } }, 'lookbackDays'],
      [{ sourceDirs: [], backupPolicy: { lookbackDays: 1.5 } }, 'lookbackDays'],
      [{ sourceDirs: [], backupPolicy: { allowedExtensions: [] } }, 'allowedExtensions'],
      [{ sourceDirs: [], backupPolicy: { allowedExtensions: ['pdf'] } }, 'allowedExtensions'],
      [{ sourceDirs: [], backupPolicy: { allowedExtensions: ['.p!df'] } }, 'allowedExtensions'],
      [{ sourceDirs: [], backupPolicy: { allowedExtensions: [1] } }, 'allowedExtensions'],
    ];
    for (const [qq, keyword] of invalidCases) {
      writeJson(configPath, { ...base, qq });
      const bad = load();
      expect(bad.configured).toBe(false);
      expect(bad.error).toContain(keyword);
    }
  });

  it('memoryProjectRoot 与 memory.proposalTtlHours 校验', () => {
    const dir = tempDir();
    const configPath = join(dir, 'config.json');
    const base = validConfig(join(dir, 'inbox'));
    const load = () => loadConfig({ AA_CONFIG: configPath, AA_HOME: join(dir, 'home') });

    writeJson(configPath, {
      ...base,
      memoryProjectRoot: 'D:/项目/记忆',
      memory: { proposalTtlHours: 0.5 },
    });
    const ok = load();
    expect(ok.configured).toBe(true);
    expect(ok.memoryProjectRoot).toBe('D:/项目/记忆');
    expect(ok.memory.proposalTtlHours).toBe(0.5);

    writeJson(configPath, { ...base, memory: { proposalTtlHours: 720 } });
    expect(load().configured).toBe(true);

    const invalidRoots: unknown[] = ['', '   ', 123, null];
    for (const root of invalidRoots) {
      writeJson(configPath, { ...base, memoryProjectRoot: root });
      const bad = load();
      expect(bad.configured).toBe(false);
      expect(bad.error).toContain('memoryProjectRoot');
    }

    const invalidTtls: unknown[] = [0.4, 721, '24', null];
    for (const ttl of invalidTtls) {
      writeJson(configPath, { ...base, memory: { proposalTtlHours: ttl } });
      const bad = load();
      expect(bad.configured).toBe(false);
      expect(bad.error).toContain('proposalTtlHours');
    }
  });

  it('配置分域三态：只有 accounts / 只有 wechat+qq / 两者都有 / 对方段写错不影响本 server', () => {
    const dir = tempDir();
    const configPath = join(dir, 'config.json');
    const inbox = join(dir, 'inbox');
    const env = { AA_CONFIG: configPath, AA_HOME: join(dir, 'home') };
    const mail = () => loadConfig(env);
    const im = () => loadImConfig(env);

    // 只有 accounts：邮箱可用，IM 报缺 wechat。
    writeJson(configPath, { inboxProjectRoot: inbox, accounts: [] });
    expect(mail().configured).toBe(true);
    const imMissingWechat = im();
    expect(imMissingWechat.configured).toBe(false);
    expect(imMissingWechat.error).toContain('wechat');

    // 只有 wechat + qq：IM 可用，邮箱报缺 accounts。
    writeJson(configPath, {
      inboxProjectRoot: inbox,
      wechat: { sourceDirs: [], layout: '3x' },
      qq: { sourceDirs: [] },
    });
    expect(im().configured).toBe(true);
    const mailMissingAccounts = mail();
    expect(mailMissingAccounts.configured).toBe(false);
    expect(mailMissingAccounts.error).toContain('accounts');

    // 两者都有：两个 server 都可用。
    writeJson(configPath, {
      inboxProjectRoot: inbox,
      accounts: [{ id: 'a', provider: 'gmail' }],
      wechat: { sourceDirs: [], layout: '3x' },
      qq: { sourceDirs: [] },
    });
    expect(mail().configured).toBe(true);
    expect(im().configured).toBe(true);

    // 对方段写错（accounts 非法）不影响 IM server。
    writeJson(configPath, {
      inboxProjectRoot: inbox,
      accounts: [{ id: 'bad', provider: 'pop3' }],
      wechat: { sourceDirs: [], layout: '3x' },
      qq: { sourceDirs: [] },
    });
    expect(im().configured).toBe(true);
    expect(mail().configured).toBe(false);

    // 对方段写错（wechat 非法）不影响邮箱 server。
    writeJson(configPath, {
      inboxProjectRoot: inbox,
      accounts: [],
      wechat: { sourceDirs: [], layout: '5x' },
    });
    expect(mail().configured).toBe(true);
    expect(im().configured).toBe(false);

    // IM 域同样强制 inboxProjectRoot（错误文案与邮箱域一致）。
    writeJson(configPath, { accounts: [], wechat: { sourceDirs: [], layout: '3x' } });
    const imNoRoot = im();
    expect(imNoRoot.configured).toBe(false);
    expect(imNoRoot.error).toContain('inboxProjectRoot');
  });
});
