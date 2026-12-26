// MSAL 自定义 NetworkClient：MSAL 7.x 的默认 HttpClient 基于原生 fetch，没有 proxyUrl 配置项，
// 只能通过 `system.networkClient`（INetworkModule）注入。这里用 Node https 模块 + 代理 Agent 实现，
// 支持 http / https 代理（HTTP CONNECT）与 socks / socks4 / socks4a / socks5 代理。
// 只用于 Outlook 的 MSAL 登录与令牌请求；不用于 Graph 数据请求（本机直连可达）。
import { lookup } from 'node:dns/promises';
import type { ClientRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest, type RequestOptions } from 'node:https';
import net, { isIP, type Socket } from 'node:net';
import tls, { type TLSSocket } from 'node:tls';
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

/**
 * 追踪 HTTP(S) 代理在 CONNECT 握手阶段的底层 socket。
 * 握手期间 ClientRequest.socket 尚未赋值（HttpsProxyAgent 异步建连），销毁请求时需一并销毁这里登记的 socket。
 */
class TrackedHttpsProxyAgent extends HttpsProxyAgent<string> {
  private readonly handshakeSockets = new WeakMap<ClientRequest, Socket>();

  override connect(
    req: ClientRequest,
    opts: Parameters<HttpsProxyAgent<string>['connect']>[1],
  ): Promise<Socket> {
    const originalNetConnect = net.connect as unknown as (...args: unknown[]) => Socket;
    const originalTlsConnect = tls.connect as unknown as (...args: unknown[]) => TLSSocket;
    const record = <T extends Socket>(socket: T): T => {
      this.handshakeSockets.set(req, socket);
      return socket;
    };
    // https-proxy-agent 在 async connect 的同步阶段调用 net.connect / tls.connect 创建底层 socket；
    // 仅在该同步窗口内临时记录，随后立即恢复，使请求与握手 socket 一一对应。
    net.connect = ((...args: unknown[]) =>
      record(originalNetConnect(...args))) as unknown as typeof net.connect;
    tls.connect = ((...args: unknown[]) =>
      record(originalTlsConnect(...args))) as unknown as typeof tls.connect;
    try {
      return super.connect(req, opts);
    } finally {
      net.connect = originalNetConnect as unknown as typeof net.connect;
      tls.connect = originalTlsConnect as unknown as typeof tls.connect;
    }
  }

  destroyHandshakeSocket(req: ClientRequest): void {
    const socket = this.handshakeSockets.get(req);
    if (!socket) return;
    this.handshakeSockets.delete(req);
    try {
      socket.destroy();
    } catch {
      // 忽略关闭失败
    }
  }
}

/** SOCKS 代理的 HTTPS Agent：经 SocksClient 建立到目标主机的隧道后再做 TLS 握手。 */
export class SocksHttpsAgent extends HttpsAgent {
  private readonly proxyUrl: URL;
  private readonly handshakeSockets = new WeakMap<ClientRequest, Socket>();
  private pendingRequest: ClientRequest | undefined;

  constructor(proxyUrl: URL) {
    super({ keepAlive: false });
    this.proxyUrl = proxyUrl;
  }

  /** Node Agent 在调用 createConnection 前会先调用 createSocket；在此把请求与本次握手关联。 */
  createSocket(
    req: ClientRequest,
    options: RequestOptions,
    callback: (err: Error | null, socket: Socket) => void,
  ): void {
    this.pendingRequest = req;
    try {
      const base = HttpsAgent.prototype as unknown as {
        createSocket(
          this: HttpsAgent,
          req: ClientRequest,
          options: RequestOptions,
          callback: (err: Error | null, socket: Socket) => void,
        ): void;
      };
      base.createSocket.call(this, req, options, callback);
    } finally {
      this.pendingRequest = undefined;
    }
  }

  destroyHandshakeSocket(req: ClientRequest): void {
    const socket = this.handshakeSockets.get(req);
    if (!socket) return;
    this.handshakeSockets.delete(req);
    try {
      socket.destroy();
    } catch {
      // 忽略关闭失败
    }
  }

  protected async openSocksSocket(
    proxy: SocksProxy,
    destinationHost: string,
    targetPort: number,
  ): Promise<Socket> {
    const info = await SocksClient.createConnection({
      command: 'connect',
      proxy,
      destination: { host: destinationHost, port: targetPort },
    });
    return info.socket;
  }

  protected createTlsSocket(rawSocket: Socket, options: RequestOptions, targetHost: string): TLSSocket {
    return tls.connect({
      socket: rawSocket,
      servername: options.servername ?? (isIP(targetHost) ? undefined : targetHost),
      rejectUnauthorized: options.rejectUnauthorized ?? true,
    });
  }

  override createConnection(
    options: RequestOptions,
    callback?: (err: Error | null, stream: TLSSocket) => void,
  ): undefined {
    const request = this.pendingRequest;
    let finished = false;
    const done = (err: Error | null, socket?: TLSSocket): void => {
      if (finished) return;
      finished = true;
      if (!callback) return;
      if (err) callback(err, undefined as unknown as TLSSocket);
      else callback(null, socket as TLSSocket);
    };
    const destroyQuietly = (socket?: Socket | TLSSocket | null): void => {
      try {
        socket?.destroy();
      } catch {
        // 忽略关闭失败
      }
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
      let rawSocket: Socket | undefined;
      let tlsSocket: TLSSocket | undefined;
      let onError: ((err: Error) => void) | undefined;
      let onSecure: (() => void) | undefined;
      try {
        let destinationHost = targetHost;
        if (proxy.type === 4 && protocol === 'socks4' && !isIP(destinationHost)) {
          destinationHost = (await lookup(destinationHost, { family: 4 })).address;
        }
        rawSocket = await this.openSocksSocket(proxy, destinationHost, targetPort);
        if (request) this.handshakeSockets.set(request, rawSocket);
        if (finished) {
          destroyQuietly(rawSocket);
          return;
        }
        tlsSocket = this.createTlsSocket(rawSocket, options, targetHost);
        onError = (err: Error) => {
          if (tlsSocket && onError) tlsSocket.removeListener('error', onError);
          if (tlsSocket && onSecure) tlsSocket.removeListener('secureConnect', onSecure);
          destroyQuietly(tlsSocket);
          destroyQuietly(rawSocket);
          done(err);
        };
        onSecure = () => {
          if (tlsSocket && onError) tlsSocket.removeListener('error', onError);
          done(null, tlsSocket);
        };
        tlsSocket.once('secureConnect', onSecure);
        tlsSocket.once('error', onError);
      } catch (err) {
        if (tlsSocket && onError) tlsSocket.removeListener('error', onError);
        if (tlsSocket && onSecure) tlsSocket.removeListener('secureConnect', onSecure);
        destroyQuietly(tlsSocket);
        destroyQuietly(rawSocket);
        done(err instanceof Error ? err : new Error(String(err)));
      }
    })();
    return undefined;
  }
}

function createAgent(proxyUrl: string): TrackedHttpsProxyAgent | SocksHttpsAgent {
  const url = parseProxy(proxyUrl);
  if (url.protocol === 'http:' || url.protocol === 'https:') return new TrackedHttpsProxyAgent(proxyUrl);
  return new SocksHttpsAgent(url);
}

function normalizeHeaders(headers: NetworkRequestOptions['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [key, value] of Object.entries(headers)) out[key] = String(value);
  return out;
}

const DEFAULT_PROXY_REQUEST_TIMEOUT_MS = 30_000;

type ProxyRequestOptions = NetworkRequestOptions & { signal?: AbortSignal };

/**
 * 创建走本地代理的 MSAL 网络客户端。端点只接受 https，请求经代理 CONNECT / SOCKS 隧道发出；
 * 错误信息不包含代理地址里的任何凭据（配置校验已禁止带认证的代理）。
 * timeoutMs 为单请求超时（默认 30 秒，测试可调小）；超时或外部取消信号会立即销毁请求与底层连接。
 */
export function createProxyNetworkClient(
  proxyUrl: string,
  timeoutOrOptions: number | { timeoutMs?: number } = DEFAULT_PROXY_REQUEST_TIMEOUT_MS,
): INetworkModule {
  // 构造时先校验协议，不支持的协议立即报错（与旧行为一致）。
  parseProxy(proxyUrl);
  const rawTimeout =
    typeof timeoutOrOptions === 'number' ? timeoutOrOptions : timeoutOrOptions?.timeoutMs;
  const defaultTimeout =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? rawTimeout
      : DEFAULT_PROXY_REQUEST_TIMEOUT_MS;

  async function request<T>(
    url: string,
    method: 'GET' | 'POST',
    options?: NetworkRequestOptions,
    timeout?: number,
  ): Promise<NetworkResponse<T>> {
    const headers = normalizeHeaders(options?.headers);
    const body = method === 'POST' ? (options?.body ?? '') : undefined;
    const signal = (options as ProxyRequestOptions | undefined)?.signal;
    const effectiveTimeout = timeout && timeout > 0 ? timeout : defaultTimeout;
    const agent = createAgent(proxyUrl);

    return await new Promise<NetworkResponse<T>>((resolve, reject) => {
      let done = false;
      let timer: NodeJS.Timeout | undefined;
      let req: ReturnType<typeof httpsRequest> | undefined;
      let res: import('node:http').IncomingMessage | undefined;
      const cleanup = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener('abort', onAbort);
      };
      const destroyAll = (): void => {
        try {
          res?.destroy();
        } catch {
          // 忽略
        }
        try {
          req?.destroy();
        } catch {
          // 忽略
        }
        try {
          req?.socket?.destroy();
        } catch {
          // 忽略
        }
        if (req) {
          try {
            agent.destroyHandshakeSocket(req);
          } catch {
            // 忽略
          }
        }
        try {
          agent.destroy();
        } catch {
          // 忽略
        }
      };
      const fail = (error: Error, destroy = false): void => {
        if (done) return;
        done = true;
        cleanup();
        if (destroy) destroyAll();
        reject(error);
      };
      const onAbort = (): void => {
        fail(new Error('请求已取消'), true);
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      timer = setTimeout(() => {
        fail(new Error('网络请求超时'), true);
      }, effectiveTimeout);
      timer.unref?.();

      try {
        req = httpsRequest(url, { method, headers, agent }, (incoming) => {
          res = incoming;
          if (done) {
            incoming.destroy();
            return;
          }
          const chunks: Buffer[] = [];
          incoming.on('data', (chunk: Buffer | string) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          incoming.on('error', (err) => fail(new Error(`Network request failed: ${err.message}`)));
          incoming.on('aborted', () => fail(new Error('Network request failed: response aborted')));
          incoming.on('end', () => {
            if (done) return;
            done = true;
            cleanup();
            const responseHeaders: Record<string, string> = {};
            for (const [key, value] of Object.entries(incoming.headers)) {
              if (value === undefined) continue;
              responseHeaders[key] = Array.isArray(value) ? value.join(', ') : String(value);
            }
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
              resolve({ headers: responseHeaders, body: parsed, status: incoming.statusCode ?? 0 });
            } catch (err) {
              reject(new Error(`Failed to parse response: ${err instanceof Error ? err.message : 'invalid JSON'}`));
            }
          });
        });
      } catch (err) {
        fail(new Error(`Network request failed: ${err instanceof Error ? err.message : String(err)}`), true);
        return;
      }
      req.on('error', (err) => fail(new Error(`Network request failed: ${err.message}`), true));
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
