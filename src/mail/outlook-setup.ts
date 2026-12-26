// Outlook 首次授权的客户端 ID 引导与常见报错提示（仅 CLI / 测试使用，不暴露给模型）。
// 注册步骤文案集中在这里，CLI 打印与 README 共用同一份文字；错误提示是纯函数，便于单测。
import { createInterface } from 'node:readline/promises';

export const OUTLOOK_REGISTRATION_HEADER = '首次使用 Outlook 需要先免费注册一个微软应用（只需做一次）：';

export const OUTLOOK_REGISTRATION_STEPS: readonly string[] = [
  '1. 浏览器打开 https://entra.microsoft.com ，用要归档的微软账号登录（个人 Outlook / Hotmail / Live 账号，或公司 / 学校账号都可以）。个人账号如果提示没有目录 / 租户，按页面引导创建一个（免费）。',
  '2. 左侧「应用注册」→「新注册」。名称随意；「支持的帐户类型」选「任何组织目录中的帐户和个人 Microsoft 帐户」；点「注册」。',
  '3. 左侧「身份验证」→「添加平台」→ 选「移动和桌面应用程序」→ 在重定向 URI 里勾选 `http://localhost` →「配置」。',
  '4. 同一页往下，「高级设置」→「允许公共客户端流」选「是」→「保存」。',
  '5. （建议）左侧「API 权限」→「添加权限」→ Microsoft Graph →「委托的权限」→ 勾选 `Mail.Read`、`User.Read`、`offline_access`。',
  '6. 左侧「概述」，复制「应用程序(客户端) ID」。',
];

export function renderOutlookRegistrationSteps(): string {
  return [OUTLOOK_REGISTRATION_HEADER, ...OUTLOOK_REGISTRATION_STEPS].join('\n');
}

const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 校验并归一化客户端 ID（微软应用注册的「应用程序(客户端) ID」是 GUID）。不合法返回 null。 */
export function normalizeOutlookClientId(input: string): string | null {
  const trimmed = typeof input === 'string' ? input.trim() : '';
  return GUID_PATTERN.test(trimmed) ? trimmed : null;
}

export interface ClientIdPromptStreams {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
}

export type ClientIdPromptResult = { kind: 'client-id'; clientId: string } | { kind: 'cancelled' };

/** 交互式询问客户端 ID：空行退出；格式不对则说明并重新提示；输入流关闭 / EOF / Ctrl+C 一律按取消返回。 */
export async function promptOutlookClientId(streams: ClientIdPromptStreams): Promise<ClientIdPromptResult> {
  const input = streams.input as NodeJS.ReadableStream & { readableEnded?: boolean; destroyed?: boolean };
  if (input.readableEnded || input.destroyed) return { kind: 'cancelled' };
  const rl = createInterface({ input: streams.input, output: streams.output });
  let cancelled = false;
  let signalCancel: (() => void) | null = null;
  const cancelSignal = new Promise<{ kind: 'cancelled' }>((resolve) => {
    signalCancel = () => resolve({ kind: 'cancelled' });
  });
  const onCancel = (): void => {
    cancelled = true;
    signalCancel?.();
    try {
      rl.close();
    } catch {
      // 忽略关闭失败
    }
  };
  process.on('SIGINT', onCancel);
  rl.on('SIGINT', onCancel);
  rl.once('close', onCancel);
  try {
    for (;;) {
      if (cancelled) return { kind: 'cancelled' };
      const answerPromise = rl.question('请粘贴「应用程序(客户端) ID」（直接回车退出）：').then(
        (value) => ({ kind: 'answer' as const, value }),
        () => ({ kind: 'cancelled' as const }),
      );
      const raced = await Promise.race([answerPromise, cancelSignal]);
      if (cancelled || raced.kind === 'cancelled') return { kind: 'cancelled' };
      const trimmed = raced.value.trim();
      if (trimmed === '') return { kind: 'cancelled' };
      if (normalizeOutlookClientId(trimmed) !== null) {
        return { kind: 'client-id', clientId: trimmed };
      }
      streams.output.write(
        '格式不对：应用程序(客户端) ID 应为 8-4-4-4-12 的 GUID（例如 12345678-1234-1234-1234-123456789abc）。请重新粘贴，或直接回车退出。\n',
      );
    }
  } finally {
    process.removeListener('SIGINT', onCancel);
    rl.removeListener('SIGINT', onCancel);
    rl.removeListener('close', onCancel);
    rl.close();
  }
}

/** 把错误对象里可能有用的错误码 / 消息拼成一段文本（MSAL 的 errorCode 常不在 message 里）。 */
export function extractAuthErrorText(err: unknown): string {
  if (!(err instanceof Error)) return typeof err === 'string' ? err : String(err);
  const parts: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === 'string' && value.trim() !== '' && !parts.includes(value.trim())) {
      parts.push(value.trim());
    }
  };
  const record = err as unknown as Record<string, unknown>;
  push(record.errorCode);
  push(record.subError);
  push(err.message);
  return parts.join(' ');
}

/**
 * 打码授权码与令牌值：覆盖 URL 查询串 / 片段（?code=、&access_token=、#id_token=）、
 * 裸 key=、JSON "key":"…"（单双引号）、冒号 key: … 与 URL 编码 key%3D…；
 * 键名限定为 code / access_token / refresh_token / id_token，且前一字符不能是字母、数字或下划线
 * （因此 error_code / errorCode / status_code 这类错误码不受影响）。
 */
export function redactOAuthErrorParams(message: string): string {
  const key = '(code|access_token|refresh_token|id_token)';
  // 键名前不能是字母 / 数字 / 下划线（避开 error_code / errorCode / status_code），
  // 但 URL 编码的查询分隔符 %26 后允许出现键名。
  const boundary = '(?:(?<![A-Za-z0-9_])|(?<=%26))';
  const encodedValue = "(?:(?!%26)[^&#\\s\"',;)}])+";
  const colonValue = "[^\\s\"',;)}]+";
  let out = message;
  // JSON / 带引号的键值：{"code":"secret"} 或 {'code': 'secret'}
  out = out.replace(
    new RegExp(`${boundary}(["'])${key}\\1(\\s*:\\s*)(["'])([^"'\\\\]*)\\4`, 'gi'),
    '$1$2$1$3$4[REDACTED]$4',
  );
  // URL 查询串 / 裸 key= / URL 编码 key%3D
  out = out.replace(new RegExp(`${boundary}${key}(=|%3[dD])${encodedValue}`, 'gi'), '$1$2[REDACTED]');
  // 冒号形式：code: secret
  out = out.replace(new RegExp(`${boundary}${key}(\\s*:\\s*)${colonValue}`, 'gi'), '$1$2[REDACTED]');
  return out;
}

/**
 * 按错误码 / 关键词给出中文「→ 怎么办」。只返回追加行；无法识别时返回 null（原样输出错误码与消息）。
 * 顺序有意：用户取消（含 AADSTS65004）与网络错误先于 access_denied / 泛化超时判断。
 */
export function outlookAuthErrorHint(message: string): string | null {
  if (/AADSTS7000218/i.test(message)) {
    return '→ 怎么办：打开应用注册的「身份验证 → 高级设置」，把「允许公共客户端流」设为「是」并保存。';
  }
  if (/AADSTS700016/i.test(message)) {
    return '→ 怎么办：客户端 ID 可能贴错，或应用注册时选的帐户类型不对（应选「任何组织目录中的帐户和个人 Microsoft 帐户」）。';
  }
  if (/AADSTS650053|invalid_scope/i.test(message)) {
    return '→ 怎么办：确认应用注册的「API 权限」里有 Mail.Read，然后重新运行授权命令。';
  }
  if (/AADSTS65001|consent_required|需要管理员批准/i.test(message)) {
    return '→ 怎么办：学校 / 公司账号可能需要管理员批准：可先按 README「学校 / 公司账号」一节的办法尝试（把邮件客户端应用 ID 填入 oauth.clientId 后用授权命令登录），或联系管理员同意 Mail.Read 权限。';
  }
  if (/AADSTS65004|user[_ ]?cancel|authentication[_ ]?cancel|window[^.]{0,30}\bclosed|窗口.{0,12}关闭|用户取消|取消授权|授权被拒绝/i.test(message)) {
    return '→ 怎么办：请重新运行授权命令。';
  }
  if (/AADSTS53003|access_denied/i.test(message)) {
    return '→ 怎么办：公司 / 学校账号被管理员的条件访问策略拦截，需要联系管理员放行或同意。';
  }
  if (/interaction_required|login_required|consent_required/i.test(message)) {
    return '→ 怎么办：请重新运行授权命令。';
  }
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET/.test(message)) {
    return '→ 怎么办：请检查网络；本机直连不了 login.microsoftonline.com 时请在配置里加 "proxy"（如 http://127.0.0.1:7890），并确认浏览器的系统代理已开。';
  }
  if (/超时|timed?\s?out/i.test(message)) {
    return '→ 怎么办：请重新运行授权命令。';
  }
  return null;
}

/** 组装最终展示给用户的 Outlook 授权失败文本：先打码，再追加「→ 怎么办」。 */
export function formatOutlookAuthError(message: string): string {
  const safe = redactOAuthErrorParams(message);
  const hint = outlookAuthErrorHint(safe);
  return hint ? `${safe}\n${hint}` : safe;
}
