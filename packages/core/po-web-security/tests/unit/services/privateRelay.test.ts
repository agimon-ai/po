import { generateKeyPairSync, sign } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { connectPrivateRelay } from '../../../src/services/privateRelay/client';
import { servePrivateRelayPeer } from '../../../src/services/privateRelay/host';
import { attestationBytes } from '../../../src/types/bundleManifest';
import { NodeTestWebSecurityCryptoLive } from '../support/nodeCryptoBinding';

const origin = 'https://cloud.example.test';
const route = '/api/private-relay/team/host';
const capability = Buffer.alloc(32, 17).toString('base64url');
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const signer = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');

function fixture(
  fetch: (request: Request) => Promise<Response>,
  options: { wrongRoute?: boolean; redirected?: boolean; tamper?: boolean } = {},
) {
  let peer: ReturnType<typeof servePrivateRelayPeer> | undefined;
  const sent: (string | ArrayBuffer)[] = [];
  class Socket {
    url: string;
    readyState = 1;
    bufferedAmount = 0;
    onopen?: () => void;
    onmessage?: (message: { data: string | ArrayBuffer }) => void;
    onclose?: () => void;
    binaryType = 'blob';
    constructor(url: string) {
      this.url = options.redirected ? url.replace('cloud.example.test', 'other.example.test') : url;
      queueMicrotask(() => this.onopen?.());
    }
    send(data: string | ArrayBuffer) {
      sent.push(data);
      if (typeof data === 'string') {
        expect(JSON.parse(data)).toEqual({ type: 'join', capability });
        peer = servePrivateRelayPeer({
          crypto: NodeTestWebSecurityCryptoLive,
          origin,
          route: options.wrongRoute ? route + '-other' : route,
          fetch,
          attest(tag, fields) {
            return sign('sha256', attestationBytes(tag, fields), {
              key: privateKey,
              dsaEncoding: 'ieee-p1363',
            }).toString('base64url');
          },
          send: (bytes) => queueMicrotask(() => this.onmessage?.({ data: Uint8Array.from(bytes).buffer })),
          close: () => this.close(),
        });
        queueMicrotask(() => this.onmessage?.({ data: '{"type":"ready"}' }));
      } else {
        const bytes = new Uint8Array(data);
        if (options.tamper && sent.length === 3) bytes[0] = 0;
        queueMicrotask(() => peer?.receive(bytes));
      }
    }
    close() {
      this.readyState = 3;
      peer?.dispose();
      queueMicrotask(() => this.onclose?.());
    }
  }
  return {
    sent,
    connect: () =>
      connectPrivateRelay({ origin, route, capability, signer, Socket: Socket as unknown as typeof WebSocket }),
  };
}

describe('private relay exchange', () => {
  it('streams a binary upload and ranged response without disclosing request paths or credentials', async () => {
    const data = Uint8Array.from({ length: 200_000 }, (_, index) => index % 251);
    const handler = vi.fn(async (request: Request) => {
      expect(request.headers.get('range')).toBe('bytes=1000-99000');
      expect(request.headers.get('cookie')).toBe('example=private');
      expect(new Uint8Array(await request.arrayBuffer())).toEqual(data);
      return new Response(data.slice(1000, 99001), {
        status: 206,
        headers: { 'content-range': 'bytes 1000-99000/200000' },
      });
    });
    const relay = fixture(handler);
    const client = await relay.connect();
    try {
      const response = await client.fetch('/api/artifacts/private-file', {
        method: 'POST',
        body: data,
        headers: { cookie: 'example=private', range: 'bytes=1000-99000' },
      });
      expect(response.status).toBe(206);
      expect(response.headers.get('content-range')).toBe('bytes 1000-99000/200000');
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(data.slice(1000, 99001));
      expect(handler).toHaveBeenCalledOnce();
      expect(relay.sent.length).toBeGreaterThan(5);
      expect(
        relay.sent.map((record) => (typeof record === 'string' ? record : Buffer.from(record).toString())).join(' '),
      ).not.toMatch(/private-file|example=private/u);
    } finally {
      client.close();
    }
  });

  it('keeps unread response bytes at the host and sends cancellation to the handler', async () => {
    let onAbort!: () => void;
    const aborted = new Promise<void>((resolve) => {
      onAbort = resolve;
    });
    const handler = vi.fn(async (request: Request) => {
      request.signal.addEventListener('abort', onAbort, { once: true });
      return new Response(new ReadableStream({ pull }, { highWaterMark: 0 }));
    });
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) =>
      controller.enqueue(Uint8Array.of(7)),
    );
    const relay = fixture(handler);
    const client = await relay.connect();
    try {
      const response = await client.fetch('/video');
      expect(pull).not.toHaveBeenCalled();
      const reader = response.body!.getReader();
      expect((await reader.read()).value).toEqual(Uint8Array.of(7));
      expect(pull).toHaveBeenCalledOnce();
      await reader.cancel();
      await aborted;
    } finally {
      client.close();
    }
  });

  it('cancels a pending download without terminating a sibling exchange on the same carrier', async () => {
    const cancel = vi.fn();
    const aborted = vi.fn();
    const relay = fixture(async (request) => {
      if (new URL(request.url).pathname === '/download') {
        request.signal.addEventListener('abort', aborted, { once: true });
        return new Response(new ReadableStream({ cancel }));
      }
      return new Response('still connected');
    });
    const client = await relay.connect();
    try {
      const abort = new AbortController();
      const download = await client.fetch('/download', { signal: abort.signal });
      const sibling = await client.fetch('/sibling');
      const pending = download.body!.getReader().read();
      abort.abort();
      await expect(pending).rejects.toThrow('aborted');
      await expect(sibling.text()).resolves.toBe('still connected');
      expect(cancel).toHaveBeenCalledOnce();
      expect(aborted).toHaveBeenCalledOnce();
    } finally {
      client.close();
    }
  });

  it('never sends the capability to a redirected socket or accepts another route’s signature', async () => {
    const handler = vi.fn(async () => new Response(null));
    const redirected = fixture(handler, { redirected: true });
    await expect(redirected.connect()).rejects.toThrow('redirected');
    expect(redirected.sent).toHaveLength(0);
    await expect(fixture(handler, { wrongRoute: true }).connect()).rejects.toThrow('identity');
    expect(handler).not.toHaveBeenCalled();
  });

  it('fails closed on altered ciphertext and refuses URLs outside the admitted origin', async () => {
    const handler = vi.fn(async () => new Response(null));
    const client = await fixture(handler, { tamper: true }).connect();
    try {
      await expect(client.fetch('https://other.example.test/path')).rejects.toThrow('not for this host');
      await expect(client.fetch('/api/write', { method: 'POST' })).rejects.toThrow('disconnected');
      await expect(client.fetch('/api/write', { method: 'POST' })).rejects.toThrow('unavailable');
      expect(handler).not.toHaveBeenCalled();
    } finally {
      client.close();
    }
  });
});
