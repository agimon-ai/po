import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AsyncContext, HostCrypto } from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform, NodePlatformLive, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import {
  createDevProxyStoreAsync,
  createRemoteAccessStoreAsync,
  createRemoteRuntime,
  defaultRemoteStateDir,
} from '@agimon-ai/po-remote';
import { attestationBytes } from '@agimon-ai/po-web-security';
import { createSealedTransport } from '@agimon-ai/po-web-security/browser';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { createRemoteHttp, createSealedHttp } from '../src/adapters/remoteHttp';
import { currentSession, loadHosts } from '../src/services/deviceTrust';
import { pairDevice } from '../src/services/pairing';

const store = vi.hoisted(() => new Map<string, string>());
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('react-native-quick-crypto', () => ({ createHash }));
vi.mock('../src/services/hostSnapshots', () => ({ hostSnapshots: {} }));
vi.mock('../src/services/accountClient', () => ({
  selectedIdentityIssuer: () => undefined,
  loadLocalAccount: () => undefined,
}));
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  canUseBiometricAuthentication: () => true,
  getItemAsync: async (name: string) => store.get(name) ?? null,
  deleteItemAsync: async (name: string) => {
    store.delete(name);
  },
  setItemAsync: async (name: string, value: string) => {
    if (name === 'po.hosts.v2' && failSave) throw new Error('Storage unavailable');
    store.set(name, value);
  },
}));
let failSave = false;

const origin = 'https://remote.example.com';

// Route the native fetch calls to the real tunnel listener without changing Host or Origin.
function loopback(port: number): typeof fetch {
  return async (input, init) => {
    if (typeof input !== 'string') throw new Error('Expected the native adapter to supply a URL string.');
    const url = new URL(input);
    expect(url.origin).toBe(origin);
    return new Promise<Response>((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          method: init?.method,
          path: url.pathname + url.search,
          headers: { ...Object.fromEntries(new Headers(init?.headers)), host: url.host },
          signal: init?.signal ?? undefined,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('error', reject);
          res.on('end', () => {
            const headers = new Headers();
            for (const [name, value] of Object.entries(res.headers)) {
              if (value !== undefined) headers.set(name, String(value));
            }
            resolve(
              new Response(res.statusCode === 204 ? null : Buffer.concat(chunks), { status: res.statusCode, headers }),
            );
          });
        },
      );
      req.on('error', reject);
      req.end(init?.body);
    });
  };
}

function key() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    proof: (fields: string[], tag = 'po/device-register/v1') =>
      sign('sha256', attestationBytes(tag, fields), {
        key: pair.privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url'),
  };
}

async function host() {
  const signer = key();
  const homeDirectory = mkdtempSync(join(tmpdir(), 'po-native-enrollment-'));
  const forward = vi.fn(async () => Response.json({}));
  const platform = createNodePlatform();
  const { path } = platform;
  const hostFiles = platform.env(homeDirectory);
  const stateDir = defaultRemoteStateDir(path, homeDirectory, {});
  const runtime = createRemoteRuntime({
    path,
    devProxyStore: await createDevProxyStoreAsync(hostFiles, { path, stateDir }, BACKGROUND_CONTEXT),
    remoteAccessStore: await createRemoteAccessStoreAsync(
      hostFiles,
      { path, stateDir, hostProcess: platform.hostProcess },
      BACKGROUND_CONTEXT,
    ),
    hostCrypto: Effect.runSync(Effect.provide(HostCrypto, NodePlatformLive)),
    asyncContext: Effect.runSync(Effect.provide(AsyncContext, NodePlatformLive)),
    webSecurityCrypto: NodeWebSecurityCryptoLive,
    createRemoteServer: (onRequest, tls) =>
      tls === undefined ? createServer(onRequest) : createHttpsServer(tls, onRequest),
    homeDirectory,
    registrationToken: 'test-registration',
    forward,
    bundleTrust: () => ({ publicKey: signer.publicKey, revision: 1 }),
    attestHost: (fields) => signer.proof([...fields], 'po/host-channel-key/v1'),
    onNotice: () => undefined,
    acceptProtocol: () => false,
    launchTunnel: async ({ acceptOrigin }) => {
      acceptOrigin?.(origin);
      return { ok: true, publicOrigin: origin, stop: async () => undefined };
    },
  });
  return { runtime, homeDirectory, forward };
}
it.each([false, true])('limits only committed phones to sealed enrollment (commitment: %s)', async (committed) => {
  const { runtime, homeDirectory, forward } = await host();
  try {
    const { remote } = runtime;
    await remote.enable();
    const invitation = remote.mintPairing()!;
    const http = createRemoteHttp(origin, loopback(remote.tunnelPort()!));
    const identity = key();
    const biometric = key();
    const clientCommitment = createHash('sha256')
      .update('po-pairing-commitment-v1\0' + identity.publicKey)
      .digest('base64url');
    const claim = await http.direct('/api/remote/pair', {
      code: invitation.code,
      ...(committed ? { clientCommitment } : {}),
    });
    expect(claim.status).toBe(202);
    const { requestId } = await claim.json();
    const pending = remote.state(undefined, true).pending;
    expect(JSON.stringify(pending)).not.toContain(requestId);
    const ref = pending[0]?.approvalRef;
    expect(ref).toMatch(/^pair_tunnel_/u);
    const local = (route: string, method = 'GET') =>
      runtime.fetchLocal(
        new Request('http://po.local/api/remote/' + route, {
          method,
          headers: { 'x-po-csrf': '1' },
        }),
      );
    const summary = await local('pairing/requests/' + ref);
    expect(await summary.json()).toMatchObject({ request: { approvalRef: ref, commitmentBound: committed } });
    expect((await local('relay/pairing/' + ref + '/approve', 'POST')).status).toBe(404);
    expect((await local('tunnel/pairing/' + ref + '/approve', 'POST')).status).toBe(200);
    expect((await http.direct('/api/remote/pair/status?request=' + ref)).status).toBe(404);
    expect((await http.direct('/api/remote/pair/status?request=' + requestId)).status).toBe(200);
    const hostKey = remote.channelPublicKey()!;
    const channel = createSealedTransport();
    const clientPublicKey = await channel.connect(hostKey);
    const open = (scope: string) => http.direct('/api/remote/channel', { scope, clientPublicKey });
    if (committed) {
      for (const scope of ['session', 'protocol']) expect((await open(scope)).status).toBe(403);
    }
    expect((await open('http')).ok).toBe(true);
    const sealed = createSealedHttp(http, channel);
    const state = await sealed({ method: 'GET', target: '/api/remote' });
    expect(state.status).toBe(200);
    if (!committed) {
      expect(await state.json()).toMatchObject({ state: { devices: [expect.objectContaining({ self: true })] } });
      expect((await sealed({ method: 'GET', target: '/api/workspaces' })).status).toBe(200);
      expect(forward).toHaveBeenCalledOnce();
      return;
    }
    const device = {
      id: expect.any(String),
      self: true,
      trustKind: 'pairing-enrollment',
      createdAt: expect.any(Number),
    };
    const body = await state.json();
    expect(body).toEqual({ state: { devices: [device] } });
    expect((await sealed({ method: 'GET', target: '/api/workspaces' })).status).toBe(403);
    expect(forward).not.toHaveBeenCalled();
    const fields = [origin, hostKey, body.state.devices[0].id, identity.publicKey, biometric.publicKey, 'ios'];
    const registered = await sealed({
      method: 'POST',
      target: '/api/remote/trusted-devices',
      headers: [['content-type', 'application/json']],
      body: JSON.stringify({
        label: 'Phone',
        platform: 'ios',
        identityPublicKey: identity.publicKey,
        stepUpPublicKey: biometric.publicKey,
        identityProof: identity.proof(fields),
        stepUpProof: biometric.proof(fields),
      }),
    });
    expect(registered.status).toBe(201);
    const registration = await registered.json();
    expect(registration).toMatchObject({ trustedDeviceId: expect.any(String), reconnectRequired: true });
    await expect(sealed({ method: 'GET', target: '/api/remote' })).rejects.toMatchObject({ status: 401 });
    expect((await open('http')).status).toBe(401);

    const fresh = createRemoteHttp(origin, loopback(remote.tunnelPort()!));
    const { trustedDeviceId } = registration;
    const begun = await fresh.direct('/api/remote/device-auth/challenge', {
      trustedDeviceId,
      nonce: Buffer.alloc(32, 1).toString('base64url'),
    });
    expect(begun.status).toBe(200);
    const { challengeId, challenge, hostPublicKey } = await begun.json();
    expect(hostPublicKey).toBe(hostKey);
    const nextHttp = createSealedTransport();
    const channels = {
      session: await createSealedTransport().connect(hostKey),
      protocol: await createSealedTransport().connect(hostKey),
      http: await nextHttp.connect(hostKey),
    };
    if (!channels.session || !channels.protocol || !channels.http) throw new Error('Missing channel key.');
    const signature = identity.proof(
      [origin, challenge, hostKey, trustedDeviceId, channels.session, channels.protocol, channels.http],
      'po/device-auth/v1',
    );
    const signedIn = await fresh.direct('/api/remote/device-auth/authenticate', {
      challengeId,
      trustedDeviceId,
      signature,
      channels,
    });
    expect(signedIn.status).toBe(200);
    const signed = createSealedHttp(fresh, nextHttp);
    const confirm = (id: string) =>
      signed({
        method: 'POST',
        target: '/api/remote/trusted-devices/confirm',
        headers: [['content-type', 'application/json']],
        body: JSON.stringify({ trustedDeviceId: id }),
      });
    expect((await confirm(crypto.randomUUID())).status).toBe(403);
    expect((await confirm(trustedDeviceId)).ok).toBe(true);
    expect((await signed({ method: 'GET', target: '/api/workspaces' })).status).toBe(200);
  } finally {
    await runtime.close();
    rmSync(homeDirectory, { recursive: true, force: true });
  }
});

it.each([true, false])(
  'native committed enrollment gates signed reconnect on saving the host (save fails: %s)',
  async (failure) => {
    failSave = failure;
    store.clear();
    store.set('po.hosts.v2', '[]');
    const { runtime, homeDirectory } = await host();
    try {
      const { remote } = runtime;
      await remote.enable();
      const invitation = remote.mintPairing()!;
      const send = loopback(remote.tunnelPort()!);
      const paths: string[] = [];
      let ref = '';
      const local = (path: string, method = 'GET') =>
        runtime.fetchLocal(
          new Request('http://po.local/api/remote/' + path, { method, headers: { 'x-po-csrf': '1' } }),
        );
      const previous = currentSession();
      const pairing = pairDevice(invitation.pairUrl, async (input, init) => {
        const path = new URL(input instanceof Request ? input.url : input).pathname;
        paths.push(path);
        const response = await send(input, init);
        if (path === '/api/remote/pair') {
          ref = remote.state(undefined, true).pending[0]!.approvalRef!;
          expect((await local('tunnel/pairing/' + ref + '/approve', 'POST')).status).toBe(200);
        }
        return response;
      });
      if (failure) {
        await expect(pairing).rejects.toThrow('Storage unavailable');
        expect(await loadHosts()).toEqual([]);
        expect(currentSession()).toBe(previous);
        expect(paths).not.toContain('/api/remote/device-auth/challenge');
      } else {
        const paired = await pairing;
        expect(await loadHosts()).toMatchObject([{ trustedDeviceId: paired.trustedDeviceId }]);
        expect(paths).toContain('/api/remote/device-auth/authenticate');
        const signed = currentSession()!;
        expect(signed.channels).toBe(paired.channels);
        expect((await signed.sealed({ method: 'GET', target: '/api/workspaces' })).status).toBe(200);
      }
      expect(paths.filter((path) => path === '/api/remote/channel')).toHaveLength(1);
      expect(remote.state(undefined, true).correlations?.at(-1)).toMatchObject({
        approvalRef: ref,
        stage: failure ? 'key_registered' : 'phone_confirmed',
      });
    } finally {
      await runtime.close();
      rmSync(homeDirectory, { recursive: true, force: true });
    }
  },
);
