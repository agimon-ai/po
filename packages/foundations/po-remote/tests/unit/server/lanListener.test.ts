import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign, X509Certificate, createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform, NodeExecutionEnv, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { attestationBytes } from '@agimon-ai/po-web-security';
import { createClientHandshake as rawCreateClientHandshake } from '@agimon-ai/po-web-security/node';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';

import { DEVICE_AUTH_TAG, DEVICE_REGISTER_TAG } from '../../../src/exports/remoteContract';
import { deviceAuthFields, deviceRegisterFields } from '../../../src/services/deviceTrust';
import { createDevProxyStoreAsync } from '../../../src/services/devProxyStore';
import { lanOrigin, prepareLanTls } from '../../../src/services/lanTls';
import { createRemoteAccessStoreAsync, defaultRemoteStateDir } from '../../../src/services/remoteAccessStore';
import {
  createRemoteRuntime,
  type RemoteRuntime,
  type RemoteRuntimeOptions,
} from '../../../src/services/remoteRuntime';
import { asyncContext, hostCrypto } from '../hostCrypto';

const hostPath = createNodePlatform().path;
const createClientHandshake = () => rawCreateClientHandshake(NodeWebSecurityCryptoLive);

/**
 * The private-network listener over real TLS. Clients trust the test certificate through `ca`, exactly as a
 * phone trusts the pinned one; nothing here turns certificate verification off.
 */
const trust = { publicKey: Buffer.alloc(32, 7).toString('base64url'), revision: 1 };
const PUBLIC_ORIGIN = 'https://remote.example.com';
const homes: string[] = [];
const runtimes: RemoteRuntime[] = [];
let directory: string;
let lanCertificate: { cert: string; key: string };
let wideCertificate: { cert: string; key: string };
let otherCertificate: { cert: string; key: string };
const WIDE_ADDRESSES = ['10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.20.3', '127.0.0.1'];

function makeCertificate(name: string, addresses: readonly string[]): { cert: string; key: string } {
  const keyFile = path.join(directory, `${name}.key`);
  const certFile = path.join(directory, `${name}.crt`);
  const made = spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-keyout',
      keyFile,
      '-out',
      certFile,
      '-days',
      '2',
      '-subj',
      '/CN=po-lan-test',
      '-addext',
      `subjectAltName=${addresses.map((address) => `IP:${address}`).join(',')}`,
    ],
    { encoding: 'utf8' },
  );
  if (made.status !== 0) throw new Error(`openssl could not make the test certificate: ${made.stderr}`);
  return { cert: fs.readFileSync(certFile, 'utf8'), key: fs.readFileSync(keyFile, 'utf8') };
}

const pinOf = (cert: string): string => createHash('sha256').update(new X509Certificate(cert).raw).digest('base64url');

beforeAll(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-lan-certs-'));
  lanCertificate = makeCertificate('lan', ['127.0.0.1']);
  wideCertificate = makeCertificate('wide', WIDE_ADDRESSES);
  otherCertificate = makeCertificate('other', ['10.9.9.9']);
});

afterAll(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((control) => control.close()));
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

async function runtime(overrides: Partial<RemoteRuntimeOptions> = {}) {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-lan-test-'));
  homes.push(homeDirectory);
  const forward = vi.fn(async (request: Request) =>
    Response.json({
      locality: request.headers.get('x-po-api-caller-locality'),
      device: request.headers.get('x-po-api-caller-device-id'),
      stepUp: request.headers.get('x-po-api-caller-step-up'),
    }),
  );
  const launchTunnel = vi.fn<NonNullable<RemoteRuntimeOptions['launchTunnel']>>(async () => {
    throw new Error('A tunnel must never start beside the local network listener.');
  });
  const attested: string[][] = [];
  const acceptProtocol = vi.fn<RemoteRuntimeOptions['acceptProtocol']>((_pathname, link) => {
    link.onMessage((message) => link.send(message));
    return true;
  });
  const stateDir = defaultRemoteStateDir(hostPath, homeDirectory);
  const env = new NodeExecutionEnv({ cwd: homeDirectory });
  const control = createRemoteRuntime({
    asyncContext,
    hostCrypto,
    webSecurityCrypto: NodeWebSecurityCryptoLive,
    path: hostPath,
    remoteAccessStore: await createRemoteAccessStoreAsync(env, { path: hostPath, stateDir }, BACKGROUND_CONTEXT),
    devProxyStore: await createDevProxyStoreAsync(env, { path: hostPath, stateDir }, BACKGROUND_CONTEXT),
    createRemoteServer: (onRequest, tls) =>
      tls === undefined ? createServer(onRequest) : createHttpsServer(tls, onRequest),
    createWebSocketServer: (options) => new WebSocketServer(options),
    homeDirectory,
    registrationToken: 'isolated-registration-token',
    bundleTrust: () => trust,
    attestHost: (fields) => {
      attested.push([...fields]);
      return 'attestation';
    },
    onNotice: () => undefined,
    forward,
    acceptProtocol,
    launchTunnel,
    lanTls: { address: '127.0.0.1', ...lanCertificate },
    ...overrides,
  });
  runtimes.push(control);
  return { control, forward, launchTunnel, attested, acceptProtocol };
}

interface LanInit {
  method?: string;
  body?: unknown;
  cookie?: string;
  headers?: Record<string, string>;
  /** Defaults to the origin the listener is configured with. `false` sends none. */
  origin?: string | false;
  /** Whether the client trusts the listener's certificate. Default yes. */
  trusted?: boolean;
}

function lan(port: number, route: string, init: LanInit = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const method = init.method ?? 'GET';
    const payload = init.body === undefined ? undefined : JSON.stringify(init.body);
    const request = httpsRequest(
      {
        host: '127.0.0.1',
        port,
        path: route,
        method,
        // An IP has no server name. Without this Node would verify the certificate against a Host header
        // the test overrides; the certificate is still checked against the address connected to.
        servername: '',
        ...(init.trusted === false ? {} : { ca: lanCertificate.cert }),
        headers: {
          ...(init.cookie === undefined ? {} : { cookie: init.cookie }),
          ...(method === 'GET' || method === 'HEAD'
            ? {}
            : {
                'content-type': 'application/json',
                ...(init.origin === false ? {} : { origin: init.origin ?? `https://127.0.0.1:${String(port)}` }),
              }),
          ...init.headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        response.on('error', reject);
        response.on('end', () => {
          const headers = new Headers();
          for (const [name, value] of Object.entries(response.headers))
            if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
          resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers }));
        });
      },
    );
    request.on('error', reject);
    request.end(payload);
  });
}

async function pairOverLan(control: RemoteRuntime) {
  const port = control.remote.tunnelPort()!;
  const minted = control.remote.mintPairing()!;
  const claimed = await lan(port, '/api/remote/pair', { method: 'POST', body: { code: minted.code } });
  const { requestId } = (await claimed.json()) as { requestId: string };
  expect(control.remote.approve(requestId)).toBe('approved');
  const redeemed = await lan(port, `/api/remote/pair/status?request=${requestId}`);
  const approval = (await redeemed.json()) as { status: string; hostPublicKey: string };
  expect(approval.status).toBe('approved');
  return { port, approval, cookie: redeemed.headers.get('set-cookie')!.split(';')[0]! };
}

describe('private-network listener', () => {
  it('serves real HTTPS on the configured address and publishes no public origin or tunnel', async () => {
    const { control, launchTunnel } = await runtime();
    expect(await control.remote.enable()).toEqual({ ok: true });
    const port = control.remote.tunnelPort()!;
    expect(control.remote.lanOrigin()).toBe(`https://127.0.0.1:${String(port)}`);
    expect(control.remote.publicOrigin()).toBeUndefined();
    expect(control.remote.state().publicUrl).toBeUndefined();
    expect(control.remote.state().status).toBe('on');
    expect(control.tunnelIntent()).toBeUndefined();
    // No public name means no passkey relying party, and no public file link can be made.
    expect(control.remote.passkeys().support()).toMatchObject({ supported: false });
    // Even a stored named tunnel cannot bring cloudflared up beside it.
    expect(await control.restoreTunnel({ hostname: 'remote.example.com' })).toMatchObject({ ok: false });
    expect(launchTunnel).not.toHaveBeenCalled();
    // A client that does not hold the certificate is refused by TLS itself.
    await expect(lan(port, '/api/remote/pair/status?request=x', { trusted: false })).rejects.toThrow(
      /self.signed|unable to verify/iu,
    );
    // Plain HTTP on the same port reaches nothing.
    await expect(
      new Promise((resolve, reject) => {
        const request = httpRequest({ host: '127.0.0.1', port, path: '/api/remote/pair/status?request=x' }, resolve);
        request.on('error', reject);
        request.end();
      }),
    ).rejects.toThrow();
    const reached = await lan(port, '/api/remote/pair/status?request=x');
    expect(reached.status).toBe(404);
    // The pairing handler's own answer, not the route list's.
    expect(await reached.json()).toEqual({ error: 'No such pairing request.' });
    await control.remote.disable();
    expect(control.remote.lanOrigin()).toBeUndefined();
    await expect(lan(port, '/api/remote/pair/status?request=x')).rejects.toThrow();
  });

  it('carries the served certificate pin in the pairing QR, and a tunnel never does', async () => {
    const { control } = await runtime();
    await control.remote.enable();
    const minted = control.remote.mintPairing()!;
    const url = new URL(minted.pairUrl);
    expect(url.origin).toBe(control.remote.lanOrigin());
    expect(url.pathname).toBe('/pair');
    const fragment = new URLSearchParams(url.hash.slice(1));
    expect(fragment.getAll('p')).toEqual([pinOf(lanCertificate.cert)]);
    expect(fragment.get('p')).toHaveLength(43);
    for (const key of ['c', 'k', 's', 'r']) expect(fragment.getAll(key)).toHaveLength(1);

    const tunnelled = await runtime({
      lanTls: undefined,
      launchTunnel: async ({ acceptOrigin }) => {
        acceptOrigin?.(PUBLIC_ORIGIN);
        return { ok: true, publicOrigin: PUBLIC_ORIGIN, stop: async () => undefined };
      },
    });
    await tunnelled.control.remote.enable();
    expect(tunnelled.control.remote.lanOrigin()).toBeUndefined();
    expect(new URLSearchParams(new URL(tunnelled.control.remote.mintPairing()!.pairUrl).hash.slice(1)).has('p')).toBe(
      false,
    );
  });

  it('answers exactly the Native routes and refuses everything else before any other rule runs', async () => {
    const { control, forward } = await runtime();
    await control.remote.enable();
    const port = control.remote.tunnelPort()!;
    const code = control.remote.mintPairing()!.code;
    const claimed = await lan(port, '/api/remote/pair', { method: 'POST', body: { code } });
    expect(claimed.status).toBe(202);
    const { requestId } = (await claimed.json()) as { requestId: string };
    expect((await lan(port, `/api/remote/pair/status?request=${requestId}`)).status).toBe(200);

    const closed: [string, string][] = [
      ['GET', '/'],
      ['GET', '/pair'],
      ['GET', '/sw.js'],
      ['GET', '/manifest.webmanifest'],
      ['GET', '/bundle-manifest.json'],
      ['POST', '/api/remote/pair/account'],
      ['POST', '/api/remote/passkeys/authenticate/begin'],
      ['GET', '/api/remote/passkeys'],
      ['GET', '/api/remote'],
      ['POST', '/api/remote/enable'],
      ['POST', '/api/remote/codes'],
      ['POST', '/api/remote/trusted-devices'],
      ['GET', '/api/remote/dev-proxy/targets'],
      ['GET', '/devproxy/app/'],
      ['POST', '/api/network/peers'],
      ['GET', '/api/network/peers'],
      ['GET', '/api/networks/n/network/x'],
      ['GET', '/api/auth/session'],
      ['GET', '/api/workspaces'],
      ['POST', '/api/workspaces/w/sessions/s/mcp'],
      ['POST', '/api/plugins/session-peer/inbox'],
      ['POST', '/api/plugins/voice/peer'],
      ['POST', '/api/plugins/voice/peer-ownership'],
      ['POST', '/api/plugins/voice/peer-media'],
      ['POST', '/api/plugins/voice/peer-agent'],
      ['GET', '/.well-known/oauth-authorization-server'],
      ['GET', `/mcp-file/${'a'.repeat(43)}`],
      ['GET', '/hosts/studio'],
      ['HEAD', '/api/remote/pair/status'],
      ['DELETE', '/api/remote/pair'],
      ['GET', '/api/remote/pair'],
      ['POST', '/api/remote/pair/'],
      ['POST', '/api/remote/%70air'],
      ['POST', '//api/remote/pair'],
    ];
    for (const [method, route] of closed) {
      const response = await lan(port, route, { method });
      expect(response.status, `${method} ${route}`).toBe(404);
      if (method !== 'HEAD') expect(await response.json(), `${method} ${route}`).toEqual({ error: 'Not found.' });
    }
    expect(forward).not.toHaveBeenCalled();
  });

  it('keeps the origin and host rules the tunnel has', async () => {
    const { control, forward } = await runtime();
    await control.remote.enable();
    const port = control.remote.tunnelPort()!;
    const body = { code: 'whatever' };
    for (const origin of [
      'https://evil.example',
      'https://127.0.0.1',
      `http://127.0.0.1:${String(port)}`,
      false,
    ] as const) {
      const response = await lan(port, '/api/remote/pair', { method: 'POST', body, origin });
      expect(response.status).toBe(403);
      expect(((await response.json()) as { error: string }).error).toMatch(/^Tunnel request refused: bad-origin/u);
    }
    const wrongHost = await lan(port, '/api/remote/pair', { method: 'POST', body, headers: { host: 'evil.example' } });
    expect(wrongHost.status).toBe(403);
    expect(((await wrongHost.json()) as { error: string }).error).toMatch(/bad-host/u);
    expect(forward).not.toHaveBeenCalled();
  });

  it('pairs a phone, and its sealed requests meet the same remote stamps and gates as over a tunnel', async () => {
    const { control, forward } = await runtime();
    await control.remote.enable();
    const { port, approval, cookie } = await pairOverLan(control);
    // The cookie opens the sealed gateway only. Outside it the route list says not found, not unauthorized.
    expect((await lan(port, '/api/workspaces', { cookie })).status).toBe(404);
    const handshake = createClientHandshake();
    const channel = handshake.accept(approval.hostPublicKey)!;
    const opened = await lan(port, '/api/remote/channel', {
      method: 'POST',
      cookie,
      body: { scope: 'http', clientPublicKey: handshake.publicKey },
    });
    expect(opened.status).toBe(200);
    const sealedCall = async (method: string, target: string, headers: [string, string][] = []) => {
      const sealed = channel.seal(Buffer.from(JSON.stringify({ v: 1, method, target, headers })));
      if (!sealed.ok) throw new Error('Could not seal the request.');
      const response = await lan(port, '/api/remote/request', { method: 'POST', cookie, body: sealed.envelope });
      expect(response.status).toBe(200);
      const answer = channel.open(await response.json());
      if (!answer.ok) throw new Error('Could not open the response.');
      const inner = JSON.parse(Buffer.from(answer.plaintext).toString('utf8')) as { status: number; body: string };
      return { status: inner.status, body: JSON.parse(Buffer.from(inner.body, 'base64').toString('utf8')) as unknown };
    };
    // A device cannot name itself local, however it dresses the sealed headers.
    const forwarded = await sealedCall('GET', '/api/workspaces', [
      ['x-po-api-caller-locality', 'local'],
      ['x-po-api-caller-device-id', 'forged'],
      ['x-po-api-caller-step-up', 'verified'],
    ]);
    expect(forwarded.status).toBe(200);
    expect(forwarded.body).toEqual({
      locality: 'remote',
      device: expect.not.stringMatching(/^forged$/u),
      stepUp: 'not-required',
    });
    expect(forward).toHaveBeenCalledTimes(1);
    // The sealed gateway still keeps host-only management routes off a phone.
    expect((await sealedCall('GET', '/api/workspaces/w/sessions/s/mcp/activity')).status).toBe(403);
    // And an unpaired caller gets nowhere, on the one route list this listener has.
    expect((await lan(port, '/api/remote/request', { method: 'POST', body: {} })).status).toBe(401);
  });

  it('binds device registration and sign-in to the configured origin, never to a request header', async () => {
    const { control, attested } = await runtime();
    await control.remote.enable();
    const origin = control.remote.lanOrigin()!;
    const port = control.remote.tunnelPort()!;
    const minted = control.remote.mintPairing()!;
    const claim = control.remote.claim({
      code: minted.code,
      userAgent: 'Phone',
      edgeIp: undefined,
      sourceAddress: undefined,
    });
    if (!claim.ok) throw new Error('Could not claim pairing.');
    control.remote.approve(claim.requestId);
    const session = control.remote.redeem(claim.requestId)!;
    const keyOf = () => {
      const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      return { ...pair, spki: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') };
    };
    const signed = (key: ReturnType<typeof keyOf>, tag: string, fields: readonly string[]) =>
      sign('sha256', attestationBytes(tag, fields), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }).toString(
        'base64url',
      );
    const identity = keyOf();
    const biometric = keyOf();
    const register = (signedOrigin: string) => {
      const fields = deviceRegisterFields({
        origin: signedOrigin,
        hostPublicKey: control.remote.channelPublicKey()!,
        sessionDeviceId: session.record.id,
        identityPublicKey: identity.spki,
        stepUpPublicKey: biometric.spki,
        platform: 'ios',
      });
      return control.remote.registerTrustedDevice(session.record.id, {
        platform: 'ios',
        label: 'Phone',
        identityPublicKey: identity.spki,
        stepUpPublicKey: biometric.spki,
        identityProof: signed(identity, DEVICE_REGISTER_TAG, fields),
        stepUpProof: signed(biometric, DEVICE_REGISTER_TAG, fields),
      });
    };
    // A signature over any other origin, a tunnel's included, proves nothing here.
    expect((await register(PUBLIC_ORIGIN)).ok).toBe(false);
    const enrolled = await register(origin);
    expect(enrolled.ok).toBe(true);
    if (!enrolled.ok) return;

    const nonce = randomBytes(32).toString('base64url');
    const challenge = async () => {
      const response = await lan(port, '/api/remote/device-auth/challenge', {
        method: 'POST',
        body: { trustedDeviceId: enrolled.trustedDeviceId, nonce },
        // A spoofed forwarding header changes nothing about what the host signs for.
        headers: { 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http' },
      });
      expect(response.status).toBe(200);
      return (await response.json()) as { challengeId: string; challenge: string; hostPublicKey: string };
    };
    const authenticate = async (signedOrigin: string) => {
      const begun = await challenge();
      const channels = {
        session: createClientHandshake().publicKey,
        protocol: createClientHandshake().publicKey,
        http: createClientHandshake().publicKey,
      };
      const fields = deviceAuthFields({
        origin: signedOrigin,
        challenge: begun.challenge,
        hostPublicKey: begun.hostPublicKey,
        trustedDeviceId: enrolled.trustedDeviceId,
        channels,
      });
      return lan(port, '/api/remote/device-auth/authenticate', {
        method: 'POST',
        body: {
          challengeId: begun.challengeId,
          trustedDeviceId: enrolled.trustedDeviceId,
          signature: signed(identity, DEVICE_AUTH_TAG, fields),
          channels,
        },
      });
    };
    expect((await authenticate(PUBLIC_ORIGIN)).status).toBe(401);
    const accepted = await authenticate(origin);
    expect(accepted.status).toBe(200);
    expect(accepted.headers.get('set-cookie')).toContain('__Host-po_device=');
    expect(accepted.headers.get('set-cookie')).toContain('Secure');
    // The host attested its channel key for the configured origin on every challenge.
    expect(attested.length).toBeGreaterThanOrEqual(2);
    for (const fields of attested) expect(fields[0]).toBe(origin);
  });

  it('upgrades the protocol socket over TLS, and nothing else', async () => {
    const { control, acceptProtocol } = await runtime();
    await control.remote.enable();
    const { port, approval, cookie } = await pairOverLan(control);
    const handshake = createClientHandshake();
    const channel = handshake.accept(approval.hostPublicKey)!;
    expect(
      (
        await lan(port, '/api/remote/channel', {
          method: 'POST',
          cookie,
          body: { scope: 'protocol', clientPublicKey: handshake.publicKey },
        })
      ).status,
    ).toBe(200);
    const origin = `https://127.0.0.1:${String(port)}`;
    const socket = (route: string, headers: Record<string, string>) =>
      new WebSocket(`wss://127.0.0.1:${String(port)}${route}`, { ca: lanCertificate.cert, headers });
    const outcome = (candidate: WebSocket) =>
      new Promise<string>((resolve) => {
        candidate.once('open', () => {
          candidate.close();
          resolve('open');
        });
        candidate.once('error', (error) => resolve(error.message));
      });

    for (const route of [
      '/api/networks/n/relay',
      '/api/workspaces/w/ws',
      '/api/workspaces/w/sessions/s/ws',
      '/devproxy/app/hmr',
      '/api/ws/extra',
      '/',
    ])
      expect(await outcome(socket(route, { origin, cookie })), route).toMatch(/Unexpected server response: 404/u);
    expect(acceptProtocol).not.toHaveBeenCalled();
    // The one allowed path still wants a paired device.
    expect(await outcome(socket('/api/ws', { origin }))).not.toBe('open');

    const live = socket('/api/ws', { origin, cookie });
    await new Promise<void>((resolve, reject) => {
      live.once('open', resolve);
      live.once('error', reject);
    });
    const echoed = new Promise<string>((resolve, reject) => {
      live.once('message', (message) => {
        const opened = channel.open(JSON.parse(Buffer.from(message as Buffer).toString('utf8')));
        if (opened.ok) resolve(Buffer.from(opened.plaintext).toString('utf8'));
        else reject(new Error(opened.failure));
      });
      live.once('error', reject);
    });
    const sealed = channel.seal(Buffer.from(JSON.stringify({ t: 'smoke' })));
    if (!sealed.ok) throw new Error('Could not seal the protocol frame.');
    live.send(Buffer.from(JSON.stringify(sealed.envelope)));
    expect(JSON.parse(await echoed)).toEqual({ t: 'smoke' });
    expect(acceptProtocol).toHaveBeenCalledTimes(1);
    const revoked = new Promise<unknown[]>((resolve) =>
      live.once('close', (code, reason) => resolve([code, reason.toString()])),
    );
    acceptProtocol.mock.calls[0]![1].close(4403, 'access_revoked');
    await expect(revoked).resolves.toEqual([4403, 'access_revoked']);
  });

  it('leaves a runtime without the option exactly as it was: loopback HTTP, no LAN origin, no pin', async () => {
    const { control } = await runtime({
      lanTls: undefined,
      launchTunnel: async ({ acceptOrigin }) => {
        acceptOrigin?.(PUBLIC_ORIGIN);
        return { ok: true, publicOrigin: PUBLIC_ORIGIN, stop: async () => undefined };
      },
    });
    await control.remote.enable();
    expect(control.remote.lanOrigin()).toBeUndefined();
    expect(control.remote.publicOrigin()).toBe(PUBLIC_ORIGIN);
    const response = await new Promise<string>((resolve, reject) => {
      const request = httpRequest(
        {
          host: '127.0.0.1',
          port: control.remote.tunnelPort()!,
          path: '/api/remote/pair/status?request=x',
          headers: { host: 'remote.example.com' },
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
          incoming.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        },
      );
      request.on('error', reject);
      request.end();
    });
    expect(JSON.parse(response)).toEqual({ error: 'No such pairing request.' });
  });
});

describe('prepareLanTls', () => {
  const options = (address: string, extra: Partial<Parameters<typeof prepareLanTls>[1]> = {}) => ({
    address,
    ...wideCertificate,
    ...extra,
  });

  it('accepts private IPv4 addresses the certificate names, and pins the served certificate', () => {
    for (const address of WIDE_ADDRESSES) {
      const prepared = prepareLanTls(hostCrypto, options(address));
      expect(prepared.address).toBe(address);
      expect(prepared.port).toBe(0);
      expect(prepared.certificateSha256).toBe(pinOf(wideCertificate.cert));
      expect(prepared.certificateSha256).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(prepared.tls.minVersion).toBe('TLSv1.2');
    }
    expect(prepareLanTls(hostCrypto, options('192.168.20.3', { port: 8443 })).port).toBe(8443);
  });

  it('exposes native X.509 raw DER, checkPrivateKey and checkIP on hostCrypto.parseX509', () => {
    const parsed = hostCrypto.parseX509!(wideCertificate.cert);
    const native = new X509Certificate(wideCertificate.cert);
    expect(new Uint8Array(parsed.raw)).toEqual(new Uint8Array(native.raw));
    expect(parsed.checkPrivateKey(wideCertificate.key)).toBe(true);
    expect(parsed.checkPrivateKey(new TextEncoder().encode(wideCertificate.key))).toBe(true);
    expect(parsed.checkPrivateKey(otherCertificate.key)).toBe(false);
    expect(() => parsed.checkPrivateKey('not a key')).toThrow();
    expect(parsed.checkIP('192.168.20.3')).toBe('192.168.20.3');
    expect(parsed.checkIP('10.9.9.9')).toBeUndefined();
  });

  it('refuses when required hostCrypto capabilities are missing', () => {
    expect(() => prepareLanTls({ ...hostCrypto, parseX509: undefined }, options('192.168.20.3'))).toThrow(
      /X\.509 certificate parsing/u,
    );
    expect(() => prepareLanTls({ ...hostCrypto, sha256Sync: undefined }, options('192.168.20.3'))).toThrow(
      /synchronous SHA-256/u,
    );
  });

  it.each([
    '',
    '0.0.0.0',
    '::',
    '::1',
    'localhost',
    'example.com',
    '8.8.8.8',
    '172.15.0.1',
    '172.32.0.1',
    '192.169.1.1',
    '11.0.0.1',
    '169.254.1.1',
    '010.0.0.1',
    '10.0.0.256',
    '10.0.0',
    ' 10.0.0.1',
  ])('refuses %j as an address', (address) => {
    expect(() => prepareLanTls(hostCrypto, options(address))).toThrow(/private IPv4 address/u);
  });

  it.each([-1, 65_536, 1.5, Number.NaN])('refuses port %s', (port) => {
    expect(() => prepareLanTls(hostCrypto, options('192.168.20.3', { port }))).toThrow(/port/u);
  });

  it('refuses a certificate that does not fit, without echoing any key text', () => {
    const failures = [
      () => prepareLanTls(hostCrypto, { address: '192.168.20.3', ...otherCertificate }),
      () => prepareLanTls(hostCrypto, { address: '10.9.9.9', cert: otherCertificate.cert, key: wideCertificate.key }),
      () => prepareLanTls(hostCrypto, options('10.1.2.3', { cert: 'not a certificate' })),
      () => prepareLanTls(hostCrypto, options('10.1.2.3', { key: 'not a key' })),
      () => prepareLanTls(hostCrypto, options('10.1.2.3'), Date.now() + 30 * 86_400_000),
      () => prepareLanTls(hostCrypto, options('10.1.2.3'), Date.now() - 30 * 86_400_000),
    ];
    const expected = [
      /IP name/u,
      /does not belong/u,
      /valid PEM certificate/u,
      /valid PEM private key/u,
      /expired/u,
      /expired/u,
    ];
    failures.forEach((attempt, index) => {
      expect(attempt).toThrow(expected[index]!);
      try {
        attempt();
      } catch (error) {
        expect(String(error)).not.toContain('PRIVATE KEY');
      }
    });
  });

  it('writes the origin a phone connects to, leaving out the default port', () => {
    expect(lanOrigin('192.168.20.3', 8443)).toBe('https://192.168.20.3:8443');
    expect(lanOrigin('192.168.20.3', 443)).toBe('https://192.168.20.3');
  });
});
