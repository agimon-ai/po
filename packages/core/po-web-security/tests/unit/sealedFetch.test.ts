import { afterEach, describe, expect, it, vi } from 'vitest';

import { bindClientMetadata } from '../../src/services/clientIdentity';
import { createHostHandshake } from '../../src/services/nodeSealedChannel';
import { createSealedTransport, browserTransport, poRequestInit } from '../../src/services/sealedTransport';
import {
  SEALED_BODY_HEADER,
  SEALED_HTTP_REPLAY_WINDOW,
  describeSealedFailure,
  isSealedEnvelope,
  type SealedFailure,
} from '../../src/types/sealedChannel';
import { NodeTestWebSecurityCryptoLive } from './support/nodeCryptoBinding';

const original = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = original;
});

async function connected() {
  const host = createHostHandshake(NodeTestWebSecurityCryptoLive);
  const transport = createSealedTransport();
  const clientKey = await transport.connect(host.publicKey);
  if (clientKey === undefined) throw new Error('no handshake');
  const server = host.accept(clientKey);
  if (server === undefined) throw new Error('host refused');
  return { transport, server };
}

describe('sealed fetch', () => {
  it('decorates only admitted API destinations and reads the provider for every direct request', async () => {
    let value = 'first';
    const unbind = bindClientMetadata(() => value);
    try {
      const send = vi.fn(async () => new Response('{}'));
      globalThis.fetch = send as typeof fetch;
      await createSealedTransport().fetch('/api/health', { credentials: 'same-origin' });
      value = 'renamed';
      await browserTransport.fetch('/api/health');
      const calls = send.mock.calls as unknown as [string, RequestInit][];
      expect(new Headers(calls[0]?.[1].headers).get('x-po-client-metadata')).toBe('first');
      expect(calls[0]?.[1]).toMatchObject({ redirect: 'error', credentials: 'same-origin' });
      expect(new Headers(calls[1]?.[1].headers).get('x-po-client-metadata')).toBe('renamed');
      vi.stubGlobal('location', { origin: 'https://po.test' });
      expect(poRequestInit('https://po.test/api/health')).toMatchObject({ redirect: 'error' });
      expect(poRequestInit('/hosts/cloud/api/workspaces')).toMatchObject({ redirect: 'error' });
      for (const target of [
        'https://third.test/api/data',
        '//third.test/api/data',
        '/assets/app.js',
        '/api/../assets/app.js',
        '/api/web-plugins/plugin.js',
        '/api/remote/request',
        '/hosts/cloud/assets/app.js',
        '/',
      ]) {
        expect(poRequestInit(target, { cache: 'no-store' })).toEqual({ cache: 'no-store' });
      }
    } finally {
      unbind();
      vi.unstubAllGlobals();
    }
  });
  it('is a plain fetch when there is no channel', async () => {
    const transport = createSealedTransport();
    const seen: RequestInit[] = [];
    globalThis.fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      seen.push(init ?? {});
      return new Response('{"ok":true}');
    }) as unknown as typeof fetch;

    await transport.fetch('/api/thing', { method: 'POST', body: '{"a":1}' });
    expect(seen[0]?.body).toBe('{"a":1}');
    expect(new Headers(seen[0]?.headers).get(SEALED_BODY_HEADER)).toBeNull();
  });

  it('seals the complete request, so the relay sees neither target nor body', async () => {
    const { transport, server } = await connected();
    transport.relayRequestsThrough('/api/remote/request');
    let sentBody = '';
    let sentTarget: unknown;
    const unbind = bindClientMetadata(() => 'inner-metadata');
    globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      sentTarget = input;
      expect(new Headers(init?.headers).has('x-po-client-metadata')).toBe(false);
      sentBody = typeof init?.body === 'string' ? init.body : '';
      const opened = server.open(JSON.parse(sentBody));
      if (!opened.ok) throw new Error(opened.failure);
      expect(JSON.parse(new TextDecoder().decode(opened.plaintext))).toMatchObject({
        method: 'POST',
        target: '/api/thing',
        headers: [['x-po-client-metadata', 'inner-metadata']],
      });
      const response = server.seal(
        new TextEncoder().encode(JSON.stringify({ v: 1, status: 200, headers: [], body: btoa('{}') })),
      );
      if (!response.ok) throw new Error(response.failure);
      return new Response(JSON.stringify(response.envelope));
    }) as unknown as typeof fetch;

    try {
      await transport.fetch('/api/thing', { method: 'POST', body: '{"secret":"prompt text"}' });
    } finally {
      unbind();
    }
    expect(sentTarget).toBe('/api/remote/request');
    expect(sentBody).not.toContain('prompt text');
    expect(sentBody).not.toContain('/api/thing');
    expect(isSealedEnvelope(JSON.parse(sentBody))).toBe(true);
  });

  it('opens a sealed response', async () => {
    const { transport, server } = await connected();
    transport.relayRequestsThrough('/api/remote/request');
    globalThis.fetch = vi.fn(async () => {
      const sealed = server.seal(
        new TextEncoder().encode(
          JSON.stringify({
            v: 1,
            status: 200,
            headers: [['content-type', 'application/json']],
            body: btoa('{"answer":42}'),
          }),
        ),
      );
      if (!sealed.ok) throw new Error(sealed.failure);
      return new Response(JSON.stringify(sealed.envelope));
    }) as unknown as typeof fetch;

    const response = await transport.fetch('/api/thing');
    await expect(response.json()).resolves.toEqual({ answer: 42 });
  });

  it('refuses an unsealed response once the HTTP channel is active', async () => {
    const { transport } = await connected();
    transport.relayRequestsThrough('/api/remote/request');
    globalThis.fetch = vi.fn(async () => new Response('{"plain":true}')) as unknown as typeof fetch;

    const response = await transport.fetch('/api/thing');
    expect(response.status).toBe(502);
    expect(((await response.json()) as { error: string }).error).toContain('shaped');
  });

  it('reports a response it cannot open rather than handing back ciphertext', async () => {
    const { transport } = await connected();
    transport.relayRequestsThrough('/api/remote/request');
    globalThis.fetch = vi.fn(async () => new Response('{"v":1,"n":"AAAA","c":"AAAA"}')) as unknown as typeof fetch;

    const response = await transport.fetch('/api/thing');
    expect(response.status).toBe(502);
    expect(((await response.json()) as { error: string }).error).toContain('shaped');
  });

  it('seals URL-encoded bodies instead of falling back to plaintext', async () => {
    const { transport, server } = await connected();
    transport.relayRequestsThrough('/api/remote/request');
    let sentBody = '';
    globalThis.fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      sentBody = typeof init?.body === 'string' ? init.body : '';
      const opened = server.open(JSON.parse(sentBody));
      if (!opened.ok) throw new Error(opened.failure);
      const request = JSON.parse(new TextDecoder().decode(opened.plaintext)) as { body: string };
      expect(atob(request.body)).toBe('a=1');
      const response = server.seal(
        new TextEncoder().encode(JSON.stringify({ v: 1, status: 200, headers: [], body: btoa('{}') })),
      );
      if (!response.ok) throw new Error(response.failure);
      return new Response(JSON.stringify(response.envelope));
    }) as unknown as typeof fetch;

    await transport.fetch('/api/thing', { method: 'POST', body: new URLSearchParams({ a: '1' }) });
    expect(sentBody).not.toContain('a=1');
  });

  it('runs concurrent sealed HTTP fetches without head-of-line blocking when configured with a replay window', async () => {
    const host = createHostHandshake(NodeTestWebSecurityCryptoLive);
    const transport = createSealedTransport({ replayWindow: SEALED_HTTP_REPLAY_WINDOW });
    transport.relayRequestsThrough('/api/remote/request');
    const clientKey = await transport.connect(host.publicKey);
    if (clientKey === undefined) throw new Error('no handshake');
    const server = host.accept(clientKey, { replayWindow: SEALED_HTTP_REPLAY_WINDOW });
    if (server === undefined) throw new Error('host refused');

    let releaseSlow: (() => void) | undefined;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const completionOrder: string[] = [];

    globalThis.fetch = vi.fn(async (_input, init) => {
      const opened = server.open(JSON.parse(String(init?.body)));
      if (!opened.ok) throw new Error(opened.failure);
      const inner = JSON.parse(new TextDecoder().decode(opened.plaintext)) as { target: string };
      if (inner.target === '/api/slow') {
        await slowGate;
      }
      const responsePayload = JSON.stringify({
        v: 1,
        status: 200,
        headers: [['content-type', 'text/plain']],
        body: Buffer.from(inner.target).toString('base64'),
      });
      const sealed = server.seal(new TextEncoder().encode(responsePayload));
      if (!sealed.ok) throw new Error(sealed.failure);
      return new Response(JSON.stringify(sealed.envelope), { status: 200 });
    }) as typeof fetch;

    const slowPromise = transport.fetch('/api/slow').then(async (res) => {
      const body = await res.text();
      completionOrder.push(body);
      return body;
    });
    const fastPromise = transport.fetch('/api/fast').then(async (res) => {
      const body = await res.text();
      completionOrder.push(body);
      return body;
    });

    // Fast request must finish while slow request is still blocked at the relay.
    await expect(fastPromise).resolves.toBe('/api/fast');
    expect(completionOrder).toEqual(['/api/fast']);

    releaseSlow?.();
    await expect(slowPromise).resolves.toBe('/api/slow');
    expect(completionOrder).toEqual(['/api/fast', '/api/slow']);
  });
});

describe('openBinary', () => {
  it('round-trips bytes from the host half', async () => {
    const { transport, server } = await connected();
    const sealed = server.seal(new Uint8Array([9, 8, 7]));
    if (!sealed.ok) throw new Error(sealed.failure);
    const opened = await transport.openBinary(new TextEncoder().encode(JSON.stringify(sealed.envelope)));
    expect(opened === undefined ? undefined : Array.from(opened)).toEqual([9, 8, 7]);
  });

  it('passes bytes through when there is no channel', async () => {
    const transport = createSealedTransport();
    const payload = new Uint8Array([1, 2, 3]);
    await expect(transport.openBinary(payload)).resolves.toBe(payload);
  });
});

describe('describeSealedFailure', () => {
  it('has plain words for every failure, because a blank page needs a cause', () => {
    const failures: SealedFailure[] = ['version', 'malformed', 'replay', 'auth', 'exhausted'];
    for (const failure of failures) {
      expect(describeSealedFailure(failure).length).toBeGreaterThan(10);
    }
    expect(describeSealedFailure('auth')).toContain('altered');
    expect(describeSealedFailure('replay')).toContain('twice');
  });
});

describe('isSealedEnvelope', () => {
  it.each([
    [{ v: 1, n: 'a', c: 'b' }, true],
    [{ v: 2, n: 'a', c: 'b' }, false],
    [{ v: 1, n: 'a' }, false],
    [{ v: 1, n: 1, c: 'b' }, false],
    [null, false],
    ['nope', false],
  ])('reads %j as %s', (value, expected) => {
    expect(isSealedEnvelope(value)).toBe(expected);
  });
});
