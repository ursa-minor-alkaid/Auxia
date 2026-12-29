// IM 归档 server 配置：只校验 IM 域（inboxProjectRoot + wechat 必填，qq 可选）。
// 与 admin-assistant 共用同一份 config.json；accounts 段存在与否、是否合法都不影响本 server。
import {
  loadConfigForDomains as loadDomainConfigs,
  resolveConfigPath,
} from '../../admin-shared/config-file.js';
import { validateImDomainRecord } from '../../admin-shared/validate.js';
import type { ImDomainConfig } from '../../admin-shared/validate.js';

export {
  DEFAULT_ALLOWED_EXTENSIONS,
  DEFAULT_BACKUP_LOOKBACK_DAYS,
  validateImDomain,
} from '../../admin-shared/validate.js';
export type {
  ImDomainConfig,
  QqBackupPolicyConfig,
  QqConfig,
  WechatBackupPolicyConfig,
  WechatConfig,
} from '../../admin-shared/validate.js';

/** IM 归档 server 配置：IM 域字段 + 加载状态。 */
export interface ImAppConfig extends ImDomainConfig {
  configured: boolean;
  configPath: string;
  error?: string;
}

export { resolveConfigPath };

function emptyConfig(configPath: string, error: string): ImAppConfig {
  return {
    configured: false,
    configPath,
    error,
    inboxProjectRoot: '',
    wechat: { sourceDirs: [], layout: '3x' },
    qq: { sourceDirs: [] },
  };
}

/**
 * 读取 IM 归档 server 配置：永不抛出。只校验 IM 域（inboxProjectRoot、wechat 必填，qq 可选），
 * 邮箱域（accounts 等）缺失或非法不影响本 server。
 */
export function loadImConfig(env: NodeJS.ProcessEnv = process.env): ImAppConfig {
  const loaded = loadDomainConfigs(env, ['im'], { im: validateImDomainRecord });
  const im = loaded.im;
  if (!loaded.configured || !im) {
    return emptyConfig(loaded.configPath, loaded.error ?? '配置校验失败');
  }
  return {
    configured: true,
    configPath: loaded.configPath,
    ...im,
  };
}
