// 邮箱域错误类型：所有 message 均为固定中文短句，不携带任何凭据、正文或响应体内容。

export class MailToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MailToolError';
  }
}

export class FilterError extends MailToolError {
  constructor(message: string) {
    super(message);
    this.name = 'FilterError';
  }
}

/** 凭据缺失 / 无法读取 / 认证失败（不包含凭据值）。 */
export class CredentialError extends MailToolError {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialError';
  }
}

/** 邮箱请求网络 / 代理不可达（与凭据问题区分，避免误报 refresh_failed）。 */
export class MailNetworkError extends MailToolError {
  constructor(message: string) {
    super(message);
    this.name = 'MailNetworkError';
  }
}

export class AuthConfigError extends MailToolError {
  constructor(message: string) {
    super(message);
    this.name = 'AuthConfigError';
  }
}

/** token 续期失败（refresh_failed）：调用方负责写入标记并显式告警，不得静默失败。 */
export class RefreshFailedError extends MailToolError {
  constructor(message = '凭据续期失败（refresh_failed），需要重新运行授权 CLI') {
    super(message);
    this.name = 'RefreshFailedError';
  }
}

/** provider HTTP 层错误；只保留状态码与错误码，不保存响应正文。 */
export class ProviderHttpError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'ProviderHttpError';
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderError';
  }
}
