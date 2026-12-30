import { registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/native';
import { NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import {
  bindClientMetadata,
  createSealedTransport,
  SEALED_HTTP_REPLAY_WINDOW,
} from '@agimon-ai/po-web-security/browser';
import { createHostHandshake } from '@agimon-ai/po-web-security/node';
import { describe, expect, it, vi } from 'vitest';

import { createRemoteHttp, createSealedHttp, remoteOrigin } from '../src/adapters/remoteHttp';
import { createNativeProtocolLink, type NativeSocket } from '../src/adapters/remoteSocket';
import { reconnect, register } from '../src/services/deviceTrust';
import { getNativeMinimumLogLevel, setNativeMinimumLogLevel } from '../src/services/logExport';
import { pairDevice, parsePairingUrl } from '../src/services/pairing';

const accountFlow = vi.hoisted(() => ({
  record: vi.fn(),
  claim: vi.fn(async (_grant: unknown) => undefined),
  order: [] as string[],
}));
vi.mock('@agimon-ai/po-identity/account', () => ({
  claimPairedHub: async (_deps: unknown, _record: unknown, _host: unknown, grant: unknown) => {
    accountFlow.order.push('enroll-and-claim');
    await accountFlow.claim(grant);
  },
}));
vi.mock('../modules/po-device-key', () => ({}));
vi.mock('../src/services/clientIdentity', () => ({
  currentClientMetadata: () => ({
    version: 1,
    deviceId: 'device-1',
    instanceId: 'app-1',
    clientKind: 'ios',
    deviceName: 'Phone',
    nameUpdatedAt: 1,
  }),
  initializeClientIdentity: async () => ({ updateName: vi.fn() }),
}));
// Transport tests keep real sealing and HTTP, not the device keychain or biometrics.
vi.mock('../src/services/accountClient', () => ({
  selectedIdentityIssuer: async () => 'https://identity.example',
  loadLocalAccount: accountFlow.record,
  createAccountClient: async () => ({ request: vi.fn() }),
  accountLinkNotice: { setState: vi.fn() },
}));
vi.mock('react-native-quick-crypto', async () => ({ createHash: (await import('node:crypto')).createHash }));
const dispose = vi.hoisted(() => vi.fn());
vi.mock('../src/services/deviceTrust', () => ({
  prepareRegistrationKeys: async () => ({ publicKey: 'identity', dispose }),
  reconnect: vi.fn(),
  retainSession: vi.fn(),
  assertBiometricsAvailable: vi.fn(),
  register: vi.fn(async () => {
    accountFlow.order.push('register');
    return { trustedDeviceId: 'device-1', hostId: 'phone-hub' };
  }),
  loadHosts: async () => [{ id: 'phone-hub', trustedDeviceId: 'device-1' }],
  associateHostAccount: vi.fn(),
}));

const origin = 'https://po.example.com';
const token = '__Host-po_device=test-token';
const signer = 'A'.repeat(88);
const encoder = new TextEncoder();
const decoder = new TextDecoder();
function json(body: unknown, status = 200, cookie = false) {
  return new Response(JSON.stringify(body), {
    status,
    // As Po's server answers: JSON with its content type, even on a refusal.
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { 'Set-Cookie': `${token}; Secure; HttpOnly; Path=/` } : {}),
    },
  });
}
function invitation(key: string) {
  return `${origin}/pair#${new URLSearchParams({ c: 'claim-code', k: key, s: signer, r: '1' })}`;
}
async function connected(replayWindow?: number) {
  const host = createHostHandshake(NodeWebSecurityCryptoLive);
  const options = replayWindow === undefined ? undefined : { replayWindow };
  const channel = createSealedTransport(options);
  const key = await channel.connect(host.publicKey);
  if (!key) throw new Error('Client handshake failed.');
  const server = host.accept(key, options);
  if (!server) throw new Error('Server handshake failed.');
  return { channel, server };
}

class Socket implements NativeSocket {
  static last: Socket;
  binaryType = '';
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  frames: Uint8Array[] = [];
  closed = false;
  constructor(
    readonly url: string,
    _protocols: string[] | null,
    readonly options: { headers: Record<string, string> },
  ) {
    Socket.last = this;
    queueMicrotask(() => this.onopen?.());
  }
  send(data: ArrayBuffer) {
    this.frames.push(new Uint8Array(data));
  }
  close() {
    if (!this.closed) {
      this.closed = true;
      this.onclose?.();
    }
  }
}

describe('native remote boundaries', () => {
  it('sends fresh metadata on bootstrap and inner HTTP, never on the gateway carrier', async () => {
    let metadata = 'initial';
    const unbind = bindClientMetadata(() => metadata);
    const seen: RequestInit[] = [];
    const transport = createRemoteHttp(origin, (async (_url, init) => {
      seen.push(init!);
      return json({}, 200, true);
    }) as typeof fetch);
    try {
      await transport.direct('/api/remote/channel', {});
      expect(new Headers(seen[0]?.headers).get('x-po-client-metadata')).toBe('initial');
      metadata = 'renamed';
      const channel = createSealedTransport();
      const seal = vi.spyOn(channel, 'sealText').mockImplementation(async (text) => {
        expect(JSON.parse(text).headers).toContainEqual(['x-po-client-metadata', 'renamed']);
        return '{}';
      });
      vi.spyOn(channel, 'active').mockReturnValue(true);
      vi.spyOn(channel, 'openText').mockResolvedValue(JSON.stringify({ v: 1, status: 200, headers: [], body: '' }));
      await createSealedHttp(transport, channel)({ method: 'GET', target: '/api/health' });
      expect(seal).toHaveBeenCalledOnce();
      expect(new Headers(seen[1]?.headers).has('x-po-client-metadata')).toBe(false);
      expect(seen.every((init) => init.redirect === 'error')).toBe(true);
    } finally {
      unbind();
    }
  });
  it('waits for a slow capability probe before opening the socket and sends the encrypted preface first', async () => {
    const { channel, server } = await connected();
    const http = createRemoteHttp(origin, async () => json({}, 200, true));
    await http.direct('/api/remote/pair', {});
    let release!: (response: Response) => void;
    const probe = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const previousSocket = Socket.last;
    vi.useFakeTimers();
    const opening = createNativeProtocolLink(http, channel, Socket, undefined, probe)();
    try {
      await vi.advanceTimersByTimeAsync(11_000);
      expect(Socket.last).toBe(previousSocket);
      release(json({ devices: [] }));
      const link = await opening;
      expect(Socket.last.url).toBe('wss://po.example.com/api/ws');
      link.send(encoder.encode(JSON.stringify({ t: 'ping', n: 3 })));
      await vi.waitFor(() => expect(Socket.last.frames).toHaveLength(2));
      link.close();
    } finally {
      vi.useRealTimers();
    }
    const frames = Socket.last.frames.map((frame) => {
      const opened = server.open(JSON.parse(decoder.decode(frame)));
      if (!opened.ok) throw new Error(opened.failure);
      return JSON.parse(decoder.decode(opened.plaintext));
    });
    expect(frames[0]).toMatchObject({ poClient: { deviceId: 'device-1', instanceId: 'app-1' } });
    expect(frames[1]).toEqual({ t: 'ping', n: 3 });
    expect(probe).toHaveBeenCalledWith({
      method: 'GET',
      target: '/api/client-devices',
      signal: expect.any(AbortSignal),
      priority: 'high',
      timeoutMs: 15_000,
    });
  });

  it('aborts a stalled buffered probe so the next attempt can use the same sealed HTTP queue', async () => {
    const { channel } = await connected();
    const sealed = await connected();
    const fetcher = vi.fn<(_url: string | URL | Request, init?: RequestInit) => Promise<Response>>();
    fetcher.mockResolvedValueOnce(json({}, 200, true));
    const http = createRemoteHttp(origin, fetcher);
    await http.direct('/api/remote/pair', {});
    let started!: () => void;
    const fetching = new Promise<void>((resolve) => {
      started = resolve;
    });
    fetcher.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          started();
          const signal = init?.signal;
          if (!signal) {
            reject(new Error('Missing abort signal'));
            return;
          }
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    const legacy = sealed.server.seal(encoder.encode(JSON.stringify({ v: 1, status: 404, headers: [], body: '' })));
    if (!legacy.ok) throw new Error('Could not seal legacy response.');
    fetcher.mockResolvedValueOnce(json(legacy.envelope));
    const open = createNativeProtocolLink(http, channel, Socket, undefined, createSealedHttp(http, sealed.channel));
    const previousSocket = Socket.last;
    vi.useFakeTimers();
    try {
      const opening = expect(open()).rejects.toThrow(/timed out/i);
      await fetching;
      await vi.advanceTimersByTimeAsync(15_000);
      await opening;
      expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
      expect(Socket.last).toBe(previousSocket);
    } finally {
      vi.useRealTimers();
    }
    const link = await open();
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(Socket.last).not.toBe(previousSocket);
    expect(Socket.last.frames).toEqual([]);
    link.close();
  });

  it('opens for a teammate whose team host keeps its device list, and still sends the preface', async () => {
    const { channel, server } = await connected();
    const http = createRemoteHttp(origin, async () => json({}, 200, true));
    await http.direct('/api/remote/pair', {});
    const probe = vi.fn(async () => json({}, 403));
    const open = createNativeProtocolLink(http, channel, Socket, undefined, probe);
    const link = await open();
    await vi.waitFor(() => expect(Socket.last.frames).toHaveLength(1));
    const opened = server.open(JSON.parse(decoder.decode(Socket.last.frames[0]!)));
    if (!opened.ok) throw new Error(opened.failure);
    expect(JSON.parse(decoder.decode(opened.plaintext))).toMatchObject({ poClient: { deviceId: 'device-1' } });
    link.close();
    (await open()).close();
    expect(probe).toHaveBeenCalledOnce();
  });

  it('cancels a pending preface deadline when its connection closes', async () => {
    const { channel } = await connected();
    const http = createRemoteHttp(origin, async () => json({}, 200, true));
    await http.direct('/api/remote/pair', {});
    const lifetime = new AbortController();
    vi.useFakeTimers();
    try {
      const open = createNativeProtocolLink(
        http,
        channel,
        Socket,
        undefined,
        () => new Promise(() => undefined),
        lifetime.signal,
      );
      const opening = open();
      lifetime.abort();
      await expect(opening).rejects.toThrow('replaced');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([401, 500])('rejects a non-legacy capability refusal %s', async (status) => {
    const { channel } = await connected();
    const http = createRemoteHttp(origin, async () => json({}, 200, true));
    await http.direct('/api/remote/pair', {});
    const previousSocket = Socket.last;
    await expect(
      createNativeProtocolLink(http, channel, Socket, undefined, async () => json({}, status))(),
    ).rejects.toThrow(/probe failed/);
    expect(Socket.last).toBe(previousSocket);
  });
  it('reads one private relay route and capability and keeps them apart from the LAN pin', () => {
    const key = createHostHandshake(NodeWebSecurityCryptoLive).publicKey;
    const route = '/api/private-relay/team/host-1';
    const capability = 'R'.repeat(43);
    expect(parsePairingUrl(`${invitation(key)}&relay=${encodeURIComponent(route)}&cap=${capability}`).relay).toEqual({
      route,
      capability,
    });
    expect(parsePairingUrl(invitation(key)).relay).toBeUndefined();
    const pair = `relay=${encodeURIComponent(route)}&cap=${capability}`;
    for (const invalid of [
      `${invitation(key)}&${pair}&p=${'A'.repeat(43)}`,
      `${invitation(key)}&relay=${encodeURIComponent(route)}`,
      `${invitation(key)}&cap=${capability}`,
      `${invitation(key)}&${pair}&${pair}`,
      `${invitation(key)}&relay=${encodeURIComponent('/api/private-relay/team')}&cap=${capability}`,
      `${invitation(key)}&relay=${encodeURIComponent('/api/private-relay/a/b/c')}&cap=${capability}`,
      `${invitation(key)}&relay=${encodeURIComponent('//evil.example/api/private-relay/a/b')}&cap=${capability}`,
      `${invitation(key)}&relay=${encodeURIComponent(route)}&cap=${'R'.repeat(42)}`,
    ]) {
      expect(() => parsePairingUrl(invalid), invalid).toThrow();
    }
  });

  it('validates QR pins and rejects ambiguous/unsafe URLs', () => {
    const key = createHostHandshake(NodeWebSecurityCryptoLive).publicKey;
    expect(parsePairingUrl(invitation(key)).trust).toEqual({ publicKey: signer, revision: 1 });
    expect(parsePairingUrl(`${invitation(key)}&p=${'A'.repeat(43)}`).tlsCertificateSha256).toBe('A'.repeat(43));
    expect(parsePairingUrl(invitation(key)).tlsCertificateSha256).toBeUndefined();
    // The app link QR unwraps to the same invitation, and the inner URL gets every check.
    const appLink = (url: string) => `po://pair?link=${encodeURIComponent(url)}`;
    expect(parsePairingUrl(appLink(invitation(key)))).toEqual(parsePairingUrl(invitation(key)));
    for (const invalid of [
      invitation(key).replace('https:', 'http:'),
      invitation(key) + '&cc=1&cc=1',
      invitation(key) + '&cc=0',
      `${invitation(key)}&r=2`,
      `${invitation(key)}&p=`,
      `${invitation(key)}&p=${'A'.repeat(42)}`,
      `${invitation(key)}&p=${'A'.repeat(44)}`,
      `${invitation(key)}&p=${'A'.repeat(42)}%2B`,
      `${invitation(key)}&p=${'A'.repeat(43)}&p=${'A'.repeat(43)}`,
      invitation(key).replace('/pair', '/other'),
      invitation(key).replace('r=1', 'r=0'),
      appLink(invitation(key).replace('https:', 'http:')),
      'po://pair?link=',
      'po://pair?link=%E0%A4%A',
      appLink(encodeURIComponent(invitation(key))),
      appLink(appLink(invitation(key))),
    ]) {
      expect(() => parsePairingUrl(invalid)).toThrow();
    }
    for (const invalid of [
      'http://po.example.com',
      'https://user:pass@po.example.com',
      `${origin}/api`,
      `${origin}#x`,
    ]) {
      expect(() => remoteOrigin(invalid)).toThrow();
    }
  });

  it('localizes pairing validation without translating protocol field names', () => {
    const duplicate = `${invitation(createHostHandshake(NodeWebSecurityCryptoLive).publicKey)}&r=2`;
    registerLocaleCatalog('zh-CN', { 'native.pairing.qrFieldCount': '配对二维码必须且只能包含一个 {key} 字段。' });
    try {
      expect(() => parsePairingUrl(duplicate)).toThrow('Pairing QR must contain exactly one r.');
      setLocale('zh-CN');
      expect(() => parsePairingUrl(duplicate)).toThrow('配对二维码必须且只能包含一个 r 字段。');
    } finally {
      resetLocaleForTests();
    }
  });

  it('pairs and registers independent purpose-scoped channels', async () => {
    const host = createHostHandshake(NodeWebSecurityCryptoLive);
    const scopes: string[] = [];
    const fetcher = vi.fn<(input: unknown, init?: RequestInit) => Promise<Response>>(async (input, init) => {
      expect(new Headers(init?.headers).get('Origin')).toBe(origin);
      expect(init?.redirect).toBe('error');
      expect(init?.credentials).toBe('omit');
      if (typeof input !== 'string') throw new Error('Expected an absolute URL string.');
      const path = input.slice(origin.length);
      if (path === '/api/remote/pair') return json({ requestId: 'request-1' }, 202);
      if (path.startsWith('/api/remote/pair/status')) {
        return json(
          { status: 'approved', hostPublicKey: host.publicKey, bundleTrust: { publicKey: signer } },
          200,
          true,
        );
      }
      expect(new Headers(init?.headers).get('Cookie')).toBe(token);
      if (typeof init?.body !== 'string') throw new Error('Expected JSON request text.');
      const body = JSON.parse(init.body) as { scope: string; clientPublicKey: string };
      expect(host.accept(body.clientPublicKey)).toBeDefined();
      scopes.push(body.scope);
      return json({ ok: true });
    });
    const paired = await pairDevice(`${invitation(host.publicKey)}&p=${'A'.repeat(43)}`, fetcher);
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ tlsCertificateSha256: 'A'.repeat(43) }));
    expect(scopes).toEqual(['session', 'protocol', 'http']);
    expect(Object.values(paired.channels).every((channel) => channel.active())).toBe(true);
  });

  it('enrolls the account on the QR channel before registering trusted reconnect credentials', async () => {
    const host = createHostHandshake(NodeWebSecurityCryptoLive);
    let httpServer: ReturnType<typeof host.accept>;
    accountFlow.order.length = 0;
    accountFlow.record.mockResolvedValue({ trust: 'approved' });
    const fetcher = vi.fn<(input: unknown, init?: RequestInit) => Promise<Response>>(async (input, init) => {
      const path = String(input).slice(origin.length);
      if (path === '/api/remote/pair') return json({ requestId: 'request-1' }, 202);
      if (path.startsWith('/api/remote/pair/status'))
        return json(
          {
            status: 'approved',
            hostPublicKey: host.publicKey,
            bundleTrust: { publicKey: signer },
            federationHost: { hostId: 'hub', hostPublicKey: signer },
          },
          200,
          true,
        );
      if (typeof init?.body !== 'string') throw new Error('Expected request bytes');
      const body = JSON.parse(init.body);
      if (path === '/api/remote/channel') {
        const server = host.accept(body.clientPublicKey);
        if (body.scope === 'http') httpServer = server;
        return json({ ok: true });
      }
      if (!httpServer) throw new Error('No sealed HTTP channel');
      const opened = httpServer.open(body);
      if (!opened.ok) throw new Error(opened.failure);
      const state = { state: { devices: [{ id: 'qr', self: true, createdAt: new Date(1_000_000).toISOString() }] } };
      const result = httpServer.seal(
        encoder.encode(JSON.stringify({ v: 1, status: 200, headers: [], body: btoa(JSON.stringify(state)) })),
      );
      if (!result.ok) throw new Error(result.failure);
      return json(result.envelope);
    });
    try {
      await pairDevice(invitation(host.publicKey), fetcher);
      expect(accountFlow.order).toEqual(['enroll-and-claim', 'register']);
    } finally {
      accountFlow.record.mockReset();
    }
  });

  it('binds the pre-claim key, opens only preliminary HTTP and confirms after signed reconnect', async () => {
    const host = createHostHandshake(NodeWebSecurityCryptoLive);
    const scopes: string[] = [];
    const progress = vi.fn();
    const sealed = vi.fn(async () => json({ confirmed: true }));
    vi.mocked(reconnect).mockResolvedValueOnce({
      http: createRemoteHttp(origin, fetch),
      channels: {},
      sealed,
    } as never);
    vi.mocked(register).mockResolvedValueOnce({
      hostId: 'phone-hub',
      trustedDeviceId: 'device-1',
      grant: { pairingId: 'qr', pairedAt: 1 },
    });
    const { createHash } = await import('node:crypto');
    const expected = createHash('sha256').update('po-pairing-commitment-v1\0identity').digest('base64url');
    const fetcher: typeof fetch = async (input, init) => {
      if (typeof input !== 'string') throw new Error('Expected URL');
      if (input.endsWith('/pair')) {
        expect(JSON.parse(typeof init?.body === 'string' ? init.body : '{}')).toMatchObject({
          clientCommitment: expected,
        });
        return json({ requestId: 'r' }, 202);
      }
      if (input.includes('/status'))
        return json(
          {
            status: 'approved',
            hostPublicKey: host.publicKey,
            bundleTrust: { publicKey: signer },
            federationHost: { hostId: 'hub', hostPublicKey: signer },
          },
          200,
          true,
        );
      expect(progress).toHaveBeenLastCalledWith('finishing');
      scopes.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}').scope);
      return json({ ok: true });
    };
    accountFlow.record.mockResolvedValueOnce({ trust: 'approved' });
    accountFlow.claim.mockRejectedValueOnce(new Error('federation unavailable'));
    await pairDevice(invitation(host.publicKey) + '&cc=1', fetcher, undefined, { progress });
    expect(accountFlow.claim).toHaveBeenLastCalledWith({ pairingId: 'qr', pairedAt: 1 });
    expect(scopes).toEqual(['http']);
    expect(progress).toHaveBeenCalledWith('waiting', expect.stringMatching(/^[A-Z0-9]{4}$/u));
    expect(progress).toHaveBeenLastCalledWith('finishing');
    expect(vi.mocked(register).mock.calls.at(-1)?.[0].channels.http.active()).toBe(false);
    expect(reconnect).toHaveBeenCalledWith(origin, fetcher, { hostId: 'phone-hub', retain: false });
    expect(sealed).toHaveBeenCalledWith(
      expect.objectContaining({
        target: '/api/remote/trusted-devices/confirm',
        body: JSON.stringify({ trustedDeviceId: 'device-1' }),
      }),
    );
  });

  it.each(['pending', 'approved'])('never redeems again after cancellation with a late %s poll', async (status) => {
    const host = createHostHandshake(NodeWebSecurityCryptoLive);
    const controller = new AbortController();
    dispose.mockClear();
    vi.mocked(register).mockClear();
    const fetcher = vi.fn(async (input: unknown) => {
      if (typeof input !== 'string') throw new Error('Expected URL');
      if (input.endsWith('/pair')) return json({ requestId: 'r' }, 202);
      controller.abort();
      return json({ status, hostPublicKey: host.publicKey, bundleTrust: { publicKey: signer } }, 200, true);
    });
    await expect(pairDevice(invitation(host.publicKey), fetcher, controller.signal)).rejects.toBeDefined();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(register).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalled();
  });

  it('wakes on foreground at 150 seconds and finishes a pending approval', async () => {
    const host = createHostHandshake(NodeWebSecurityCryptoLive);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    let polls = 0;
    try {
      const fetcher: typeof fetch = async (input, init) => {
        if (typeof input !== 'string') throw new Error('Expected URL');
        if (input.endsWith('/pair')) {
          expect(JSON.parse(typeof init?.body === 'string' ? init.body : '{}')).not.toHaveProperty('clientCommitment');
          return json({ requestId: 'r' }, 202);
        }
        if (!input.includes('/status')) return json({ ok: true });
        if (!polls++) return json({ status: 'pending' });
        return json(
          { status: 'approved', hostPublicKey: host.publicKey, bundleTrust: { publicKey: signer } },
          200,
          true,
        );
      };
      await pairDevice(invitation(host.publicKey), fetcher, undefined, {
        onForeground(wake) {
          clock.mockReturnValue(151000);
          queueMicrotask(wake);
          return vi.fn();
        },
      });
      expect(polls).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('distinguishes a dropped redemption from explicit cancel', async () => {
    const progress = vi.fn();
    let polls = 0;
    const fetcher: typeof fetch = async (input) => {
      if (typeof input !== 'string') throw new Error('Expected URL');
      if (input.endsWith('/pair')) return json({ requestId: 'r' }, 202);
      if (!polls++) throw new Error('offline');
      return json({ status: 'consumed' });
    };
    await expect(
      pairDevice(invitation(createHostHandshake(NodeWebSecurityCryptoLive).publicKey), fetcher, undefined, {
        progress,
        onForeground(wake) {
          queueMicrotask(wake);
          return vi.fn();
        },
      }),
    ).rejects.toThrow('connection dropped');
    expect(progress.mock.calls.map(([phase]) => phase)).toEqual([
      'claiming',
      'waiting',
      'connectivity_uncertain',
      'redemption_lost',
    ]);
    expect(polls).toBe(2);
  });

  it.each(['offline', 'missing'])('bounds recovery to one status check after a drop (%s)', async (mode) => {
    const progress = vi.fn();
    let polls = 0;
    const fetcher: typeof fetch = async (input) => {
      if (typeof input !== 'string') throw new Error('Expected URL');
      if (input.endsWith('/pair')) return json({ requestId: 'r' }, 202);
      if (!polls++ || mode === 'offline') throw new Error('offline');
      return json({ error: 'missing' }, 404);
    };
    await expect(
      pairDevice(invitation(createHostHandshake(NodeWebSecurityCryptoLive).publicKey), fetcher, undefined, {
        progress,
        onForeground(wake) {
          queueMicrotask(wake);
          return vi.fn();
        },
      }),
    ).rejects.toThrow(mode === 'offline' ? 'offline' : 'expired');
    expect(progress.mock.calls.map(([phase]) => phase)).toEqual(['claiming', 'waiting', 'connectivity_uncertain']);
    expect(polls).toBe(2);
  });

  it('lets Cancel stop the request in flight and the approval wait, and never registers', async () => {
    const host = createHostHandshake(NodeWebSecurityCryptoLive);
    vi.mocked(register).mockClear();
    for (const stage of ['request', 'wait'] as const) {
      const controller = new AbortController();
      const signals: (AbortSignal | undefined)[] = [];
      const fetcher = vi.fn(async (input: unknown, init?: RequestInit) => {
        signals.push(init?.signal ?? undefined);
        if (String(input).endsWith('/pair')) return json({ requestId: 'request-1' }, 202);
        if (stage === 'wait') {
          queueMicrotask(() => controller.abort());
          return json({ status: 'pending' });
        }
        // The approval request hangs until the person cancels.
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          queueMicrotask(() => controller.abort());
        });
      });
      await expect(pairDevice(invitation(host.publicKey), fetcher, controller.signal)).rejects.toBeDefined();
      expect(signals.every((signal) => signal?.aborted)).toBe(true);
    }
    expect(register).not.toHaveBeenCalled();
  });

  it('rejects relay key substitution and hidden cookies', async () => {
    const host = createHostHandshake(NodeWebSecurityCryptoLive);
    for (const wrongKey of [true, false]) {
      const fetcher = vi.fn<(input: unknown) => Promise<Response>>(async (input) =>
        (typeof input === 'string' ? input : '').endsWith('/pair')
          ? json({ requestId: 'request-1' }, 202)
          : json({
              status: 'approved',
              hostPublicKey: wrongKey ? createHostHandshake(NodeWebSecurityCryptoLive).publicKey : host.publicKey,
              bundleTrust: { publicKey: signer },
            }),
      );
      await expect(pairDevice(invitation(host.publicKey), fetcher)).rejects.toThrow(
        wrongKey ? 'does not match' : 'cookie',
      );
      expect(fetcher).toHaveBeenCalledTimes(2);
    }
  });

  it('tells an expired code apart from other refusals and keeps the host reason', async () => {
    const host = createHostHandshake(NodeWebSecurityCryptoLive);
    const claim = (response: Response) => pairDevice(invitation(host.publicKey), async () => response);
    await expect(claim(json({ error: 'That code is not valid.' }, 410))).rejects.toThrow(
      'This code expired or was replaced.',
    );
    await expect(claim(json({ error: 'Tunnel request refused: bad-host.' }, 403))).rejects.toThrow(
      'Pairing claim was refused. Tunnel request refused: bad-host.',
    );
    await expect(claim(json({}, 202))).rejects.toThrow(/^Pairing claim was refused\.$/u);
  });

  it('refuses redirects and restricts unsealed routes', async () => {
    const fetcher = vi.fn<() => Promise<Response>>(
      async () => new Response(null, { status: 302, headers: { 'Set-Cookie': token } }),
    );
    const http = createRemoteHttp(origin, fetcher);
    await expect(http.direct('/api/remote/pair', {})).rejects.toThrow('redirected');
    expect(http.cookie()).toBeUndefined();
    await expect(http.direct('/api/compositions')).rejects.toThrow('Only pairing');
    await expect(http.direct('//evil.example')).rejects.toThrow('root-relative');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('names an unreachable Po instead of parsing the tunnel error page, and still passes Po refusals', async () => {
    const page = new Response('<html>Cloudflare 530</html>', { status: 530, headers: { 'Content-Type': 'text/html' } });
    const down = createRemoteHttp(
      origin,
      vi.fn(async () => page),
    );
    await expect(down.direct('/api/remote/pair', { code: 'x' })).rejects.toThrow('not reachable');

    const refusal = json({ error: 'That code is not valid.' }, 410);
    const up = createRemoteHttp(
      origin,
      vi.fn(async () => refusal),
    );
    expect((await up.direct('/api/remote/pair', { code: 'x' })).status).toBe(410);
  });
  it('allows direct device authentication with the public Origin on POST', async () => {
    const fetcher = vi.fn<(input: unknown, init?: RequestInit) => Promise<Response>>(async () => json({ ok: true }));
    const http = createRemoteHttp(origin, fetcher);
    await http.direct('/api/remote/device-auth/challenge', { trustedDeviceId: 'device-1' });
    await http.direct('/api/remote/device-auth/authenticate', { signature: 'sig' });
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const [input, init] of fetcher.mock.calls) {
      expect(typeof input === 'string' && input.startsWith(`${origin}/api/remote/device-auth/`)).toBe(true);
      expect(init?.method).toBe('POST');
      expect(new Headers(init?.headers).get('Origin')).toBe(origin);
    }
    await expect(http.direct('/api/remote/device-auth/other', {})).rejects.toThrow('Only pairing');
    await expect(http.direct('/api/remote/trusted-devices', {})).rejects.toThrow('Only pairing');
  });

  it('serializes real sealed exchanges and hides targets from the relay', async () => {
    const { channel, server } = await connected();
    const requests: unknown[] = [];
    const fetcher = vi.fn<(input: unknown, init?: RequestInit) => Promise<Response>>(async (_input, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected JSON request text.');
      const body = JSON.parse(init.body);
      if (body.code) return json({}, 200, true);
      expect(init.body).not.toContain('/api/compositions');
      const opened = server.open(body);
      if (!opened.ok) throw new Error(opened.failure);
      const request = JSON.parse(decoder.decode(opened.plaintext)) as { target: string };
      requests.push(request);
      const sealed = server.seal(
        encoder.encode(JSON.stringify({ v: 1, status: 200, headers: [], body: btoa(request.target) })),
      );
      if (!sealed.ok) throw new Error(sealed.failure);
      return json(sealed.envelope);
    });
    const http = createRemoteHttp(origin, fetcher);
    await http.direct('/api/remote/pair', { code: 'cookie-fixture' });
    const sealed = createSealedHttp(http, channel);
    const responses = await Promise.all([
      sealed({ method: 'GET', target: '/api/compositions' }),
      sealed({
        method: 'post',
        target: '/api/second',
        headers: [['Content-Type', 'application/json']],
        body: '{"a":1}',
      }),
    ]);
    expect(await Promise.all(responses.map((response) => response.text()))).toEqual([
      '/api/compositions',
      '/api/second',
    ]);
    expect(requests).toEqual([
      { v: 1, method: 'GET', target: '/api/compositions', headers: [] },
      {
        v: 1,
        method: 'POST',
        target: '/api/second',
        headers: [['Content-Type', 'application/json']],
        body: btoa('{"a":1}'),
      },
    ]);
    await expect(
      createSealedHttp(http, createSealedTransport())({ method: 'GET', target: '/api/compositions' }),
    ).rejects.toThrow('paired sealed');
  });

  it('releases the sealed queue after a cancelled bundle read without replaying it', async () => {
    const { channel, server } = await connected();
    const targets: string[] = [];
    const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (typeof init?.body !== 'string') throw new Error('Expected JSON request text.');
      const body = JSON.parse(init.body);
      if (body.code) return json({}, 200, true);
      const opened = server.open(body);
      if (!opened.ok) throw new Error(opened.failure);
      const { target } = JSON.parse(decoder.decode(opened.plaintext)) as { target: string };
      targets.push(target);
      const sealed = server.seal(
        encoder.encode(JSON.stringify({ v: 1, status: 200, headers: [], body: btoa(target) })),
      );
      if (!sealed.ok) throw new Error(sealed.failure);
      if (target === '/api/compositions') {
        return new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }),
        );
      }
      return json(sealed.envelope);
    });
    const http = createRemoteHttp(origin, fetcher);
    await http.direct('/api/remote/pair', { code: 'cookie-fixture' });
    const request = createSealedHttp(http, channel);
    const controller = new AbortController();
    const update = expect(
      request({ method: 'GET', target: '/api/compositions', signal: controller.signal }),
    ).rejects.toThrow('Bundle deadline');
    const history = request({ method: 'GET', target: '/api/history' });
    await vi.waitFor(() => expect(targets).toEqual(['/api/compositions']));
    controller.abort(new Error('Bundle deadline'));
    await update;
    expect(await (await history).text()).toBe('/api/history');
    expect(targets).toEqual(['/api/compositions', '/api/history']);
  });

  it('keeps the relay proof separate from binary request and ranged response bodies', async () => {
    const { channel, server } = await connected();
    const bytes = Uint8Array.of(0, 127, 255);
    let validMarker = true;
    const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const proof = new Headers(init?.headers).get('x-po-relay-request');
      if (!proof) return json({}, 200, true);
      const opened = server.open(JSON.parse(proof));
      if (!opened.ok) throw new Error(opened.failure);
      expect(JSON.parse(decoder.decode(opened.plaintext))).toEqual({
        v: 1,
        method: 'PUT',
        target: '/api/artifact',
        headers: [['Range', 'bytes=4-6']],
      });
      expect(new Uint8Array(init?.body as ArrayBuffer)).toEqual(bytes);
      return new Response(bytes, {
        status: 206,
        headers: { ...(validMarker ? { 'x-po-relay-response': '1' } : {}), 'content-range': 'bytes 4-6/7' },
      });
    });
    const http = createRemoteHttp(origin, fetcher, true);
    await http.direct('/api/remote/pair', { code: 'cookie-fixture' });
    const request = createSealedHttp(http, channel);
    const range = () =>
      request({ method: 'PUT', target: '/api/artifact', headers: [['Range', 'bytes=4-6']], body: bytes });
    const reply = await range();
    expect(reply.status).toBe(206);
    expect(reply.headers.get('content-range')).toBe('bytes 4-6/7');
    expect(new Uint8Array(await reply.arrayBuffer())).toEqual(bytes);
    validMarker = false;
    await expect(range()).rejects.toThrow('Sealed relay HTTP failed');
  });

  it('reads a sealed body as UTF-8 where the Response polyfill would read Latin-1', async () => {
    // React Native's whatwg-fetch decodes a byte body one character per byte, and its json reads through text.
    class Latin1Response extends Response {
      override async text() {
        return String.fromCharCode(...new Uint8Array(await this.arrayBuffer()));
      }
      override async json() {
        return JSON.parse(await this.text());
      }
    }
    vi.stubGlobal('Response', Latin1Response);
    try {
      const { channel, server } = await connected();
      const http = createRemoteHttp(
        origin,
        vi.fn(async (_input: unknown, init?: RequestInit) => {
          if (typeof init?.body !== 'string') throw new Error('Expected JSON request text.');
          const body = JSON.parse(init.body);
          if (body.code) return json({}, 200, true);
          const text = JSON.stringify({ tail: '\u2714  nx run' });
          const sealed = server.seal(
            encoder.encode(
              JSON.stringify({
                v: 1,
                status: 200,
                headers: [],
                body: btoa(String.fromCharCode(...encoder.encode(text))),
              }),
            ),
          );
          if (!sealed.ok) throw new Error(sealed.failure);
          return json(sealed.envelope);
        }),
      );
      await http.direct('/api/remote/pair', { code: 'cookie-fixture' });
      const sealed = createSealedHttp(http, channel);
      expect(await (await sealed({ method: 'GET', target: '/api/runner' })).json()).toEqual({ tail: '\u2714  nx run' });
      const raw = new Uint8Array(await (await sealed({ method: 'GET', target: '/api/runner' })).arrayBuffer());
      expect(raw.slice(9, 12)).toEqual(new Uint8Array([0xe2, 0x9c, 0x94]));
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('supplies socket headers, preserves ordering and reports a terminal failure once', async () => {
    const { channel, server } = await connected();
    const http = createRemoteHttp(origin, async () => json({}, 200, true));
    await http.direct('/api/remote/pair', { code: 'cookie-fixture' });
    const link = await createNativeProtocolLink(http, channel, Socket, undefined, async () => json({}, 404))();
    const frames: unknown[] = [];
    const closes: string[] = [];
    link.onMessage((message) => frames.push(JSON.parse(decoder.decode(message))));
    link.onClose(() => closes.push('closed'));
    const socket = Socket.last;
    expect(socket.options.headers).toEqual({ Origin: origin, Cookie: token });
    expect(socket.url).toBe('wss://po.example.com/api/ws');
    link.send(encoder.encode(JSON.stringify({ t: 'ping', n: 1 })));
    link.send(encoder.encode(JSON.stringify({ t: 'ping', n: 2 })));
    await vi.waitFor(() => expect(socket.frames).toHaveLength(2));
    expect(
      socket.frames.map((frame) => {
        const opened = server.open(JSON.parse(decoder.decode(frame)));
        if (!opened.ok) throw new Error(opened.failure);
        return JSON.parse(decoder.decode(opened.plaintext));
      }),
    ).toEqual([
      { t: 'ping', n: 1 },
      { t: 'ping', n: 2 },
    ]);
    const sealed = server.seal(encoder.encode(JSON.stringify({ t: 'pong', n: 1 })));
    if (!sealed.ok) throw new Error(sealed.failure);
    socket.onmessage?.({ data: encoder.encode(JSON.stringify(sealed.envelope)).buffer });
    await vi.waitFor(() => expect(frames).toEqual([{ t: 'pong', n: 1 }]));
    socket.onmessage?.({ data: 'plaintext frame' });
    await vi.waitFor(() => expect(closes).toHaveLength(1));
    link.close();
    expect(closes).toHaveLength(1);
  });
});

it('preserves request view offsets and rejects malformed sealed Base64 before constructing a body', async () => {
  const { channel, server } = await connected();
  let body = '';
  const requestBodies: string[] = [];
  const http = createRemoteHttp(origin, async (_input: unknown, init?: RequestInit) => {
    if (typeof init?.body !== 'string') throw new Error('Expected JSON request text.');
    const input = JSON.parse(init.body);
    if (input.code) return json({}, 200, true);
    const opened = server.open(input);
    if (!opened.ok) throw new Error(opened.failure);
    requestBodies.push(JSON.parse(decoder.decode(opened.plaintext)).body);
    const sealed = server.seal(encoder.encode(JSON.stringify({ v: 1, status: 200, headers: [], body })));
    if (!sealed.ok) throw new Error(sealed.failure);
    return json(sealed.envelope);
  });
  await http.direct('/api/remote/pair', { code: 'fixture' });
  const send = createSealedHttp(http, channel);
  const bytes = new Uint8Array([99, 251, 255, 0, 88]);
  body = ' +/8A\n';
  expect(
    new Uint8Array(
      await (await send({ method: 'POST', target: '/api/test', body: bytes.subarray(1, 4) })).arrayBuffer(),
    ),
  ).toEqual(bytes.subarray(1, 4));
  expect(requestBodies).toEqual(['+/8A']);
  for (const invalid of ['-_8A', 'A', 'AA=A', 'Zm8==', 'AA!A']) {
    body = invalid;
    await expect(send({ method: 'GET', target: '/api/test' })).rejects.toThrow('Invalid Base64');
  }
  body = '';
  expect((await send({ method: 'GET', target: '/api/test' })).status).toBe(200);
});

it('aborts queued sealed requests immediately without consuming a nonce while keeping later requests serialized, and reports outer body progress', async () => {
  const { channel, server } = await connected();
  let releaseFirst!: () => void;
  let calls = 0;
  const http = createRemoteHttp(origin, async (_input: unknown, init?: RequestInit) => {
    if (typeof init?.body !== 'string') throw new Error('Expected JSON request text.');
    const input = JSON.parse(init.body);
    if (input.code) return json({}, 200, true);
    calls += 1;
    if (calls === 1) {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
    }
    const opened = server.open(input);
    if (!opened.ok) throw new Error(opened.failure);
    const sealed = server.seal(encoder.encode(JSON.stringify({ v: 1, status: 200, headers: [], body: '' })));
    if (!sealed.ok) throw new Error(sealed.failure);
    const encoded = encoder.encode(JSON.stringify(sealed.envelope));
    const mid = Math.floor(encoded.byteLength / 2);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded.subarray(0, mid));
        controller.enqueue(encoded.subarray(mid));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
  });
  await http.direct('/api/remote/pair', { code: 'fixture' });
  const send = createSealedHttp(http, channel);

  const first = send({ method: 'GET', target: '/api/first' });
  const abortedController = new AbortController();
  const queued = vi.fn();
  const dispatched = vi.fn();
  const second = send({
    method: 'GET',
    target: '/api/second',
    signal: abortedController.signal,
    onQueued: queued,
    onDispatch: dispatched,
  });
  expect(queued).toHaveBeenCalledOnce();
  const thirdDispatch = vi.fn();
  const thirdHeaders = vi.fn();
  const thirdBody = vi.fn();
  const third = send({
    method: 'GET',
    target: '/api/third',
    onDispatch: thirdDispatch,
    onHeaders: thirdHeaders,
    onBodyProgress: thirdBody,
  });

  // Abort second while first is still running: second rejects immediately without dispatching, third stays queued.
  abortedController.abort(new Error('cancelled-in-queue'));
  await expect(second).rejects.toThrow('cancelled-in-queue');
  expect(dispatched).not.toHaveBeenCalled();
  expect(thirdDispatch).not.toHaveBeenCalled();

  // Releasing first lets third run with the next valid nonce and fire headers + body progress.
  await vi.waitFor(() => expect(releaseFirst).toBeTypeOf('function'));
  releaseFirst();
  expect((await first).status).toBe(200);
  expect((await third).status).toBe(200);
  expect(calls).toBe(2);
  expect(thirdDispatch).toHaveBeenCalledOnce();
  expect(thirdHeaders).toHaveBeenCalledOnce();
  expect(thirdBody).toHaveBeenCalled();
});

it('retires the sealed HTTP channel and unwedges waiters when a hung fetch ignores abort', async () => {
  const { channel } = await connected();
  const retired = vi.fn();
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (body.code) return json({}, 200, true);
    // Intentionally ignore init.signal to simulate a wedged native fetch over a stalled tunnel.
    return new Promise<Response>(() => {});
  });
  const http = createRemoteHttp(origin, fetcher);
  await http.direct('/api/remote/pair', { code: 'cookie-fixture' });
  const send = createSealedHttp(http, channel, {
    defaultTimeoutMs: 50,
    onChannelRetired: retired,
  });

  const hung = send({ method: 'GET', target: '/api/hung' });
  const queued = send({ method: 'GET', target: '/api/queued' });

  await expect(hung).rejects.toThrow('Sealed HTTP exchange timed out.');
  await expect(queued).rejects.toThrow('Sealed HTTP exchange timed out.');
  expect(retired).toHaveBeenCalledOnce();
  expect(send.isRetired?.()).toBe(true);
  await expect(send({ method: 'GET', target: '/api/after-retire' })).rejects.toThrow('Sealed HTTP exchange timed out.');
  // Only the pair call and the first hung request ever hit fetcher; queued and post-retire were never dispatched.
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('lets high-priority probes skip ahead of undispatched normal waiters without reordering in-flight exchanges', async () => {
  const { channel, server } = await connected();
  const order: string[] = [];
  let releaseFirst!: () => void;
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (body.code) return json({}, 200, true);
    const opened = server.open(body);
    if (!opened.ok) throw new Error(opened.failure);
    const { target } = JSON.parse(decoder.decode(opened.plaintext)) as { target: string };
    order.push(target);
    if (target === '/api/first') {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
    }
    const sealed = server.seal(encoder.encode(JSON.stringify({ v: 1, status: 200, headers: [], body: '' })));
    if (!sealed.ok) throw new Error(sealed.failure);
    return json(sealed.envelope);
  });
  const http = createRemoteHttp(origin, fetcher);
  await http.direct('/api/remote/pair', { code: 'cookie-fixture' });
  const send = createSealedHttp(http, channel);

  const first = send({ method: 'GET', target: '/api/first' });
  const normal = send({ method: 'GET', target: '/api/normal' });
  const probe = send({ method: 'GET', target: '/api/client-devices', priority: 'high' });

  await vi.waitFor(() => expect(releaseFirst).toBeTypeOf('function'));
  releaseFirst();
  await Promise.all([first, normal, probe]);

  expect(order).toEqual(['/api/first', '/api/client-devices', '/api/normal']);
});

it('dispatches concurrent sealed HTTP exchanges without head-of-line blocking when the channel has a replay window', async () => {
  const { channel, server } = await connected(SEALED_HTTP_REPLAY_WINDOW);
  let releaseSlow!: () => void;
  const completed: string[] = [];
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (body.code) return json({}, 200, true);
    const opened = server.open(body);
    if (!opened.ok) throw new Error(opened.failure);
    const { target } = JSON.parse(decoder.decode(opened.plaintext)) as { target: string };
    if (target === '/api/slow') {
      await new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
    }
    const sealed = server.seal(
      encoder.encode(JSON.stringify({ v: 1, status: 200, headers: [], body: Buffer.from(target).toString('base64') })),
    );
    if (!sealed.ok) throw new Error(sealed.failure);
    return json(sealed.envelope);
  });
  const http = createRemoteHttp(origin, fetcher);
  await http.direct('/api/remote/pair', { code: 'cookie-fixture' });
  const send = createSealedHttp(http, channel);

  const slow = send({ method: 'GET', target: '/api/slow' }).then(async (res) => {
    const text = await res.text();
    completed.push(text);
    return text;
  });
  const fast = send({ method: 'GET', target: '/api/fast' }).then(async (res) => {
    const text = await res.text();
    completed.push(text);
    return text;
  });

  await expect(fast).resolves.toBe('/api/fast');
  expect(completed).toEqual(['/api/fast']);

  await vi.waitFor(() => expect(releaseSlow).toBeTypeOf('function'));
  releaseSlow();
  await expect(slow).resolves.toBe('/api/slow');
  expect(completed).toEqual(['/api/fast', '/api/slow']);
});

it('suppresses expected AbortError logs from reader.cancel while logging unexpected cancel failures at debug', async () => {
  const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
  const previousLevel = getNativeMinimumLogLevel();
  setNativeMinimumLogLevel('debug');
  try {
    const runWithCancelError = async (cancelError: unknown) => {
      const { channel, server } = await connected();
      const controller = new AbortController();
      let reading!: () => void;
      const enteredRead = new Promise<void>((resolve) => {
        reading = resolve;
      });
      const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        if (body.code) return json({}, 200, true);
        const opened = server.open(body);
        if (!opened.ok) throw new Error(opened.failure);
        const bodyStream = {
          getReader: () => ({
            read: () => {
              reading();
              return new Promise<ReadableStreamReadResult<Uint8Array>>(() => undefined);
            },
            cancel: () => Promise.reject(cancelError),
            releaseLock: () => undefined,
          }),
        };
        return { ok: true, status: 200, headers: new Headers(), body: bodyStream } as unknown as Response;
      });
      const http = createRemoteHttp(origin, fetcher);
      await http.direct('/api/remote/pair', { code: 'cookie-fixture' });
      const send = createSealedHttp(http, channel);
      const pending = send({ method: 'GET', target: '/api/slow-body', signal: controller.signal });
      await enteredRead;
      controller.abort(new Error('client cancelled'));
      await expect(pending).rejects.toThrow('client cancelled');
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    await runWithCancelError(abortErr);
    expect(debug).not.toHaveBeenCalled();

    const unexpected = new Error('stream teardown exploded');
    await runWithCancelError(unexpected);
    expect(debug).toHaveBeenCalledWith('Sealed HTTP reader cancel failed:', unexpected);

    debug.mockClear();
    setNativeMinimumLogLevel('info');
    await runWithCancelError(unexpected);
    expect(debug).not.toHaveBeenCalled();
  } finally {
    setNativeMinimumLogLevel(previousLevel);
    debug.mockRestore();
  }
});
