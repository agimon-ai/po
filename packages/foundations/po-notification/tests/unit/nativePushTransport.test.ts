import { Context, Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createPushTransport } from '../../src/services/nativePushSender/transport';
import type { NativePushNetwork, NativePushRunEffect } from '../../src/services/nativePushSender/type';

const input = {
  url: 'https://api.push.apple.com/3/device/token',
  headers: { authorization: 'redacted' },
  body: '{}',
  timeoutMs: 100,
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function setupHttp2(handler: (request: Request) => Promise<Response>) {
  const close = vi.fn(async () => {});
  const connectHttp2 = vi.fn(async (_origin: string, _signal: AbortSignal) => ({
    request: handler,
    close,
  }));
  const network: NativePushNetwork = { connectHttp2 };
  return { network, connectHttp2, close };
}

describe('push transport', () => {
  it('posts HTTP/2 headers and payload and closes the session after response', async () => {
    const requestSpy = vi.fn(async (request: Request) => {
      expect(request.url).toBe(input.url);
      expect(request.method).toBe('POST');
      expect(request.headers.get('authorization')).toBe('redacted');
      expect(await request.text()).toBe('{}');
      return new Response('{"reason":"Unregistered"}', { status: 410 });
    });
    const { network, connectHttp2, close } = setupHttp2(requestSpy);
    const transport = createPushTransport(network);
    const result = await transport.request({ ...input, http2: true });
    expect(connectHttp2).toHaveBeenCalledWith('https://api.push.apple.com', expect.any(AbortSignal));
    expect(requestSpy).toHaveBeenCalledOnce();
    expect(result).toEqual({ status: 410, body: '{"reason":"Unregistered"}' });
    expect(close).toHaveBeenCalledOnce();
    transport.close();
  });

  it('posts HTTPS JSON via fetch and reads status/body', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(url).toBe(input.url);
      expect(init?.method).toBe('POST');
      expect(init?.headers).toEqual(input.headers);
      expect(init?.body).toBe('{}');
      return new Response('ok', { status: 200 });
    });
    const transport = createPushTransport({ fetch: fetchMock });
    await expect(transport.request(input)).resolves.toEqual({ status: 200, body: 'ok' });
    expect(fetchMock).toHaveBeenCalledOnce();
    transport.close();
  });

  it('enforces the total deadline even without a provider response', async () => {
    vi.useFakeTimers();
    const { network, close } = setupHttp2(() => new Promise<Response>(() => {}));
    const transport = createPushTransport(network);
    const result = expect(transport.request({ ...input, http2: true })).rejects.toThrow('timed out');
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(100);
    await result;
    expect(close).toHaveBeenCalledOnce();
    transport.close();
  });

  it('bounds response bytes and cancels active requests on close', async () => {
    let oversizedCall = true;
    const { network, close } = setupHttp2(async () => {
      if (oversizedCall) {
        oversizedCall = false;
        return new Response(new Uint8Array(65_537), { status: 200 });
      }
      return new Promise<Response>(() => {});
    });
    const transport = createPushTransport(network);
    await expect(transport.request({ ...input, http2: true })).rejects.toThrow('too large');
    const cancelled = expect(transport.request({ ...input, http2: true })).rejects.toThrow('cancelled');
    await Promise.resolve();
    transport.close();
    await cancelled;
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('rejects connection errors without retaining a session', async () => {
    const network: NativePushNetwork = {
      connectHttp2: async () => {
        throw new Error('network');
      },
    };
    const transport = createPushTransport(network);
    await expect(transport.request({ ...input, http2: true })).rejects.toThrow('network');
    transport.close();
  });

  it('fails clearly when HTTP/2 transport is unavailable', async () => {
    const transport = createPushTransport();
    await expect(transport.request({ ...input, http2: true })).rejects.toThrow('unavailable');
    transport.close();
  });

  it('fails clearly when HTTP fetch transport is unavailable', async () => {
    const transport = createPushTransport();
    await expect(transport.request(input)).rejects.toThrow('unavailable');
    transport.close();
  });

  it('swallows HTTP/2 session close rejections on cancel and timeout without unhandled rejections', async () => {
    vi.useFakeTimers();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const close = vi.fn(async () => {
        throw new Error('close failed');
      });
      const network: NativePushNetwork = {
        connectHttp2: async () => ({
          request: () => new Promise<Response>(() => {}),
          close,
        }),
      };
      const transport = createPushTransport(network);
      const cancelled = expect(transport.request({ ...input, http2: true })).rejects.toThrow('cancelled');
      await Promise.resolve();
      transport.close();
      await cancelled;
      const timedOut = expect(transport.request({ ...input, http2: true })).rejects.toThrow('timed out');
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(100);
      await timedOut;
      await Promise.resolve();
      expect(close).toHaveBeenCalledTimes(2);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('delegates request execution to the injected Effect runner', async () => {
    const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }));
    const runnerSpy = vi.fn();
    const runEffect: NativePushRunEffect = (work) => {
      runnerSpy();
      return Effect.runPromiseWith(Context.empty())(work);
    };
    const transport = createPushTransport({ fetch: fetchMock }, runEffect);
    await expect(transport.request(input)).resolves.toEqual({ status: 200, body: 'ok' });
    expect(runnerSpy).toHaveBeenCalledOnce();
    transport.close();
  });
});
