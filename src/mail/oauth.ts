// 交互式授权（仅 CLI 使用，不暴露为 MCP 工具）：
// - Gmail：OAuth2Client + PKCE(S256) + 回环重定向 http://127.0.0.1:<port>，scope gmail.readonly。
// - Outlook：MSAL PublicClientApplication.acquireTokenInteractive（内置 PKCE + 回环），cachePlugin 落盘。
// 绝不打印任何 token / 授权码；只输出授权 URL 与最终 token 文件路径。
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library';
import type { MailAccountConfig } from '../core/config.js';
import type { ToolCtx } from '../tools/types.js';
import { AuthConfigError } from './errors.js';
import {
  normalizeOutlookClientId,
  promptOutlookClientId,
  renderOutlookRegistrationSteps,
} from './outlook-setup.js';
import { OUTLOOK_SCOPES, createMsalApp, writeMsalCacheWithClientId } from './providers/outlook.js';
import { GMAIL_READONLY_SCOPE } from './providers/gmail.js';
import { runM365DeviceAuthTerminal, runM365LoopbackAuthTerminal } from './m365-auth.js';
import {
  clearRefreshFailed,
  readConfiguredClientId,
  readConfiguredOAuthClientId,
  resolveOAuthSettings,
  resolveTokenPath,
  saveOAuthClientId,
  writeTokenFile,
} from './secret.js';

export type AccountAuthResult =
  | { kind: 'gmail' | 'outlook' | 'm365'; tokenPath: string }
  | { kind: 'imap'; message: string }
  | { kind: 'cancelled' };

export interface AccountAuthOptions {
  /** 命令行 `--client-id` 传入的客户端 ID（Outlook 非交互场景使用）。 */
  clientIdFlag?: string;
  /** 命令行 `--device` 强制走设备码流程（m365 账号默认即设备码）。 */
  device?: boolean;
  /** 命令行 `--loopback` 走回环（auth code + PKCE）授权（m365 账号设备码被禁 / 被条件访问阻断时使用）。 */
  loopback?: boolean;
  /** stdin 是否交互终端；默认取 process.stdin.isTTY。 */
  isTTY?: boolean;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  /** 打印注册步骤 / 提示；默认写 stdout。 */
  print?: (text: string) => void;
  /** 可注入授权函数，便于测试 mock。 */
  authorizeOutlook?: (ctx: ToolCtx, account: MailAccountConfig) => Promise<{ tokenPath: string }>;
  /** 可注入 m365 设备码授权函数，便于测试 mock。 */
  authorizeM365Device?: (ctx: ToolCtx, account: MailAccountConfig) => Promise<{ tokenPath: string }>;
  /** 可注入 m365 回环授权函数，便于测试 mock。 */
  authorizeM365Loopback?: (ctx: ToolCtx, account: MailAccountConfig) => Promise<{ tokenPath: string }>;
}

function launchBrowser(command: string, args: string[]): void {
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // 无法自动打开浏览器时，用户可手动复制终端打印的授权 URL
  }
}

export async function openExternalBrowser(url: string): Promise<void> {
  process.stdout.write(`请在浏览器中完成授权（如未自动打开，请手动复制下面的 URL）：\n${url}\n`);
  if (process.platform === 'win32') {
    launchBrowser('rundll32', ['url.dll,FileProtocolHandler', url]);
  } else if (process.platform === 'darwin') {
    launchBrowser('open', [url]);
  } else {
    launchBrowser('xdg-open', [url]);
  }
}

export async function authorizeGmail(ctx: ToolCtx, account: MailAccountConfig): Promise<{ tokenPath: string }> {
  const settings = resolveOAuthSettings(ctx, account);

  const server = createServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(settings.redirectPort ?? 0, '127.0.0.1', () => resolveListen());
  });

  try {
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    if (port <= 0) throw new AuthConfigError('无法分配回环重定向端口');
    const redirectUri = `http://127.0.0.1:${port}`;
    const client = new OAuth2Client({
      clientId: settings.clientId,
      clientSecret: settings.clientSecret === '' ? undefined : settings.clientSecret,
      redirectUri,
    });
    const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();
    const state = randomBytes(16).toString('hex');
    const authUrl = client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: [GMAIL_READONLY_SCOPE],
      code_challenge_method: CodeChallengeMethod.S256,
      code_challenge: codeChallenge,
      redirect_uri: redirectUri,
      state,
    });

    const codePromise = new Promise<string>((resolveCode, rejectCode) => {
      const timer = setTimeout(() => rejectCode(new AuthConfigError('授权超时（10 分钟），请重试')), 10 * 60 * 1000);
      timer.unref?.();
      server.on('request', (req, res) => {
        try {
          const url = new URL(req.url ?? '/', redirectUri);
          if (url.pathname !== '/' && url.pathname !== '/callback') {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Not found');
            return;
          }
          const error = url.searchParams.get('error');
          const code = url.searchParams.get('code');
          const returnedState = url.searchParams.get('state');
          if (error) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<h1>授权失败，请回到终端查看。</h1>');
            clearTimeout(timer);
            rejectCode(new AuthConfigError('授权被拒绝或失败（请查看浏览器提示）'));
            return;
          }
          if (!code || returnedState !== state) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<h1>授权回调校验失败。</h1>');
            clearTimeout(timer);
            rejectCode(new AuthConfigError('授权回调缺少 code 或 state 不匹配'));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h1>授权完成，可关闭此页面。</h1>');
          clearTimeout(timer);
          resolveCode(code);
        } catch {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Bad request');
        }
      });
    });

    await openExternalBrowser(authUrl);
    const code = await codePromise;
    const { tokens } = await client.getToken({ code, codeVerifier, redirect_uri: redirectUri });
    if (!tokens.refresh_token) {
      throw new AuthConfigError('未获得 refresh_token：请在 Google 账号中撤销旧授权后重试，或确认已设置 access_type=offline');
    }
    writeTokenFile(settings.tokenPath, {
      provider: 'gmail',
      client_id: settings.clientId,
      refresh_token: tokens.refresh_token,
      access_token: tokens.access_token ?? '',
      expiry_date: tokens.expiry_date ?? null,
      scope: tokens.scope ?? GMAIL_READONLY_SCOPE,
      token_type: tokens.token_type ?? 'Bearer',
    });
    clearRefreshFailed(settings.tokenPath);
    return { tokenPath: settings.tokenPath };
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
}

export async function authorizeOutlook(ctx: ToolCtx, account: MailAccountConfig): Promise<{ tokenPath: string }> {
  const settings = resolveOAuthSettings(ctx, account);
  const pca = createMsalApp(settings);
  const result = await pca.acquireTokenInteractive({
    scopes: OUTLOOK_SCOPES,
    openBrowser: async (url: string) => {
      await openExternalBrowser(url);
    },
    preferredPort: settings.redirectPort,
    successTemplate: '<h1>授权完成，可关闭此页面。</h1>',
    errorTemplate: '<h1>授权失败，请回到终端查看。</h1>',
  });
  if (!result?.accessToken) throw new AuthConfigError('授权未返回访问令牌');
  // 首次授权时 token 文件里可能只有刚保存的 client_id，这里把 MSAL 缓存合并进去而不是跳过写入
  writeMsalCacheWithClientId(settings.tokenPath, pca.getTokenCache().serialize());
  clearRefreshFailed(settings.tokenPath);
  return { tokenPath: settings.tokenPath };
}

/**
 * Outlook 缺客户端 ID 时的准备步骤：
 * --client-id 优先校验并保存；否则打印注册步骤，交互终端里提示粘贴 GUID 并保存到 token 文件。
 * 非交互终端只打印指引并抛错，不阻塞等待输入；用户直接回车返回 cancelled。
 */
export async function ensureOutlookClientId(
  ctx: ToolCtx,
  account: MailAccountConfig,
  options: AccountAuthOptions = {},
): Promise<{ kind: 'ready'; clientIdOverride?: string } | { kind: 'cancelled' }> {
  const print = options.print ?? ((text: string) => process.stdout.write(`${text}\n`));
  const tokenPath = resolveTokenPath(ctx, account);

  if (options.clientIdFlag !== undefined) {
    const normalized = normalizeOutlookClientId(options.clientIdFlag);
    if (normalized === null) {
      print(renderOutlookRegistrationSteps());
      throw new AuthConfigError('--client-id 不是合法的「应用程序(客户端) ID」（应为 8-4-4-4-12 的 GUID）');
    }
    const configured = readConfiguredOAuthClientId(account);
    saveOAuthClientId(tokenPath, normalized);
    if (configured !== '' && configured.toLowerCase() !== normalized.toLowerCase()) {
      print('配置里的 oauth.clientId 与 --client-id 不一致，本次使用 --client-id，建议同步修改配置');
    }
    return { kind: 'ready', clientIdOverride: normalized };
  }

  if (readConfiguredClientId(ctx, account) !== '') return { kind: 'ready' };

  print(renderOutlookRegistrationSteps());
  const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY);
  if (!isTTY) {
    throw new AuthConfigError(
      '当前不是交互终端，无法读取「应用程序(客户端) ID」：请在配置的 oauth.clientId 里填写，或用 --client-id <ID> 传入后重新运行授权命令',
    );
  }
  const prompted = await promptOutlookClientId({
    input: options.input ?? process.stdin,
    output: options.output ?? process.stdout,
  });
  if (prompted.kind === 'cancelled') {
    print('已取消授权。');
    return { kind: 'cancelled' };
  }
  saveOAuthClientId(tokenPath, prompted.clientId);
  print(`已保存客户端 ID 到：${tokenPath}`);
  return { kind: 'ready' };
}

/** IMAP 账号的授权说明：按 imap.host 区分 QQ / Gmail / 其它主机；不读取也不回显任何凭据。 */
export function imapAuthMessage(account: MailAccountConfig): string {
  const hostRaw = account.imap?.host;
  const host = typeof hostRaw === 'string' && hostRaw.trim() !== '' ? hostRaw.trim().toLowerCase() : 'imap.qq.com';
  if (host === 'imap.qq.com') {
    return 'IMAP 账号使用授权码，不走交互式 OAuth：请在 QQ 邮箱网页版开启 IMAP 并生成授权码，写入账号 secretRef 指向的文件或环境变量（本工具不读取、不回显授权码）。';
  }
  if (host === 'imap.gmail.com') {
    return 'Gmail 推荐使用「应用专用密码」+ IMAP，不走交互式 OAuth：请先为 Google 账号开启两步验证，再到 Google 账号页的「安全性 → 应用专用密码」生成 16 位应用专用密码（去掉空格），写入账号 secretRef 指向的本地文件或环境变量。不要写进 config.json，也不要发给模型（本工具不读取、不回显应用专用密码）。';
  }
  return 'IMAP 账号使用授权码或应用专用密码，不走交互式 OAuth：请在邮箱网页版开启 IMAP 并生成授权码 / 应用专用密码，写入账号 secretRef 指向的文件或环境变量（本工具不读取、不回显凭据）。';
}

export async function runAccountAuth(
  ctx: ToolCtx,
  account: MailAccountConfig,
  options: AccountAuthOptions = {},
): Promise<AccountAuthResult> {
  if (account.provider === 'imap') {
    return {
      kind: 'imap',
      message: imapAuthMessage(account),
    };
  }
  if (account.provider === 'gmail') {
    const { tokenPath } = await authorizeGmail(ctx, account);
    return { kind: 'gmail', tokenPath };
  }
  if (account.provider === 'm365') {
    if (options.loopback === true) {
      // --loopback：回环 auth code + PKCE（MSAL acquireTokenInteractive），不打开浏览器时无法用设备码时改走这里。
      const authorize =
        options.authorizeM365Loopback ??
        ((authCtx: ToolCtx, authAccount: MailAccountConfig) =>
          runM365LoopbackAuthTerminal(authCtx, authAccount, {
            ...(options.print ? { print: options.print } : {}),
            openBrowser: openExternalBrowser,
          }));
      const { tokenPath } = await authorize(ctx, account);
      return { kind: 'm365', tokenPath };
    }
    // m365 默认走设备码流程（--device 同样走这里）；不需要注册应用或回环端口。
    const authorize =
      options.authorizeM365Device ??
      ((authCtx: ToolCtx, authAccount: MailAccountConfig) =>
        runM365DeviceAuthTerminal(authCtx, authAccount, options.print ? { print: options.print } : {}));
    const { tokenPath } = await authorize(ctx, account);
    return { kind: 'm365', tokenPath };
  }
  const prepared = await ensureOutlookClientId(ctx, account, options);
  if (prepared.kind === 'cancelled') return { kind: 'cancelled' };
  const effectiveAccount =
    prepared.clientIdOverride !== undefined ? withOAuthClientId(account, prepared.clientIdOverride) : account;
  const authorize = options.authorizeOutlook ?? authorizeOutlook;
  const { tokenPath } = await authorize(ctx, effectiveAccount);
  return { kind: 'outlook', tokenPath };
}

/** 本次授权使用命令行传入的 clientId（不修改配置），仅覆盖传入账号对象的 oauth.clientId。 */
function withOAuthClientId(account: MailAccountConfig, clientId: string): MailAccountConfig {
  const rawOauth = (account as { oauth?: unknown }).oauth;
  const oauth =
    rawOauth && typeof rawOauth === 'object' && !Array.isArray(rawOauth)
      ? { ...(rawOauth as Record<string, unknown>) }
      : {};
  oauth.clientId = clientId;
  return { ...account, oauth } as MailAccountConfig;
}
