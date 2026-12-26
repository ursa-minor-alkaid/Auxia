// MSAL 自定义 NetworkClient：MSAL 7.x 的默认 HttpClient 基于原生 fetch，没有 proxyUrl 配置项，
// 只能通过 `system.networkClient`（INetworkModule）注入。这里用 Node https 模块 + 代理 Agent 实现，
// 支持 http / https 代理（HTTP CONNECT）与 socks / socks4 / socks4a / socks5 代理。
// 只用于 Outlook 的 MSAL 登录与令牌请求；不用于 Graph 数据请求（本机直连可达）。
import { lookup } from 'node:dns/promises';
import { Agent as HttpsAgent, request as httpsRequest, type RequestOptions } from 'node:https';
import { isIP } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import type { INetworkModule, NetworkRequestOptions, NetworkResponse } from '@azure/msal-node';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksClient, type SocksProxy } from 'socks';

function unbracketAddress(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function decodeUserInfo(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseProxy(proxyUrl: string): URL {
  const url = new URL(proxyUrl);
  if (!['http:', 'https:', 'socks:', 'socks4:', 'socks4a:', 'socks5:'].includes(url.protocol)) {
    throw new Error('不支持的代理协议');
  }
  return url;
}

/** SOCKS 代理的 HTTPS Agent：经 SocksClient 建立到目标主机的隧道后再做 TLS 握手。 */
class SocksHttpsAgent extends HttpsAgent {
  private readonly proxyUrl: URL;

  constructor(proxyUrl: URL) {
    super({ keepAlive: false });
    this.proxyUrl = proxyUrl;
  }

  override createConnection(
    options: RequestOptions,
    callback?: (err: Error | null, stream: TLSSocket) => void,
  ): undefined {
    const done = (err: Error | null, socket?: TLSSocket): void => {
      if (!callback) return;
      if (err) callback(err, undefined as unknown as TLSSocket);
      else callback(null, socket as TLSSocket);
    };
    const targetHost = unbracketAddress(String(options.hostname ?? options.host ?? ''));
    const targetPort = Number(options.port ?? 443);
    const protocol = this.proxyUrl.protocol.replace(/:$/, '').toLowerCase();
    const proxy: SocksProxy = {
      host: unbracketAddress(this.proxyUrl.hostname),
      port: Number(this.proxyUrl.port) || 1080,
      type: protocol === 'socks4' || protocol === 'socks4a' ? 4 : 5,
    };
    if (this.proxyUrl.username !== '' || this.proxyUrl.password !== '') {
      proxy.userId = decodeUserInfo(this.proxyUrl.username);
      proxy.password = decodeUserInfo(this.proxyUrl.password);
    }

    void (async () => {
      let destinationHost = targetHost;
      if (proxy.type === 4 && protocol === 'socks4' && !isIP(destinationHost)) {
        destinationHost = (await lookup(destinationHost, { family: 4 })).address;
      }
      const info = await SocksClient.createConnection({
        command: 'connect',
        proxy,
        destination: { host: destinationHost, port: targetPort },
      });
      const tlsSocket = tlsConnect({
        socket: info.socket,
        servername: options.servername ?? (isIP(targetHost) ? undefined : targetHost),
        rejectUnauthorized: options.rejectUnauthorized ?? true,
      });
      tlsSocket.once('secureConnect', () => done(null, tlsSocket));
      tlsSocket.once('error', (err) => done(err));
    })().catch((err: unknown) => {
      done(err instanceof Error ? err : new Error(String(err)));
    });
    return undefined;
  }
}

function createAgent(proxyUrl: string): HttpsProxyAgent<string> | SocksHttpsAgent {
  const url = parseProxy(proxyUrl);
  if (url.protocol === 'http:' || url.protocol === 'https:') return new HttpsProxyAgent(proxyUrl);
  return new SocksHttpsAgent(url);
}

function normalizeHeaders(headers: NetworkRequestOptions['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [key, value] of Object.entries(headers)) out[key] = String(value);
  return out;
}

/**
 * 创建走本地代理的 MSAL 网络客户端。端点只接受 https，请求经代理 CONNECT / SOCKS 隧道发出；
 * 错误信息不包含代理地址里的任何凭据（配置校验已禁止带认证的代理）。
 */
export function createProxyNetworkClient(proxyUrl: string): INetworkModule {
  const agent = createAgent(proxyUrl);

  async function request<T>(
    url: string,
    method: 'GET' | 'POST',
    options?: NetworkRequestOptions,
    timeout?: number,
  ): Promise<NetworkResponse<T>> {
    const headers = normalizeHeaders(options?.headers);
    const body = method === 'POST' ? (options?.body ?? '') : undefined;
    return await new Promise<NetworkResponse<T>>((resolve, reject) => {
      const req = httpsRequest(
        url,
        {
          method,
          headers,
          agent,
          ...(timeout && timeout > 0 ? { signal: AbortSignal.timeout(timeout) } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer | string) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          res.on('error', (err) => reject(new Error(`Network request failed: ${err.message}`)));
          res.on('end', () => {
            const responseHeaders: Record<string, string> = {};
            for (const [key, value] of Object.entries(res.headers)) {
              if (value === undefined) continue;
              responseHeaders[key] = Array.isArray(value) ? value.join(', ') : String(value);
            }
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
              resolve({ headers: responseHeaders, body: parsed, status: res.statusCode ?? 0 });
            } catch (err) {
              reject(new Error(`Failed to parse response: ${err instanceof Error ? err.message : 'invalid JSON'}`));
            }
          });
        },
      );
      req.on('error', (err) => reject(new Error(`Network request failed: ${err.message}`)));
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  return {
    sendGetRequestAsync: <T>(url: string, options?: NetworkRequestOptions, timeout?: number) =>
      request<T>(url, 'GET', options, timeout),
    sendPostRequestAsync: <T>(url: string, options?: NetworkRequestOptions) =>
      request<T>(url, 'POST', options),
  };
}
