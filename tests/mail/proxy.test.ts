// 代理相关测试：代理配置选项、超时 / 取消、握手阶段连接残留与 SOCKS 回调行为。
import { EventEmitter } from 'node:events';
import type { RequestOptions } from 'node:https';
import { createServer, type Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { describe, expect, it } from 'vitest';
import { resolveAccountProxy } from '../../src/core/config.js';
import { createProxyNetworkClient, SocksHttpsAgent } from '../../src/mail/proxy.js';
import { buildImapConnectOptions } from '../../src/mail/providers/imap.js';

async function waitUntil(predicate: () => boolean, timeoutMs = 1000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

describe('本地代理连接', () => {
  it('代理选项：配置代理时带 proxy，未配置时不带；账号级 proxy 覆盖顶层；支持协议并拒绝非法协议', () => {
    const account = {
      id: 'gmail',
      provider: 'imap' as const,
      imap: { host: 'imap.gmail.com', port: 993, secure: true },
    };
    expect(buildImapConnectOptions(account)).toEqual({ host: 'imap.gmail.com', port: 993, secure: true });
    expect('proxy' in buildImapConnectOptions(account)).toBe(false);
    expect(buildImapConnectOptions(account, 'http://127.0.0.1:7890')).toEqual({
      host: 'imap.gmail.com',
      port: 993,
      secure: true,
      proxy: 'http://127.0.0.1:7890',
    });
    expect(resolveAccountProxy(account, 'http://127.0.0.1:7890')).toBe('http://127.0.0.1:7890');
    expect(resolveAccountProxy({ ...account, proxy: 'socks5://127.0.0.1:1080' }, 'http://127.0.0.1:7890')).toBe(
      'socks5://127.0.0.1:1080',
    );
    expect(resolveAccountProxy(account)).toBeUndefined();
    // 代理客户端可构造（http / socks），不支持的协议被拒绝
    expect(typeof createProxyNetworkClient('http://127.0.0.1:7890').sendGetRequestAsync).toBe('function');
    expect(typeof createProxyNetworkClient('socks5://127.0.0.1:1080').sendPostRequestAsync).toBe('function');
    expect(() => createProxyNetworkClient('ftp://127.0.0.1:21')).toThrow();
  });

  it('假代理只接受连接不回应时：GET / POST 超时、取消均被拒绝，且服务端连接全部关闭不留残余', async () => {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.resume(); // 消费 CONNECT 数据，否则服务端 socket 暂停时收不到 FIN/close
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => sockets.delete(socket));
      // 故意不回应 CONNECT 握手，模拟悬挂的代理
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    try {
      const client = createProxyNetworkClient(`http://127.0.0.1:${port}`, 120);

      const getStarted = Date.now();
      await expect(client.sendGetRequestAsync('https://example.invalid/token')).rejects.toThrow('网络请求超时');
      expect(Date.now() - getStarted).toBeLessThan(2000);
      expect(await waitUntil(() => sockets.size === 0)).toBe(true);

      const postStarted = Date.now();
      await expect(
        client.sendPostRequestAsync('https://example.invalid/token', { body: 'grant_type=test' }),
      ).rejects.toThrow('网络请求超时');
      expect(Date.now() - postStarted).toBeLessThan(2000);
      expect(await waitUntil(() => sockets.size === 0)).toBe(true);

      // 外部取消信号：立即销毁请求与底层连接并按取消返回
      const controller = new AbortController();
      const cancelStarted = Date.now();
      const pending = client.sendGetRequestAsync('https://example.invalid/token', {
        signal: controller.signal,
      } as never);
      setTimeout(() => controller.abort(), 20);
      await expect(pending).rejects.toThrow('请求已取消');
      expect(Date.now() - cancelStarted).toBeLessThan(2000);
      expect(await waitUntil(() => sockets.size === 0)).toBe(true);
    } finally {
      // 仅在断言之后清理，避免掩盖客户端未关闭连接的问题
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('SocksHttpsAgent：secureConnect 成功后再次 error 不会二次回调，且移除 error 监听', async () => {
    class FakeSocket extends EventEmitter {
      destroyed = false;
      destroy(): this {
        this.destroyed = true;
        return this;
      }
    }
    const raw = new FakeSocket();
    const tlsSocket = new FakeSocket();
    class TestSocksAgent extends SocksHttpsAgent {
      protected override async openSocksSocket(): Promise<Socket> {
        return raw as unknown as Socket;
      }
      protected override createTlsSocket(): TLSSocket {
        return tlsSocket as unknown as TLSSocket;
      }
    }
    const agent = new TestSocksAgent(new URL('socks5://127.0.0.1:1080'));
    const errors: Array<Error | null> = [];
    agent.createConnection({ hostname: 'example.com', port: 443 } as RequestOptions, (err) => {
      errors.push(err);
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    tlsSocket.emit('secureConnect');
    expect(errors).toEqual([null]);
    expect(tlsSocket.listenerCount('error')).toBe(0);

    // 模拟 Agent 在成功后挂上的 error 监听，再触发迟到的 error
    tlsSocket.on('error', () => undefined);
    tlsSocket.emit('error', new Error('late error'));
    expect(errors).toHaveLength(1);
    expect(tlsSocket.listenerCount('error')).toBe(1);
    expect(tlsSocket.destroyed).toBe(false);
  });
});
