import type { MailAccountConfig } from '../../core/config.js';
import type { ToolCtx } from '../../tools/types.js';
import { createGmailProvider, HttpGmailApi } from './gmail.js';
import { createImapProvider, createRealImapApi } from './imap.js';
import { createOutlookProvider, HttpOutlookApi } from './outlook.js';
import type { MailProvider } from './types.js';

// 测试注入点：按账号 id 覆盖 provider。真实运行时不注册任何覆盖。
const providerOverrides = new Map<string, MailProvider>();

export function setProviderOverride(accountId: string, provider: MailProvider): void {
  providerOverrides.set(accountId, provider);
}

export function clearProviderOverrides(): void {
  providerOverrides.clear();
}

export function createProvider(ctx: ToolCtx, account: MailAccountConfig): MailProvider {
  const override = providerOverrides.get(account.id);
  if (override) return override;
  switch (account.provider) {
    case 'gmail':
      return createGmailProvider(new HttpGmailApi(ctx, account));
    case 'outlook':
      return createOutlookProvider(new HttpOutlookApi(ctx, account));
    case 'imap':
      return createImapProvider(createRealImapApi(ctx, account));
    case 'm365':
      // 复用 IMAP 同步 / 窗口 / 批量 / 限频 / 归档管线，只替换认证为 XOAUTH2 accessToken。
      return createImapProvider(createRealImapApi(ctx, account), 'm365');
    default: {
      const exhaustive: never = account.provider;
      throw new Error(`不支持的邮箱 provider：${String(exhaustive)}`);
    }
  }
}
