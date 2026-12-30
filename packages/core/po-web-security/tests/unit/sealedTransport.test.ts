import { describe, expect, it, vi } from 'vitest';

import { createHostHandshake } from '../../src/services/nodeSealedChannel';
import {
  bindBrowserTransport,
  browserTransport,
  browserTransportForHost,
  createSealedTransport,
} from '../../src/services/sealedTransport';
import { createSerialQueue } from '../../src/services/serialQueue';
import { NodeTestWebSecurityCryptoLive } from './support/nodeCryptoBinding';

/** Brings up both halves of a channel over one handshake. */
async function pair() {
  const host = createHostHandshake(NodeTestWebSecurityCryptoLive);
  const transport = createSealedTransport();
  const clientKey = await transport.connect(host.publicKey);
  if (clientKey === undefined) throw new Error('the browser refused the handshake');
  const server = host.accept(clientKey);
  if (server === undefined) throw new Error('the host refused the browser key');
  return { transport, server };
}

describe('createSerialQueue', () => {
  it('finishes tasks in the order they were handed over, whatever their duration', async () => {
    // The whole reason this exists: sealing advances a counter and opening
    // demands it strictly increase, so overlapping work is a correctness bug
    // rather than a race worth tolerating.
    const finished: number[] = [];
    const queue = createSerialQueue();
    const delays = [30, 1, 20, 2, 10];
    await Promise.all(
      delays.map((delay, index) =>
        queue.run(async () => {
          await new Promise((resolve) => setTimeout(resolve, delay));
          finished.push(index);
        }),
      ),
    );
    expect(finished).toEqual([0, 1, 2, 3, 4]);
  });

  it('keeps running after a task rejects', async () => {
    const queue = createSerialQueue();
    await expect(
      queue.run(async () => {
        throw new Error('nope');
      }),
    ).rejects.toThrow('nope');
    await expect(queue.run(async () => 'still here')).resolves.toBe('still here');
  });

  it('gives each task its own result', async () => {
    const queue = createSerialQueue();
    await expect(Promise.all([1, 2, 3].map((value) => queue.run(async () => value * 2)))).resolves.toEqual([2, 4, 6]);
  });
});

describe('createSealedTransport', () => {
  it('passes everything through before a handshake', async () => {
    // Loopback never seals, so every call site runs unchanged there.
    const transport = createSealedTransport();
    expect(transport.active()).toBe(false);
    await expect(transport.sealText('plain')).resolves.toBe('plain');
    await expect(transport.openText('plain')).resolves.toBe('plain');
  });

  it('round-trips text to the host half and leaves no plaintext on the wire', async () => {
    const { transport, server } = await pair();
    expect(transport.active()).toBe(true);
    const sealed = await transport.sealText('{"type":"prompt"}');
    expect(sealed).not.toContain('prompt');
    const opened = server.open(JSON.parse(sealed));
    expect(opened.ok && new TextDecoder().decode(opened.plaintext)).toBe('{"type":"prompt"}');
  });

  it('keeps counters in order when a burst is sealed at once', async () => {
    // Fired without awaiting between them, which is how a burst of socket sends
    // actually arrives. Reordered counters here would be dropped as replays.
    const { transport, server } = await pair();
    const messages = Array.from({ length: 50 }, (_value, index) => `message ${String(index)}`);
    const sealed = await Promise.all(messages.map(async (message) => await transport.sealText(message)));
    const opened = sealed.map((envelope) => server.open(JSON.parse(envelope)));
    expect(opened.every((result) => result.ok)).toBe(true);
    expect(opened.map((result) => (result.ok ? new TextDecoder().decode(result.plaintext) : ''))).toEqual(messages);
  });

  it('keeps counters in order when a burst is opened at once', async () => {
    const { transport, server } = await pair();
    const messages = Array.from({ length: 50 }, (_value, index) => `reply ${String(index)}`);
    const envelopes = messages.map((message) => {
      const sealed = server.seal(new TextEncoder().encode(message));
      if (!sealed.ok) throw new Error(sealed.failure);
      return JSON.stringify(sealed.envelope);
    });
    await expect(Promise.all(envelopes.map(async (envelope) => await transport.openText(envelope)))).resolves.toEqual(
      messages,
    );
  });

  it('carries binary untouched, which the Pi socket needs', async () => {
    const { transport, server } = await pair();
    const payload = new Uint8Array([0, 128, 255, 1, 2]);
    const sealed = await transport.sealBinary(payload);
    const opened = server.open(JSON.parse(new TextDecoder().decode(sealed)));
    expect(opened.ok && Array.from(opened.plaintext)).toEqual(Array.from(payload));
  });

  it('names the cause when a message cannot be opened', async () => {
    // A silent failure here is a blank cockpit with nothing to go on.
    const { transport } = await pair();
    await expect(transport.openText('{"v":1,"n":"AAAA","c":"AAAA"}')).resolves.toBeUndefined();
    expect(transport.lastFailure()).toContain('shaped');
  });

  it('never returns plaintext after an active channel fails to seal', async () => {
    vi.resetModules();
    vi.doMock('../../src/services/browserSealedChannel', () => ({
      connectSealedChannel: async () => ({
        clientPublicKey: 'client-key',
        channel: {
          seal: async () => ({ ok: false as const, failure: 'exhausted' as const }),
          open: async () => ({ ok: false as const, failure: 'auth' as const }),
        },
      }),
    }));
    try {
      const { createSealedTransport: createFailingTransport } = await import('../../src/services/sealedTransport');
      const transport = createFailingTransport();
      await expect(transport.connect('host-key')).resolves.toBe('client-key');
      await expect(transport.sealText('private prompt')).rejects.toThrow('message limit');
      await expect(transport.sealBinary(new Uint8Array([1, 2, 3]))).rejects.toThrow('message limit');
    } finally {
      vi.doUnmock('../../src/adapters/browserSealedChannel.ts');
      vi.resetModules();
    }
  });
  it('hides the complete HTTP request and response inside one relay exchange', async () => {
    const { transport, server } = await pair();
    transport.relayRequestsThrough('/api/remote/request');
    const relay = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(input).toBe('/api/remote/request');
      const wire = typeof init?.body === 'string' ? init.body : '';
      expect(wire).not.toContain('private prompt');
      expect(wire).not.toContain('/api/private');
      const opened = server.open(JSON.parse(wire));
      if (!opened.ok) throw new Error(opened.failure);
      expect(JSON.parse(new TextDecoder().decode(opened.plaintext))).toMatchObject({
        v: 1,
        method: 'POST',
        target: '/api/private?view=full',
      });
      const sealed = server.seal(
        new TextEncoder().encode(
          JSON.stringify({
            v: 1,
            status: 201,
            headers: [['content-type', 'application/json']],
            body: btoa('{"result":"private answer"}'),
          }),
        ),
      );
      if (!sealed.ok) throw new Error(sealed.failure);
      return new Response(JSON.stringify(sealed.envelope));
    });
    vi.stubGlobal('fetch', relay);
    try {
      const response = await transport.fetch('/api/private?view=full', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"prompt":"private prompt"}',
      });
      expect(response.status).toBe(201);
      await expect(response.json()).resolves.toEqual({ result: 'private answer' });
      expect(relay).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('bounds queue wait, never sends cancelled mutations, and frees a stalled exchange', async () => {
    const { transport } = await pair();
    transport.relayRequestsThrough('/gateway');
    let markSent!: () => void;
    const sent = new Promise<void>((resolve) => {
      markSent = resolve;
    });
    const relay = vi.fn(() => {
      markSent();
      return new Promise<Response>(() => {});
    });
    vi.stubGlobal('fetch', relay);
    vi.useFakeTimers();
    try {
      const first = transport.fetch('/mutation', { method: 'POST' });
      const firstRejected = expect(first).rejects.toMatchObject({ name: 'TimeoutError' });
      await sent;
      await vi.advanceTimersByTimeAsync(1_000);
      const cancelled = new AbortController();
      const queued = transport.fetch('/never-send', { method: 'DELETE', signal: cancelled.signal });
      const queuedRejected = expect(queued).rejects.toMatchObject({ name: 'AbortError' });
      cancelled.abort();
      await queuedRejected;
      await vi.advanceTimersByTimeAsync(29_000);
      await firstRejected;
      await vi.advanceTimersByTimeAsync(0);
      expect(relay).toHaveBeenCalledTimes(1);
      const next = transport.fetch('/next');
      const nextRejected = expect(next).rejects.toMatchObject({ name: 'TimeoutError' });
      await vi.waitFor(() => expect(relay).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(30_000);
      await nextRejected;
      expect(relay).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('refuses replay after an aborted decrypt finishes behind a newer response', async () => {
    const { transport, server } = await pair();
    transport.relayRequestsThrough('/gateway');
    const responses = ['first', 'second'].map((body) => {
      const sealed = server.seal(
        new TextEncoder().encode(JSON.stringify({ v: 1, status: 200, headers: [], body: btoa(body) })),
      );
      if (!sealed.ok) throw new Error(sealed.failure);
      return JSON.stringify(sealed.envelope);
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    const held = vi.spyOn(crypto.subtle, 'decrypt').mockImplementationOnce(async (...args) => {
      const plaintext = await decrypt(...args);
      markStarted();
      await released;
      return plaintext;
    });
    const relay = vi
      .fn()
      .mockResolvedValueOnce(new Response(responses[0]))
      .mockResolvedValueOnce(new Response(responses[1]))
      .mockResolvedValueOnce(new Response(responses[1]));
    vi.stubGlobal('fetch', relay);
    try {
      const controller = new AbortController();
      const first = transport.fetch('/first', { signal: controller.signal });
      const rejected = expect(first).rejects.toMatchObject({ name: 'AbortError' });
      await started;
      controller.abort();
      await rejected;

      const second = await transport.fetch('/second');
      expect(second.status).toBe(200);
      await expect(second.text()).resolves.toBe('second');

      release();
      // The channel's decrypt continuation runs before this later observer of
      // the same promise, so its high-water commit has finished before replay.
      await held.mock.results[0]?.value;
      const replay = await transport.fetch('/replay');
      expect(replay.status).toBe(502);
      expect(transport.lastFailure()).toBe('A sealed message arrived out of order or twice.');
      expect(relay).toHaveBeenCalledTimes(3);
    } finally {
      release();
      held.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('stops a lost channel at the gateway without replaying or falling back to plaintext', async () => {
    const { transport } = await pair();
    transport.relayRequestsThrough('/gateway');
    const failed = vi.fn();
    transport.onAuthorizationFailure(failed);
    const relay = vi.fn(async () => new Response(null, { status: 401 }));
    vi.stubGlobal('fetch', relay);
    try {
      await expect(transport.fetch('/mutation', { method: 'POST' })).rejects.toThrow('Sign in');
      await expect(transport.fetch('/mutation', { method: 'POST' })).rejects.toThrow('Sign in');
      expect(relay).toHaveBeenCalledOnce();
      expect(failed).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('falls back to pass-through once reset', async () => {
    const { transport } = await pair();
    transport.reset();
    expect(transport.active()).toBe(false);
    await expect(transport.sealText('plain')).resolves.toBe('plain');
  });

  it('refuses a host key that is not a key', async () => {
    const transport = createSealedTransport();
    await expect(transport.connect('not-a-key')).resolves.toBeUndefined();
    expect(transport.active()).toBe(false);
    expect(transport.lastFailure()).toContain('could not establish');
  });
});

describe('browser host request routing', () => {
  it('strips runtime keys, keeps global calls explicitly scoped, and fails closed after release', async () => {
    const a = { active: () => true, fetch: vi.fn(async () => new Response('11111111-1111-1111-1111-111111111111')) };
    const b = { active: () => true, fetch: vi.fn(async () => new Response('22222222-2222-2222-2222-222222222222')) };
    const releaseA = bindBrowserTransport(a, '11111111-1111-1111-1111-111111111111');
    const releaseOldB = bindBrowserTransport(a, '22222222-2222-2222-2222-222222222222');
    const releaseB = bindBrowserTransport(b, '22222222-2222-2222-2222-222222222222');
    try {
      releaseOldB();
      await browserTransport.fetch(
        '/api/workspaces/22222222-2222-2222-2222-222222222222%2Fworkspace/sessions/22222222-2222-2222-2222-222222222222%2Fsame/plugins/demo',
      );
      expect(a.fetch).not.toHaveBeenCalled();
      expect(b.fetch).toHaveBeenCalledWith('/api/workspaces/workspace/sessions/same/plugins/demo', undefined);
      await browserTransportForHost('11111111-1111-1111-1111-111111111111').fetch('/api/plugins/demo');
      expect(a.fetch).toHaveBeenCalledWith('/api/plugins/demo', undefined);
      await expect(
        browserTransportForHost('11111111-1111-1111-1111-111111111111').fetch(
          '/api/workspaces/22222222-2222-2222-2222-222222222222%2Fworkspace',
        ),
      ).rejects.toThrow('different hosts');
      await browserTransport.fetch(
        '/api/plugins/space/sessions/22222222-2222-2222-2222-222222222222%2Fsame/content?space=team&path=a.md',
      );
      expect(b.fetch).toHaveBeenLastCalledWith(
        '/api/plugins/space/sessions/same/content?space=team&path=a.md',
        undefined,
      );
      await browserTransport.fetch(
        '/api/workspaces/22222222-2222-2222-2222-222222222222%2Fw/sessions/22222222-2222-2222-2222-222222222222%2Fsame/attachments?path=%2Ftmp%2Fa.png',
      );
      expect(b.fetch).toHaveBeenLastCalledWith(
        '/api/workspaces/w/sessions/same/attachments?path=%2Ftmp%2Fa.png',
        undefined,
      );
      await browserTransport.fetch('/api/plugins/demo?session=22222222-2222-2222-2222-222222222222%2Fsame');
      expect(b.fetch).toHaveBeenLastCalledWith('/api/plugins/demo?session=same', undefined);
      releaseB();
      await expect(
        browserTransportForHost('22222222-2222-2222-2222-222222222222').fetch('/api/plugins/demo'),
      ).rejects.toThrow('not connected');
      const missingHost = '12345678-1234-1234-1234-123456789abc';
      await expect(browserTransport.fetch(`/api/workspaces/${missingHost}%2Fw`)).rejects.toThrow('not connected');
    } finally {
      releaseA();
      releaseB();
    }
  });
});
