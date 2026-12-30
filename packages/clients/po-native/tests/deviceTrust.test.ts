vi.mock('expo-file-system', () => ({
  File: class {
    exists = false;
  },
  Directory: class {
    exists = false;
  },
  Paths: { document: '/documents' },
}));
import * as SecureStore from 'expo-secure-store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createRemoteHttp, type SealedHttpRequest } from '../src/adapters/remoteHttp';
import {
  currentSession,
  fetchWithStepUp,
  forgetHost,
  pendingHostRevokes,
  retryHostRevokes,
  loadHost,
  loadHosts,
  renameHost,
  observeHostMetadata,
  hostDisplayName,
  loadRelayCapability,
  reconnect,
  prepareRegistrationKeys,
  register,
  rescan,
} from '../src/services/deviceTrust';

// The sealed channel, attestation and keychain are faked; these tests cover the step-up sequence.
const auth = vi.hoisted(() => ({
  direct: vi.fn(),
  verify: vi.fn(async () => true),
  pair: vi.fn(),
  qrOrigin: 'https://po.example.com',
  qrPin: undefined as string | undefined,
  qrRelay: undefined as { route: string; capability: string } | undefined,
}));
const sealed = vi.fn<(request: SealedHttpRequest) => Promise<Response>>();
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'when-unlocked-this-device-only',
  getItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  canUseBiometricAuthentication: () => true,
}));
vi.mock('@agimon-ai/po-web-security/browser', () => ({
  clientMetadata: () => undefined,
  attestationBytes: () => new Uint8Array(1),
  verifyAttestation: auth.verify,
}));
vi.mock('../src/services/pairing', () => ({
  establishChannels: async () => ({ channels: {}, keys: { session: 's', protocol: 'p', http: 'h' } }),
  parsePairingUrl: () => ({
    origin: auth.qrOrigin,
    tlsCertificateSha256: auth.qrPin,
    relay: auth.qrRelay,
    hostPublicKey: 'host-key',
    trust: { publicKey: 'signer', revision: 1 },
  }),
  pairDevice: auth.pair,
}));
vi.mock('../src/adapters/remoteHttp', () => ({
  createRemoteHttp: vi.fn(() => ({
    direct: auth.direct,
    clear: vi.fn(),
    cookie: () => 'cookie',
  })),
  createSealedHttp: () => sealed,
}));

const origin = 'https://po.example.com';
const protectedRequest: SealedHttpRequest = { method: 'POST', target: '/api/workspaces/w1/sessions' };

async function storedKey(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const privateKey = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64url');
  return JSON.stringify({ publicKey: 'public', privateKey });
}

/** Answers the step-up ceremony's own exchanges; the protected route needs a step-up until asserted. */
function host(request: SealedHttpRequest): Promise<Response> {
  if (request.target === '/api/remote/challenge') {
    return Promise.resolve(Response.json({ kind: 'device-key', ceremonyId: 'ceremony', challenge: 'challenge' }));
  }
  if (request.target === '/api/remote') {
    return Promise.resolve(Response.json({ state: { devices: [{ id: 'session-1', self: true }] } }));
  }
  const asserted = request.headers?.some(([name]) => name === 'x-po-assertion') === true;
  return Promise.resolve(
    asserted ? new Response(null, { status: 204 }) : Response.json({ action: 'session.create' }, { status: 401 }),
  );
}

const storage = new Map<string, string>();
let faceId: { resolve: (value: string) => void; shown: Promise<void> };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

beforeEach(async () => {
  vi.mocked(SecureStore.deleteItemAsync).mockClear();
  auth.verify.mockReset().mockResolvedValue(true);
  auth.pair.mockReset().mockRejectedValue(new Error('pairing fallback'));
  auth.qrOrigin = 'https://po.example.com';
  auth.qrPin = undefined;
  auth.qrRelay = undefined;
  auth.direct
    .mockReset()
    .mockImplementation(async () =>
      Response.json({ challengeId: 'c1', challenge: 'nonce', hostPublicKey: 'host-key', attestation: 'signed' }),
    );
  sealed.mockReset();
  sealed.mockImplementation(host);
  const identity = await storedKey();
  const stepUpKey = await storedKey();
  let shown: () => void = () => undefined;
  faceId = { resolve: () => undefined, shown: new Promise<void>((resolve) => (shown = resolve)) };
  storage.clear();
  const hostId = crypto.randomUUID();
  storage.set(
    'po.hosts.v2',
    JSON.stringify([
      {
        id: hostId,
        origin,
        trustedDeviceId: 'device-1',
        label: 'iPhone',
        signer: { publicKey: 'signer', revision: 1 },
      },
    ]),
  );
  storage.set(`po.device.identity.v1.${hostId}`, identity);
  vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
    storage.set(key, value);
  });
  vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
    storage.delete(key);
  });
  vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => {
    if (key === 'po.device.stepup.v1' || key.startsWith('po.device.stepup.v1.')) {
      shown();
      return new Promise<string>((resolve) => (faceId.resolve = () => resolve(stepUpKey)));
    }
    return storage.get(key) ?? null;
  });
  await reconnect(origin, fetch);
});

function sentTargets(): string[] {
  return sealed.mock.calls.map(([request]) => request.target);
}

describe('account association hydration', () => {
  it('round-trips person and account key identity without replacing host pairing keys', async () => {
    const hosts = JSON.parse(storage.get('po.hosts.v2')!);
    hosts[0].person = { issuer: 'https://identity.example.com', subject: 'person-1' };
    hosts[0].accountDeviceKeyId = 'account-key-1';
    storage.set('po.hosts.v2', JSON.stringify(hosts));
    const first = await loadHosts();
    const second = await loadHosts();
    expect(first[0]).toMatchObject({ person: hosts[0].person, accountDeviceKeyId: 'account-key-1' });
    expect(second).toEqual(first);
    expect(storage.get(`po.device.identity.v1.${first[0].id}`)).toBeDefined();
  });
});

describe('fetchWithStepUp', () => {
  it('confirms with Face ID and retries once with the assertion', async () => {
    const pending = fetchWithStepUp(protectedRequest);
    await faceId.shown;
    faceId.resolve('');
    expect((await pending).status).toBe(204);
    expect(sentTargets()).toEqual([
      protectedRequest.target,
      '/api/remote/challenge',
      '/api/remote',
      protectedRequest.target,
    ]);
  });

  it('uses only the named pairing for settings.write and preserves the reviewed token on retry', async () => {
    const [selected] = await loadHosts();
    const other = {
      ...selected,
      origin: 'https://other.example.com',
      id: crypto.randomUUID(),
      signer: { publicKey: 'other-signer', revision: 1 },
    };
    storage.set('po.hosts.v2', JSON.stringify([selected, other]));
    storage.set(`po.device.identity.v1.${other.id}`, await storedKey());
    await reconnect(other.origin, fetch, { hostId: other.id });
    expect(currentSession()?.hostId).toBe(other.id);
    const selectedSend = vi.fn((request: SealedHttpRequest) => {
      if (
        request.target === '/api/workspaces/platform' &&
        !request.headers?.some(([key]) => key === 'x-po-assertion')
      ) {
        return Promise.resolve(Response.json({ action: 'settings.write' }, { status: 401 }));
      }
      return host(request);
    });
    const otherSend = vi.fn(host);
    currentSession(selected.id)!.sealed = selectedSend;
    currentSession(other.id)!.sealed = otherSend;
    const request: SealedHttpRequest = {
      method: 'PATCH',
      target: '/api/workspaces/platform',
      headers: [['if-match', '"outcome"']],
      body: '{"coordination":null}',
    };
    const pending = fetchWithStepUp(request, undefined, undefined, selected.id);
    await faceId.shown;
    faceId.resolve('');
    expect((await pending).status).toBe(204);
    expect(otherSend).not.toHaveBeenCalled();
    expect(selectedSend.mock.calls.map(([call]) => call.target)).toEqual([
      request.target,
      '/api/remote/challenge',
      '/api/remote',
      request.target,
    ]);
    expect(JSON.parse(selectedSend.mock.calls[1]![0].body as string)).toEqual({ action: 'settings.write' });
    expect(selectedSend.mock.lastCall?.[0]).toMatchObject({
      body: request.body,
      headers: [
        ['if-match', '"outcome"'],
        ['x-po-assertion', expect.any(String)],
      ],
    });
  });

  it('does not send the retry when cancelled during Face ID', async () => {
    const controller = new AbortController();
    const pending = fetchWithStepUp(protectedRequest, undefined, controller.signal);
    await faceId.shown;
    controller.abort();
    faceId.resolve('');
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(sentTargets()).toEqual([protectedRequest.target, '/api/remote/challenge', '/api/remote']);
  });

  it('does not open a ceremony when cancelled while the first exchange was in flight', async () => {
    const controller = new AbortController();
    const pending = fetchWithStepUp(protectedRequest, undefined, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    // The first exchange was already sent, so it completes; nothing follows it.
    expect(sentTargets()).toEqual([protectedRequest.target]);
    expect(SecureStore.getItemAsync).not.toHaveBeenCalledWith('po.device.stepup.v1', expect.anything());
  });

  it('stops after the challenge exchange when cancelled while it was in flight', async () => {
    const controller = new AbortController();
    sealed.mockImplementation((request) => {
      if (request.target === '/api/remote/challenge') controller.abort();
      return host(request);
    });
    await expect(fetchWithStepUp(protectedRequest, undefined, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(sentTargets()).toEqual([protectedRequest.target, '/api/remote/challenge']);
    expect(SecureStore.getItemAsync).not.toHaveBeenCalledWith('po.device.stepup.v1', expect.anything());
  });

  it('sends nothing for a signal already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(fetchWithStepUp(protectedRequest, 'device.revoke', controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(sealed).not.toHaveBeenCalled();
  });
});

describe('bounded trusted reconnect', () => {
  it.each(['deadline', 'caller'] as const)('keeps the signed-in HTTP session alive after %s aborts', async (source) => {
    const actual = await vi.importActual<typeof import('../src/adapters/remoteHttp')>('../src/adapters/remoteHttp');
    vi.mocked(createRemoteHttp).mockImplementationOnce(actual.createRemoteHttp);
    const deadline = new AbortController();
    const caller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      return Response.json(
        { challengeId: 'c1', challenge: 'nonce', hostPublicKey: 'host-key', attestation: 'signed' },
        { headers: { 'set-cookie': '__Host-po_device=live; Path=/; Secure; HttpOnly' } },
      );
    });
    const session = await reconnect(origin, fetcher, { signal: caller.signal });
    const signInSignal = fetcher.mock.calls[0][1]?.signal;
    expect(signInSignal?.aborted).toBe(false);
    (source === 'deadline' ? deadline : caller).abort();
    expect(signInSignal?.aborted).toBe(true);
    expect((await session.http.direct('/api/remote/request', {})).ok).toBe(true);
    expect(fetcher).toHaveBeenLastCalledWith(
      `${origin}/api/remote/request`,
      expect.objectContaining({ headers: expect.any(Headers) }),
    );
    expect(new Headers(fetcher.mock.lastCall?.[1]?.headers).get('cookie')).toBe('__Host-po_device=live');
  });
  it('starts a fresh challenge after transient failures and stops after five attempts', async () => {
    vi.useFakeTimers();
    auth.direct.mockReset().mockRejectedValue(new Error('offline'));
    const result = reconnect(origin, fetch);
    const rejected = expect(result).rejects.toThrow('offline');
    await vi.advanceTimersByTimeAsync(52_000);
    await rejected;
    expect(auth.direct).toHaveBeenCalledTimes(5);
    const nonces = auth.direct.mock.calls.map((call) => call[1].nonce);
    expect(new Set(nonces).size).toBe(5);
  });

  it('reports exhausted reconnect deadlines as a timeout instead of Expo cancellation', async () => {
    const actual = await vi.importActual<typeof import('../src/adapters/remoteHttp')>('../src/adapters/remoteHttp');
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    const fetcher: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new Error('fetch failed: Fetch request has been canceled')),
          { once: true },
        );
      });
    for (let attempt = 0; attempt < 5; attempt++) {
      vi.mocked(createRemoteHttp).mockImplementationOnce(actual.createRemoteHttp);
    }
    const rejected = expect(reconnect(origin, fetcher)).rejects.toThrow('Reconnecting to this computer timed out.');
    await vi.advanceTimersByTimeAsync(60_000);
    await rejected;
    expect(timeout).toHaveBeenCalledTimes(5);
  });

  it('stops after the failed attempt where the caller gives up, without waiting out the backoff', async () => {
    vi.useFakeTimers();
    auth.direct.mockReset().mockRejectedValue(new Error('offline'));
    let tries = 0;
    const result = reconnect(origin, fetch, { giveUp: () => ++tries >= 2 });
    const rejected = expect(result).rejects.toThrow('offline');
    await vi.advanceTimersByTimeAsync(4_000);
    await rejected;
    expect(auth.direct).toHaveBeenCalledTimes(2);
  });

  it('does not retry revocation or a changed host signer', async () => {
    auth.direct.mockClear().mockResolvedValueOnce(Response.json({ error: 'revoked' }, { status: 403 }));
    await expect(reconnect(origin, fetch)).rejects.toThrow('refused');
    expect(auth.direct).toHaveBeenCalledOnce();
    auth.direct.mockClear();
    auth.verify.mockResolvedValueOnce(false);
    await expect(reconnect(origin, fetch)).rejects.toThrow('Host identity changed');
    expect(auth.direct).toHaveBeenCalledOnce();
  });

  it('cancels backoff before sending another challenge', async () => {
    vi.useFakeTimers();
    auth.direct.mockReset().mockRejectedValue(new Error('offline'));
    const controller = new AbortController();
    const result = reconnect(origin, fetch, { signal: controller.signal });
    const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await rejected;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(auth.direct).toHaveBeenCalledOnce();
  });
});

describe('forgetHost', () => {
  it('purges offline without contacting the computer and persists only revoke metadata', async () => {
    const host = (await loadHosts())[0]!;
    await forgetHost(host.id);
    expect(sealed).not.toHaveBeenCalled();
    expect(currentSession()).toBeUndefined();
    expect(await loadHosts()).toEqual([]);
    expect(await pendingHostRevokes()).toEqual([
      {
        trustedDeviceId: 'device-1',
        origin,
        publicKey: 'signer',
      },
    ]);
    expect(storage.has('po.device.identity.v1')).toBe(false);
    expect(await pendingHostRevokes()).toEqual(JSON.parse(storage.get('po.host-revokes.v1')!));
  });

  it('never revokes a fresh pairing or another computer', async () => {
    const host = (await loadHosts())[0]!;
    await forgetHost(host.id);
    await retryHostRevokes(host);
    await retryHostRevokes({ ...host, trustedDeviceId: 'new-device', signer: { publicKey: 'other', revision: 1 } });
    expect(sealed).not.toHaveBeenCalled();
    expect(await pendingHostRevokes()).toHaveLength(1);
  });

  it('retains revoke-only work across a service restart', async () => {
    await forgetHost();
    vi.resetModules();
    const restarted = await import('../src/services/deviceTrust');
    expect(await restarted.pendingHostRevokes()).toEqual([
      {
        trustedDeviceId: 'device-1',
        origin,
        publicKey: 'signer',
      },
    ]);
    expect(await restarted.loadHosts()).toEqual([]);
  });

  it('revokes only the old device through the freshly paired session', async () => {
    const host = (await loadHosts())[0]!;
    storage.set(
      'po.host-revokes.v1',
      JSON.stringify([{ trustedDeviceId: 'old-device', origin, publicKey: host.signer.publicKey }]),
    );
    sealed.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await retryHostRevokes(host);
    expect(sentTargets()).toEqual(['/api/remote/trusted-devices/old-device']);
    expect(await pendingHostRevokes()).toEqual([]);
    expect(await loadHost(host.id)).toBeDefined();
  });

  it('retries interrupted local deletion without authenticating the revoked device', async () => {
    vi.mocked(SecureStore.deleteItemAsync).mockRejectedValueOnce(new Error('keychain locked'));
    sealed.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(forgetHost()).rejects.toThrow('keychain locked');
    const calls = sealed.mock.calls.length;
    await forgetHost();
    expect(sealed).toHaveBeenCalledTimes(calls);
    expect(currentSession()).toBeUndefined();
  });

  it('finishes checkpointed cleanup on startup without contacting the host', async () => {
    const hosts = await loadHosts();
    storage.set('po.hosts.v2', JSON.stringify(hosts.map((host) => ({ ...host, revoked: true }))));
    await expect(loadHost()).resolves.toBeUndefined();
    expect(sealed).not.toHaveBeenCalled();
    // Relay and Tailcat route secrets, identity, and step-up key.
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledTimes(4);
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(
      expect.stringMatching(/^po\.host\.tailcat/u),
      expect.anything(),
    );
  });
});

describe('multiple host trust', () => {
  it('reconnects and forgets one host without replacing another host session or keys', async () => {
    const a = (await loadHosts())[0];
    const aSession = currentSession(a.id);
    const b = {
      ...a,
      id: crypto.randomUUID(),
      origin: 'https://b.example.com',
      signer: { publicKey: 'signer-b', revision: 2 },
    };
    storage.set('po.hosts.v2', JSON.stringify([a, b]));
    storage.set(`po.device.identity.v1.${b.id}`, await storedKey());
    const bSession = await reconnect(b.origin, fetch, { hostId: b.id });
    expect(currentSession(a.id)).toBe(aSession);
    expect(currentSession(b.id)).toBe(bSession);
    sealed.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await forgetHost(b.id);
    expect(currentSession(a.id)).toBe(aSession);
    expect(currentSession(b.id)).toBeUndefined();
    expect((await loadHosts()).map((host) => host.id)).toEqual([a.id]);
    expect(storage.has(`po.device.identity.v1.${a.id}`)).toBe(true);
    expect(storage.has(`po.device.identity.v1.${b.id}`)).toBe(false);
  });

  it('refuses malformed host records', async () => {
    storage.set('po.hosts.v2', '[{"id":"../../escape"}]');
    await expect(loadHosts()).rejects.toThrow('invalid');
  });
});

describe('rescan cancellation', () => {
  it('does not retry or pair after a TLS trust refusal', async () => {
    const before = (await loadHosts())[0]!;
    const refused = Object.assign(new Error('Certificate pin mismatch'), { code: 'ERR_PO_LAN_TLS_TRUST' });
    auth.direct.mockClear().mockRejectedValueOnce(refused);
    await expect(rescan('qr', fetch)).rejects.toBe(refused);
    expect(auth.direct).toHaveBeenCalledOnce();
    expect(auth.pair).not.toHaveBeenCalled();
    expect((await loadHosts())[0]).toEqual(before);
  });

  it('wraps a plain TLS refusal without retrying or falling back to pairing', async () => {
    const refused = { code: 'ERR_PO_LAN_TLS_TRUST' };
    auth.direct.mockClear().mockRejectedValueOnce(refused);
    const pending = rescan('qr', fetch);
    await expect(pending).rejects.toBeInstanceOf(Error);
    await expect(pending).rejects.toMatchObject({ code: refused.code, cause: refused });
    expect(auth.direct).toHaveBeenCalledOnce();
    expect(auth.pair).not.toHaveBeenCalled();
  });
  it('does not fall back to pairing when reconnect is cancelled in flight', async () => {
    const controller = new AbortController();
    auth.direct.mockImplementationOnce(async () => {
      controller.abort();
      throw controller.signal.reason;
    });
    await expect(rescan('qr', fetch, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(auth.pair).not.toHaveBeenCalled();
  });

  it('does not persist or pair an already cancelled scan', async () => {
    const controller = new AbortController();
    controller.abort();
    vi.mocked(SecureStore.setItemAsync).mockClear();
    await expect(rescan('qr', fetch, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
    expect(auth.pair).not.toHaveBeenCalled();
  });

  it('still offers pairing after a non-cancellation device sign-in refusal', async () => {
    auth.direct.mockResolvedValueOnce(Response.json({ error: 'revoked' }, { status: 403 }));
    await expect(rescan('qr', fetch)).rejects.toThrow('pairing fallback');
    expect(auth.pair).toHaveBeenCalledOnce();
  });
});

describe('moving a computer to a new address', () => {
  it('saves a scanned LAN certificate only after the address proves the pinned host identity', async () => {
    const before = (await loadHosts())[0]!;
    auth.qrPin = 'A'.repeat(43);
    await rescan('qr', fetch);
    expect((await loadHosts())[0]).toEqual({ ...before, tlsCertificateSha256: auth.qrPin });
    auth.qrPin = 'B'.repeat(42) + 'A';
    auth.direct.mockRejectedValueOnce(Object.assign(new Error('wrong certificate'), { code: 'ERR_PO_LAN_TLS_TRUST' }));
    await expect(rescan('qr', fetch)).rejects.toThrow('wrong certificate');
    expect((await loadHosts())[0]!.tlsCertificateSha256).toBe('A'.repeat(43));
  });

  it('does not remove an existing certificate pin on rescan', async () => {
    auth.qrPin = 'A'.repeat(43);
    await rescan('qr', fetch);
    auth.qrPin = undefined;
    auth.direct.mockClear();
    await expect(rescan('qr', fetch)).rejects.toMatchObject({ code: 'ERR_PO_LAN_TLS_TRUST' });
    expect(auth.direct).not.toHaveBeenCalled();
    expect(auth.pair).not.toHaveBeenCalled();
    expect((await loadHosts())[0]!.tlsCertificateSha256).toBe('A'.repeat(43));
  });

  it('rejects malformed saved certificate pins instead of dropping the pin', async () => {
    const host = (await loadHosts())[0]!;
    storage.set('po.hosts.v2', JSON.stringify([{ ...host, tlsCertificateSha256: 'not-a-pin' }]));
    await expect(loadHosts()).rejects.toThrow('invalid');
  });

  it('keeps the saved address and keys when the new address and the fallback pairing both fail', async () => {
    const before = (await loadHosts())[0]!;
    auth.qrOrigin = 'https://moved.example.com';
    auth.direct.mockResolvedValueOnce(Response.json({ error: 'revoked' }, { status: 403 }));
    await expect(rescan('qr', fetch)).rejects.toThrow('pairing fallback');
    expect((await loadHosts())[0]).toEqual(before);
  });

  it('saves the new address only after it signs in as the same computer', async () => {
    const before = (await loadHosts())[0]!;
    auth.qrOrigin = 'https://moved.example.com';
    const session = await rescan('qr', fetch);
    expect(session).toMatchObject({ hostId: before.id, origin: 'https://moved.example.com' });
    expect((await loadHosts())[0]).toEqual({ ...before, origin: 'https://moved.example.com' });
    expect(auth.pair).not.toHaveBeenCalled();
  });

  it('disposes unused attempt keys and never retains preliminary trust after a keychain failure following 201', async () => {
    const prior = currentSession();
    const before = await loadHosts();
    const unused = await prepareRegistrationKeys();
    unused.dispose();
    expect(() => unused.take()).toThrow('disposed');
    const prepared = await prepareRegistrationKeys();
    expect(prepared.publicKey).not.toBe(unused.publicKey);
    sealed.mockImplementation(async (request) => {
      if (request.target !== '/api/remote/trusted-devices') return host(request);
      expect(JSON.parse(String(request.body))).toMatchObject({ identityPublicKey: prepared.publicKey });
      return Response.json(
        { trustedDeviceId: 'device-2', reconnectRequired: true, pairingId: 'session-1', pairedAt: 1000 },
        { status: 201 },
      );
    });
    vi.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error('keychain unavailable'));
    await expect(
      register({
        prepared,
        committed: true,
        http: { origin } as never,
        channels: {} as never,
        hostPublicKey: 'host-key',
        trust: { publicKey: 'signer', revision: 1 },
      }),
    ).rejects.toThrow('keychain unavailable');
    expect(() => prepared.take()).toThrow('disposed');
    expect(await loadHosts()).toEqual(before);
    expect(currentSession()).toBe(prior);
  });

  it('re-pairing the same computer keeps its id, name and account fields', async () => {
    const before = (await loadHosts())[0]!;
    await renameHost(before.id, 'Studio Mac');
    await observeHostMetadata(before.id, { network: { hostId: 'federation-host', enrollmentGeneration: 2 } });
    sealed.mockImplementation(async (request) =>
      request.target === '/api/remote/trusted-devices' ? Response.json({ trustedDeviceId: 'device-2' }) : host(request),
    );
    await register({
      http: { origin: 'https://moved.example.com', clear: vi.fn(), cookie: () => 'cookie' } as never,
      channels: {} as never,
      hostPublicKey: 'host-key',
      trust: { publicKey: 'signer', revision: 3 },
      tlsCertificateSha256: 'A'.repeat(43),
    });
    const after = (await loadHosts())[0]!;
    expect(after).toEqual({
      id: before.id,
      origin: 'https://moved.example.com',
      tlsCertificateSha256: 'A'.repeat(43),
      trustedDeviceId: 'device-2',
      label: 'iPhone',
      signer: { publicKey: 'signer', revision: 3 },
      displayName: 'Studio Mac',
      displayNameEdited: true,
      federationHostId: 'federation-host',
      enrollmentGeneration: 2,
    });
    expect(storage.has(`po.device.identity.v1.${before.id}`)).toBe(true);
  });
});

describe('private relay hosts', () => {
  const relay = { route: '/api/private-relay/team/host-1', capability: 'R'.repeat(43) };
  const pairViaRelay = async () => {
    sealed.mockImplementation(async (request) =>
      request.target === '/api/remote/trusted-devices' ? Response.json({ trustedDeviceId: 'device-r' }) : host(request),
    );
    await register({
      http: { origin: 'https://cloud.example.com', clear: vi.fn(), cookie: () => 'cookie' } as never,
      channels: {} as never,
      hostPublicKey: 'host-key',
      trust: { publicKey: 'signer', revision: 1 },
      relay,
    });
    return (await loadHosts())[0]!;
  };

  it('saves the route on the host and the capability only in its own keychain item', async () => {
    const saved = await pairViaRelay();
    expect(saved).toMatchObject({ origin: 'https://cloud.example.com', relayRoute: relay.route });
    expect(saved.tlsCertificateSha256).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain(relay.capability);
    expect(storage.get(`po.host.relay.${saved.id}`)).toBe(relay.capability);
    expect(storage.get('po.hosts.v2')).not.toContain(relay.capability);
    await expect(loadRelayCapability(saved.id)).resolves.toBe(relay.capability);
  });

  it('refuses a missing or malformed saved capability and a saved route with a LAN pin', async () => {
    const saved = await pairViaRelay();
    storage.set(`po.host.relay.${saved.id}`, 'short');
    await expect(loadRelayCapability(saved.id)).rejects.toThrow('Pair it again');
    storage.set('po.hosts.v2', JSON.stringify([{ ...saved, tlsCertificateSha256: 'A'.repeat(43) }]));
    await expect(loadHosts()).rejects.toThrow('invalid');
  });

  it('never selects a relay host by its shared Cloud origin', async () => {
    await pairViaRelay();
    auth.direct.mockClear();
    await expect(reconnect('https://cloud.example.com', fetch)).rejects.toThrow('never by origin');
    expect(auth.direct).not.toHaveBeenCalled();
  });

  it('does not retry a refused relay identity', async () => {
    const saved = await pairViaRelay();
    auth.direct
      .mockReset()
      .mockRejectedValue(Object.assign(new Error('relay host identity refused'), { code: 'ERR_PO_RELAY_TRUST' }));
    await expect(reconnect(saved.origin, fetch, { hostId: saved.id })).rejects.toThrow('identity refused');
    expect(auth.direct).toHaveBeenCalledTimes(1);
  });

  it('switches a public host to a private relay only after the relay proves the same signer', async () => {
    const before = (await loadHosts())[0]!;
    auth.qrRelay = relay;
    auth.qrOrigin = 'https://cloud.example.com';
    await rescan('qr', fetch);
    const after = (await loadHosts())[0]!;
    expect(after).toMatchObject({ id: before.id, trustedDeviceId: before.trustedDeviceId, relayRoute: relay.route });
    expect(after.signer.publicKey).toBe(before.signer.publicKey);
    expect(storage.get(`po.host.relay.${before.id}`)).toBe(relay.capability);
    expect(auth.pair).not.toHaveBeenCalled();
  });

  it('keeps the saved route and never re-pairs when a cross-route rescan is refused', async () => {
    const before = (await loadHosts())[0]!;
    auth.qrRelay = relay;
    auth.qrOrigin = 'https://cloud.example.com';
    auth.direct.mockClear();
    auth.direct.mockRejectedValue(Object.assign(new Error('refused'), { code: 'ERR_PO_RELAY_TRUST' }));
    await expect(rescan('qr', fetch)).rejects.toThrow('refused');
    expect(auth.pair).not.toHaveBeenCalled();
    expect((await loadHosts())[0]).toEqual(before);
    expect(storage.has(`po.host.relay.${before.id}`)).toBe(false);
  });

  it('switches a relay host back to a public route and drops its capability', async () => {
    const saved = await pairViaRelay();
    auth.qrRelay = undefined;
    auth.qrOrigin = 'https://new.example.com';
    await rescan('qr', fetch);
    const after = (await loadHosts())[0]!;
    expect(after.relayRoute).toBeUndefined();
    expect(after).toMatchObject({ id: saved.id, origin: 'https://new.example.com' });
    expect(storage.has(`po.host.relay.${saved.id}`)).toBe(false);
  });

  it('moves a relay host to a new route only after the new route signs in as the same computer', async () => {
    const saved = await pairViaRelay();
    auth.qrRelay = { route: '/api/private-relay/team/host-2', capability: 'S'.repeat(43) };
    auth.qrOrigin = 'https://cloud.example.com';
    await rescan('qr', fetch);
    expect((await loadHosts())[0]).toEqual({ ...saved, relayRoute: auth.qrRelay.route });
    expect(storage.get(`po.host.relay.${saved.id}`)).toBe('S'.repeat(43));
  });

  it('keeps the old session, record and capability when saving a switched route fails', async () => {
    const saved = await pairViaRelay();
    const old = await reconnect(saved.origin, fetch, { hostId: saved.id });
    auth.qrRelay = { route: '/api/private-relay/team/host-2', capability: 'S'.repeat(43) };
    auth.qrOrigin = 'https://cloud.example.com';
    const write = vi.mocked(SecureStore.setItemAsync).getMockImplementation()!;
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value, options) => {
      if (key === 'po.hosts.v2') throw new Error('disk full');
      return write(key, value, options);
    });
    await expect(rescan('qr', fetch)).rejects.toThrow('disk full');
    expect(currentSession(saved.id)).toBe(old);
    expect((await loadHosts())[0]).toEqual(saved);
    expect(storage.get(`po.host.relay.${saved.id}`)).toBe(relay.capability);
  });

  it('reports both storage failures when restoring a switched relay capability fails', async () => {
    const saved = await pairViaRelay();
    const old = await reconnect(saved.origin, fetch, { hostId: saved.id });
    auth.qrRelay = { route: '/api/private-relay/team/host-2', capability: 'S'.repeat(43) };
    auth.qrOrigin = 'https://cloud.example.com';
    const primary = new Error('disk full');
    const rollback = 'keychain unavailable';
    const write = vi.mocked(SecureStore.setItemAsync).getMockImplementation()!;
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value, options) => {
      if (key === 'po.hosts.v2') throw primary;
      if (key === `po.host.relay.${saved.id}` && value === relay.capability) return Promise.reject(rollback);
      return write(key, value, options);
    });
    const pending = rescan('qr', fetch);
    await expect(pending).rejects.toBeInstanceOf(AggregateError);
    await expect(pending).rejects.toMatchObject({
      cause: primary,
      errors: [primary, expect.objectContaining({ cause: rollback })],
    });
    expect(currentSession(saved.id)).toBe(old);
    expect((await loadHosts())[0]).toEqual(saved);
  });

  it('forgets the capability with the host', async () => {
    const saved = await pairViaRelay();
    await forgetHost(saved.id, false);
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(`po.host.relay.${saved.id}`, expect.anything());
  });
});

describe('computer display names', () => {
  it('names a Po Cloud computer by its own label, not the shared Cloud address', () => {
    const cloud = { kind: 'cloud', origin: 'https://po.example.com', label: 'Studio Mac' };
    expect(hostDisplayName(cloud as never)).toBe('Studio Mac');
    expect(hostDisplayName({ ...cloud, displayName: 'Desk' } as never)).toBe('Desk');
  });
  it('keeps phone labels separate and persists rename and federation mapping', async () => {
    const record = (await loadHosts())[0]!;
    expect(hostDisplayName(record)).toBe('po.example.com');
    await observeHostMetadata(record.id, { displayName: 'Studio Mac', network: { hostId: 'federation-host' } });
    expect(await loadHost(record.id)).toMatchObject({
      label: 'iPhone',
      displayName: 'Studio Mac',
      federationHostId: 'federation-host',
    });
    await renameHost(record.id, 'My computer');
    await observeHostMetadata(record.id, { displayName: 'Other name' });
    expect(await loadHost(record.id)).toMatchObject({ label: 'iPhone', displayName: 'My computer' });
  });
  it('stores the hub enrollment generation and ignores invalid ones', async () => {
    const record = (await loadHosts())[0]!;
    await observeHostMetadata(record.id, { network: { hostId: 'federation-host', enrollmentGeneration: 2 } });
    expect((await loadHost(record.id))?.enrollmentGeneration).toBe(2);
    for (const enrollmentGeneration of [0, -1, 1.5, '3'])
      await observeHostMetadata(record.id, { network: { hostId: 'federation-host', enrollmentGeneration } });
    expect((await loadHost(record.id))?.enrollmentGeneration).toBe(2);
  });
  it.each(['', ' ', ' padded ', 'a'.repeat(65), 'bad\nname', 'bad\u202ename'])(
    'rejects an invalid rename %j',
    async (name) => {
      const record = (await loadHosts())[0]!;
      await expect(renameHost(record.id, name)).rejects.toThrow('1 to 64');
      expect((await loadHost(record.id))?.displayName).toBeUndefined();
    },
  );
  it('sanitizes self-reported display names', async () => {
    const record = (await loadHosts())[0]!;
    await observeHostMetadata(record.id, { displayName: '  Studio\u0000 Mac  ' });
    expect((await loadHost(record.id))?.displayName).toBe('Studio Mac');
  });
});
