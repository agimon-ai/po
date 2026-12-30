vi.mock('expo-file-system', () => ({
  File: class {
    exists = false;
  },
  Directory: class {
    exists = false;
  },
  Paths: { document: '/documents' },
}));
import { createSign, generateKeyPairSync } from 'node:crypto';

import { NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { attestationBytes, SEALED_HTTP_REPLAY_WINDOW } from '@agimon-ai/po-web-security/browser';
import { createHostHandshake } from '@agimon-ai/po-web-security/node';
import * as SecureStore from 'expo-secure-store';
import { afterEach, expect, it, vi } from 'vitest';

import { api } from '../../../default/po-prompt/generated/client.native';
import type { NativeSocket } from '../src/adapters/remoteSocket';
import '../src/services/apiTransport';
import { createConnection } from '../src/services/connection';
import { reconnect } from '../src/services/deviceTrust';

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'when-unlocked-this-device-only',
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

// No socket events: this regression joins the real HTTP paths, not the protocol handshake.
class Socket implements NativeSocket {
  binaryType = '';
  bufferedAmount = 0;
  onopen = null;
  onmessage = null;
  onclose = null;
  onerror = null;
  send() {}
  close() {}
}

afterEach(() => vi.restoreAllMocks());

it('shares one retained exchange queue between shell and generated extension requests after sign-in cancellation', async () => {
  const origin = 'https://po.example.com';
  const host = createHostHandshake(NodeWebSecurityCryptoLive);
  const signer = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const signerPublicKey = signer.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const identity = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const hostId = crypto.randomUUID();
  const stored = new Map<string, string>([
    [
      'po.hosts.v2',
      JSON.stringify([
        {
          id: hostId,
          origin,
          trustedDeviceId: 'device',
          label: 'iPhone',
          signer: { publicKey: signerPublicKey, revision: 1 },
        },
      ]),
    ],
    [
      `po.device.identity.v1.${hostId}`,
      JSON.stringify({
        publicKey: 'identity',
        privateKey: identity.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
      }),
    ],
  ]);
  vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => stored.get(key) ?? null);
  vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
    stored.set(key, value);
  });
  const deadline = new AbortController();
  const caller = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  let server: ReturnType<typeof host.accept>;
  const targets: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let failNext = false;
  const fetcher = vi.fn(async (input: unknown, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    const path = String(input).slice(origin.length);
    if (typeof init?.body !== 'string') throw new Error('Expected JSON request text.');
    const body = JSON.parse(init.body);
    if (path.endsWith('/challenge')) {
      const attestation = createSign('SHA256')
        .update(attestationBytes('po/host-channel-key/v1', [origin, host.publicKey, body.nonce]))
        .sign({ key: signer.privateKey, dsaEncoding: 'ieee-p1363' })
        .toString('base64url');
      return Response.json({ challengeId: 'c', challenge: 'challenge', hostPublicKey: host.publicKey, attestation });
    }
    if (path.endsWith('/authenticate')) {
      server = host.accept(body.channels.http, { replayWindow: SEALED_HTTP_REPLAY_WINDOW });
      expect(server).toBeDefined();
      return Response.json({}, { headers: { 'set-cookie': '__Host-po_device=live; Path=/; Secure; HttpOnly' } });
    }
    expect(path).toBe('/api/remote/request');
    expect(new Headers(init?.headers).get('cookie')).toBe('__Host-po_device=live');
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      // Delay the first request so the concurrent second envelope overtakes it at the relay.
      if (targets.length === 0 && inFlight === 1) await new Promise((resolve) => setTimeout(resolve, 30));
      if (failNext) {
        failNext = false;
        throw new Error('relay dropped');
      }
      const opened = server!.open(body);
      if (!opened.ok) throw new Error(opened.failure);
      const request = JSON.parse(new TextDecoder().decode(opened.plaintext));
      targets.push(request.target);
      const sealed = server!.seal(
        new TextEncoder().encode(
          JSON.stringify({
            v: 1,
            status: 200,
            headers: [['content-type', 'application/json']],
            body: Buffer.from(JSON.stringify({ prompts: [], target: request.target })).toString('base64'),
          }),
        ),
      );
      if (!sealed.ok) throw new Error(sealed.failure);
      return Response.json(sealed.envelope);
    } finally {
      inFlight -= 1;
    }
  });
  const session = await reconnect(origin, fetcher, { signal: caller.signal });
  deadline.abort();
  caller.abort();
  const connection = createConnection({
    http: session.http,
    channels: session.channels,
    sealed: session.sealed,
    Socket,
    onSessions() {},
    onWorkspaces() {},
    onNotice() {},
    onChannel() {},
    onThreadFrame() {},
    onReconnectNeeded() {},
  });
  try {
    const [shell, extension] = await Promise.allSettled([
      connection.request({ method: 'GET', target: '/api/compositions' }),
      api.host.list(),
    ]);
    expect(shell.status).toBe('fulfilled');
    expect(extension.status).toBe('fulfilled');
    if (extension.status === 'fulfilled') expect(extension.value.ok).toBe(true);
    expect(connection.request).toBe(session.sealed);
    expect(maxInFlight).toBe(2);
    expect(targets).toEqual(['/api/plugins/prompts/prompts', '/api/compositions']);
    failNext = true;
    await expect(connection.request({ method: 'GET', target: '/api/failure' })).rejects.toThrow('relay dropped');
    expect((await api.host.list()).ok).toBe(true);
  } finally {
    connection.close();
    for (const channel of Object.values(session.channels)) channel.reset();
    session.http.clear();
  }
});
