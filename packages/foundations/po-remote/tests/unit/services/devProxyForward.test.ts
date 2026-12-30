import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEV_PROXY_PREFIX } from '../../../src/constants/remoteContract';
import { type DevProxyRequest, forwardToDevServer } from '../../../src/services/devProxyForward';
import { forgetLoopbackAddresses } from '../../../src/services/loopbackAddress';

afterEach(() => {
  forgetLoopbackAddresses();
});

describe('forwardToDevServer', () => {
  it('throws when no transport capability is injected', async () => {
    await expect(
      forwardToDevServer({
        name: 'app',
        port: 5173,
        upstreamPath: '/dev-proxy/app/index.html',
        method: 'GET',
        headers: new Headers(),
        body: null,
        forwardedProto: 'https',
        forwardedHost: 'example.test',
      }),
    ).rejects.toThrow('devProxyTransport');
  });

  it('forwards headers, cookies, streaming body, signal, and IPv6 host to the injected transport', async () => {
    const controller = new AbortController();
    let captured: DevProxyRequest | undefined;
    const requestBody = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode('hello'));
        ctrl.close();
      },
    });
    const responseBody = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode('world'));
        ctrl.close();
      },
    });
    const headers = new Headers({
      host: 'public.example.test',
      connection: 'keep-alive',
      cookie: '__Host-po_device=secret; theme=dark',
      'x-custom': '1',
    });
    const response = await forwardToDevServer({
      name: 'app',
      port: 5173,
      upstreamPath: `${DEV_PROXY_PREFIX}app/api?a=1`,
      method: 'POST',
      headers,
      body: requestBody,
      forwardedProto: 'https',
      forwardedHost: 'public.example.test',
      signal: controller.signal,
      loopbackProbe: async (host) => host === '::1',
      transport: async (request) => {
        captured = request;
        return {
          status: 200,
          headers: {
            location: '/login',
            'set-cookie': ['sid=abc; Path=/', 'pref=1; Path=/ui'],
            connection: 'close',
            'x-upstream': 'ok',
          },
          body: responseBody,
        };
      },
    });

    expect(captured?.host).toBe('::1');
    expect(captured?.port).toBe(5173);
    expect(captured?.path).toBe(`${DEV_PROXY_PREFIX}app/api?a=1`);
    expect(captured?.method).toBe('POST');
    expect(captured?.body).toBe(requestBody);
    expect(captured?.signal).toBe(controller.signal);
    expect(captured?.headers.host).toBe('[::1]:5173');
    expect(captured?.headers.cookie).toBe('theme=dark');
    expect(captured?.headers.connection).toBeUndefined();
    expect(captured?.headers['x-forwarded-proto']).toBe('https');
    expect(captured?.headers['x-forwarded-host']).toBe('public.example.test');
    expect(captured?.headers['x-forwarded-prefix']).toBe(`${DEV_PROXY_PREFIX}app`);
    expect(captured?.headers['x-custom']).toBe('1');

    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBe(`${DEV_PROXY_PREFIX}app/login`);
    expect(response.headers.get('connection')).toBeNull();
    expect(response.headers.get('x-upstream')).toBe('ok');
    expect(response.headers.getSetCookie()).toEqual([
      `sid=abc; Path=${DEV_PROXY_PREFIX}app/`,
      `pref=1; Path=${DEV_PROXY_PREFIX}app/ui`,
    ]);
    expect(await response.text()).toBe('world');
  });

  it('returns null body and cancels stray body on 204/304, and defaults missing status to 502', async () => {
    const cancel = vi.fn(async () => undefined);
    const strayBody = new ReadableStream<Uint8Array>({ cancel });
    const noContent = await forwardToDevServer({
      name: 'app',
      port: 3000,
      upstreamPath: `${DEV_PROXY_PREFIX}app/`,
      method: 'DELETE',
      headers: new Headers(),
      body: null,
      forwardedProto: 'http',
      forwardedHost: undefined,
      transport: async () => ({ status: 204, headers: {}, body: strayBody }),
    });
    expect(noContent.status).toBe(204);
    expect(noContent.body).toBeNull();
    expect(cancel).toHaveBeenCalledTimes(1);

    const badGateway = await forwardToDevServer({
      name: 'app',
      port: 3000,
      upstreamPath: `${DEV_PROXY_PREFIX}app/`,
      method: 'GET',
      headers: new Headers(),
      body: null,
      forwardedProto: 'http',
      forwardedHost: undefined,
      transport: async () => ({ headers: {}, body: null }),
    });
    expect(badGateway.status).toBe(502);
  });
});
