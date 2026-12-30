import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import fs from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform, NodeExecutionEnv, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { attestationBytes } from '@agimon-ai/po-web-security';
import { createClientHandshake as rawCreateClientHandshake } from '@agimon-ai/po-web-security/node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  clientCommitment,
  comparisonCode,
  PAIRING_COMMITMENT_VECTOR,
  DEVICE_AUTH_TAG,
  DEVICE_REGISTER_TAG,
} from '../../../src/exports/remoteContract';
import { deviceAuthFields, deviceRegisterFields } from '../../../src/services/deviceTrust';
import { createDevProxyStoreAsync } from '../../../src/services/devProxyStore';
import type { RemoteAccess } from '../../../src/services/remoteAccess';
import type { RemoteAccessRouter, RemoteTransport } from '../../../src/services/remoteAccessRouter';
import { createRemoteAccessStoreAsync, defaultRemoteStateDir } from '../../../src/services/remoteAccessStore';
import { createRemoteRuntime, type RemoteRuntime } from '../../../src/services/remoteRuntime';
import { asyncContext, hostCrypto } from '../hostCrypto';

const hostPath = createNodePlatform().path;
const createClientHandshake = () => rawCreateClientHandshake(NodeWebSecurityCryptoLive);

/**
 * Po Cloud relay and the public tunnel on one host at once. The tunnel here is a fake launcher answering for a
 * made-up origin over a loopback listener: no live tunnel, no Cloud, no staging.
 */
const TUNNEL_ORIGIN = 'https://remote.example.com';
const RELAY_ORIGIN = 'https://cloud.example.com';
const ROUTE = '/api/private-relay/org-1/host-1';
const CAPABILITY = Buffer.alloc(32, 9).toString('base64url');
const trust = { publicKey: Buffer.alloc(32, 7).toString('base64url'), revision: 1 };
const homes: string[] = [];
const runtimes: RemoteRuntime[] = [];

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((control) => control.close()));
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

async function host(openRelay?: () => Promise<{ close(): void }>) {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-dual-test-'));
  homes.push(homeDirectory);
  const closeRelay = vi.fn();
  const stopTunnel = vi.fn(async () => undefined);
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
    homeDirectory,
    registrationToken: 'isolated-registration-token',
    bundleTrust: () => trust,
    attestHost: () => 'attestation',
    onNotice: () => undefined,
    forward: async (request) => Response.json({ ok: true, locality: request.headers.get('x-po-api-caller-locality') }),
    acceptProtocol: () => true,
    launchTunnel: async ({ acceptOrigin }) => {
      acceptOrigin?.(TUNNEL_ORIGIN);
      return { ok: true, publicOrigin: TUNNEL_ORIGIN, stop: stopTunnel };
    },
    privateRelaySetup: {
      state: () => ({ linked: true, origin: RELAY_ORIGIN }),
      start: async () => ({ url: `${RELAY_ORIGIN}/approve?user_code=WXYZ2345`, userCode: 'WXYZ2345', expiresAt: 1000 }),
      finish: async () => 'linked',
      carrier: () => ({
        origin: RELAY_ORIGIN,
        pairingRoute: ROUTE,
        capability: CAPABILITY,
        open: openRelay ?? (async () => ({ close: closeRelay })),
      }),
    },
  });
  runtimes.push(control);
  const access = (transport: RemoteTransport): RemoteAccess =>
    (control.remote as RemoteAccessRouter).instance(transport);
  return { control, access, closeRelay, stopTunnel };
}

it('reports a failed restart separately from the link until a manual retry', async () => {
  const open = vi.fn(async () => ({ close: vi.fn() })).mockRejectedValueOnce(new Error('Unavailable'));
  const { control } = await host(open);
  expect((await control.restoreRelay()).ok).toBe(false);
  const state = () => local(control, '/api/remote/relay/state').then((response) => response.json());
  expect(await state()).toMatchObject({ linked: true, restoreFailed: true });
  expect((await local(control, '/api/remote/relay/enable', 'POST')).status).toBe(200);
  expect(await state()).not.toHaveProperty('restoreFailed');
});

function local(control: RemoteRuntime, route: string, method = 'GET', csrf = true, body?: unknown) {
  return control.fetchLocal(
    new Request(`http://po.local${route}`, {
      method,
      headers: { ...(csrf ? { 'x-po-csrf': '1' } : {}), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

function viaRelay(control: RemoteRuntime, route: string, method = 'GET', body?: unknown, cookie?: string) {
  return control.fetchPrivateRelay(
    new Request(`${RELAY_ORIGIN}${route}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(method === 'GET' ? {} : { origin: RELAY_ORIGIN }),
        ...(cookie === undefined ? {} : { cookie }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

function viaTunnel(
  port: number,
  route: string,
  method = 'GET',
  cookie?: string,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: route,
        method,
        headers: {
          host: 'remote.example.com',
          ...(method === 'GET' ? {} : { origin: TUNNEL_ORIGIN }),
          'x-po-csrf': '1',
          ...(cookie === undefined ? {} : { cookie }),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    request.on('error', reject);
    request.end();
  });
}

async function bothOn(h: Awaited<ReturnType<typeof host>>) {
  expect((await local(h.control, '/api/remote/tunnel/enable', 'POST')).status).toBe(200);
  expect((await local(h.control, '/api/remote/relay/enable', 'POST')).status).toBe(200);
}

function key() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { ...pair, spki: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') };
}
function signed(privateKey: ReturnType<typeof key>['privateKey'], tag: string, fields: readonly string[]) {
  return sign('sha256', attestationBytes(tag, fields), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString(
    'base64url',
  );
}

/** Pairs on one transport, then registers a device key from that pairing session. */
const digest = (message: string) => createHash('sha256').update(message).digest('base64url');
async function enrol(
  access: RemoteAccess,
  origin: string,
  mode: 'legacy' | 'bound' | 'mismatch' | 'invalid' = 'legacy',
) {
  const identity = key();
  const commitment =
    mode === 'legacy' ? undefined : clientCommitment(mode === 'mismatch' ? key().spki : identity.spki, digest);
  const minted = access.mintPairing()!;
  const claim = access.claim({
    code: minted.code,
    clientCommitment: commitment,
    userAgent: 'Phone',
    edgeIp: undefined,
    sourceAddress: undefined,
  });
  if (!claim.ok) throw new Error('claim failed');
  access.approve(claim.requestId);
  const session = access.redeem(claim.requestId)!;
  if (commitment) {
    expect(session.record.trust.kind).toBe('pairing-enrollment');
    expect(access.openChannel(session.record.id, 'http', createClientHandshake().publicKey)).toBe(true);
  }
  const biometric = key();
  const fields = deviceRegisterFields({
    origin,
    hostPublicKey: access.channelPublicKey()!,
    sessionDeviceId: session.record.id,
    identityPublicKey: identity.spki,
    stepUpPublicKey: biometric.spki,
    platform: 'ios',
  });
  const result = await access.registerTrustedDevice(session.record.id, {
    platform: 'ios',
    label: 'Phone',
    identityPublicKey: identity.spki,
    stepUpPublicKey: biometric.spki,
    identityProof: signed(identity.privateKey, DEVICE_REGISTER_TAG, fields),
    stepUpProof: signed(mode === 'invalid' ? identity.privateKey : biometric.privateKey, DEVICE_REGISTER_TAG, fields),
  });
  if (commitment) {
    expect(access.authorize(session.token)).toBeUndefined();
    expect(access.channelFor(session.record.id, 'http')).toBeUndefined();
    if (mode !== 'bound') {
      expect(result).toEqual({ ok: false, reason: 'forbidden' });
      throw new Error('refused');
    }
    expect(result).toMatchObject({
      ok: true,
      reconnectRequired: true,
      pairingId: session.record.id,
      pairedAt: session.record.createdAt,
    });
  }
  if (!result.ok) throw new Error('register failed');
  return { session, identity, trustedDeviceId: result.trustedDeviceId };
}

function signIn(
  access: RemoteAccess,
  origin: string,
  device: Awaited<ReturnType<typeof enrol>>,
  signedOrigin = origin,
  http = createClientHandshake(),
) {
  const begun = access.beginDeviceAuth({
    trustedDeviceId: device.trustedDeviceId,
    nonce: randomBytes(32).toString('base64url'),
  });
  if (!begun.ok) return undefined;
  const channels = {
    session: createClientHandshake().publicKey,
    protocol: createClientHandshake().publicKey,
    http: http.publicKey,
  };
  const fields = deviceAuthFields({
    origin: signedOrigin,
    challenge: begun.challenge,
    hostPublicKey: begun.hostPublicKey,
    trustedDeviceId: device.trustedDeviceId,
    channels,
  });
  return access.finishDeviceAuth({
    trustedDeviceId: device.trustedDeviceId,
    challengeId: begun.challengeId,
    channels,
    signature: signed(device.identity.privateKey, DEVICE_AUTH_TAG, fields),
  });
}

describe('dual remote access', () => {
  it('runs the relay and the tunnel together, each with its own state and lifecycle', async () => {
    const h = await host();
    await bothOn(h);
    const tunnelState = (await (await local(h.control, '/api/remote/tunnel/state')).json()) as {
      state: { status: string; publicUrl?: string };
    };
    expect(tunnelState.state).toMatchObject({ status: 'on', publicUrl: TUNNEL_ORIGIN });
    const relayState = (await (await local(h.control, '/api/remote/relay/state')).json()) as {
      linked: boolean;
      origin: string;
      active: string;
      state: { status: string; publicUrl?: string };
    };
    expect(relayState).toMatchObject({ linked: true, origin: RELAY_ORIGIN, active: RELAY_ORIGIN });
    expect(relayState.state.status).toBe('on');
    expect(relayState.state.publicUrl).toBeUndefined();

    // Turning the relay off leaves the tunnel as it was, and the reverse.
    expect((await local(h.control, '/api/remote/relay/disable', 'POST')).status).toBe(200);
    expect(h.access('relay').state().status).toBe('off');
    expect(h.access('tunnel').state().status).toBe('on');
    expect(h.closeRelay).toHaveBeenCalledOnce();
    expect(h.stopTunnel).not.toHaveBeenCalled();
    expect((await local(h.control, '/api/remote/relay/enable', 'POST')).status).toBe(200);
    expect((await local(h.control, '/api/remote/tunnel/disable', 'POST')).status).toBe(200);
    expect(h.access('tunnel').state().status).toBe('off');
    expect(h.access('relay').state().status).toBe('on');
    expect(h.stopTunnel).toHaveBeenCalledOnce();
  });

  it('keeps one transport failing without touching the other', async () => {
    const h = await host(async () => {
      throw new Error('The broker refused this host.');
    });
    expect((await local(h.control, '/api/remote/tunnel/enable', 'POST')).status).toBe(200);
    expect((await local(h.control, '/api/remote/relay/enable', 'POST')).status).toBe(502);
    expect(h.access('relay').state()).toMatchObject({ status: 'failed' });
    expect(h.access('tunnel').state()).toMatchObject({ status: 'on' });
    expect(h.access('tunnel').state().error).toBeUndefined();
    expect(h.access('tunnel').mintPairing()).toBeDefined();
    expect(h.access('relay').mintPairing()).toBeUndefined();
  });

  it('mints a separate QR and code per transport, and neither claims on the other', async () => {
    const h = await host();
    await bothOn(h);
    const tunnelCode = (await (await local(h.control, '/api/remote/tunnel/codes', 'POST')).json()) as {
      code: string;
      pairUrl: string;
    };
    const relayCode = (await (await local(h.control, '/api/remote/relay/codes', 'POST')).json()) as {
      code: string;
      pairUrl: string;
    };
    const tunnelUrl = new URL(tunnelCode.pairUrl);
    const relayUrl = new URL(relayCode.pairUrl);
    expect(tunnelUrl.origin).toBe(TUNNEL_ORIGIN);
    expect(relayUrl.origin).toBe(RELAY_ORIGIN);
    const tunnelFragment = new URLSearchParams(tunnelUrl.hash.slice(1));
    const relayFragment = new URLSearchParams(relayUrl.hash.slice(1));
    expect(tunnelFragment.has('relay')).toBe(false);
    expect(tunnelFragment.has('cap')).toBe(false);
    expect(relayFragment.get('cap')).toBe(CAPABILITY);
    expect(relayFragment.get('k')).not.toBe(tunnelFragment.get('k'));
    expect(relayCode.pairUrl).not.toContain(tunnelCode.code);
    expect(tunnelCode.pairUrl).not.toContain(CAPABILITY);

    const claim = (access: RemoteAccess, code: string) =>
      access.claim({ code, userAgent: 'Phone', edgeIp: undefined, sourceAddress: undefined });
    expect(claim(h.access('relay'), tunnelCode.code).ok).toBe(false);
    expect(claim(h.access('tunnel'), relayCode.code).ok).toBe(false);
    expect(claim(h.access('relay'), relayCode.code).ok).toBe(true);
    expect(h.access('tunnel').state(undefined, true).pending).toEqual([]);
    expect(h.access('relay').state(undefined, true).pending).toHaveLength(1);
  });

  it('keeps cookies, channels and passkeys on the transport that issued them', async () => {
    const h = await host();
    await bothOn(h);
    const a = await enrol(h.access('tunnel'), TUNNEL_ORIGIN);
    expect(h.access('tunnel').authorize(a.session.token)).toBeDefined();
    expect(h.access('relay').authorize(a.session.token)).toBeUndefined();
    expect(h.access('relay').state(a.session.record.id).devices).toEqual([]);
    expect(h.access('relay').channelFor(a.session.record.id, 'http')).toBeUndefined();
    expect(h.access('relay').passkeys().support()).toMatchObject({ supported: false });
    // The same cookie sent through the relay is just an unknown cookie.
    const forged = await viaRelay(h.control, '/api/remote/request', 'POST', {}, `__Host-po_device=${a.session.token}`);
    expect(forged.status).toBe(401);
  });

  it('lets a trusted device key sign in on the other transport, with a fresh session bound to that origin', async () => {
    const h = await host();
    await bothOn(h);
    const device = await enrol(h.access('tunnel'), TUNNEL_ORIGIN);
    // A signature over the tunnel's origin proves nothing on the relay.
    expect(await signIn(h.access('relay'), RELAY_ORIGIN, device, TUNNEL_ORIGIN)).toBeUndefined();
    const onRelay = await signIn(h.access('relay'), RELAY_ORIGIN, device);
    expect(onRelay).toBeDefined();
    expect(onRelay!.token).not.toBe(device.session.token);
    expect(onRelay!.record.id).not.toBe(device.session.record.id);
    expect(h.access('relay').trustedDeviceOf(onRelay!.record.id)).toBe(device.trustedDeviceId);
    // Neither session is valid on the other transport.
    expect(h.access('tunnel').authorize(onRelay!.token)).toBeUndefined();
    expect(h.access('relay').authorize(device.session.token)).toBeUndefined();
    expect(h.access('relay').channelFor(onRelay!.record.id, 'http')).toBeDefined();
    expect(h.access('tunnel').channelFor(onRelay!.record.id, 'http')).toBeUndefined();
    // And the other way: the relay-bound key signs in on the tunnel only for the tunnel's origin.
    expect(await signIn(h.access('tunnel'), TUNNEL_ORIGIN, device, RELAY_ORIGIN)).toBeUndefined();
    expect(await signIn(h.access('tunnel'), TUNNEL_ORIGIN, device)).toBeDefined();
  });

  it('delivers a sealed request from a separately approved relay device while the tunnel stays live', async () => {
    const h = await host();
    await bothOn(h);
    const tunnelDevice = await enrol(h.access('tunnel'), TUNNEL_ORIGIN);
    const relayDevice = await enrol(h.access('relay'), RELAY_ORIGIN);
    const handshake = createClientHandshake();
    const session = await signIn(h.access('relay'), RELAY_ORIGIN, relayDevice, RELAY_ORIGIN, handshake);
    if (!session) throw new Error('test device did not sign in');
    const cookie = `__Host-po_device=${session.token}`;
    const channel = handshake.accept(h.access('relay').channelPublicKey()!)!;
    const sealed = channel.seal(
      new TextEncoder().encode(
        JSON.stringify({ v: 1, method: 'GET', target: '/api/workspaces/test/files', headers: [] }),
      ),
    );
    if (!sealed.ok) throw new Error('could not seal test request');
    const response = await h.control.fetchPrivateRelay(
      new Request(`${RELAY_ORIGIN}/api/remote/request`, {
        method: 'POST',
        headers: { origin: RELAY_ORIGIN, cookie, 'x-po-relay-request': JSON.stringify(sealed.envelope) },
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('x-po-relay-response')).toBe('1');
    expect(await response.json()).toMatchObject({ ok: true, locality: 'remote' });
    expect((await local(h.control, '/api/remote/relay/disable', 'POST')).status).toBe(200);
    expect(h.access('tunnel').authorize(tunnelDevice.session.token)).toBeDefined();
  });

  it('does not let a challenge begun on one transport finish on the other', async () => {
    const h = await host();
    await bothOn(h);
    const device = await enrol(h.access('tunnel'), TUNNEL_ORIGIN);
    const begun = h.access('tunnel').beginDeviceAuth({
      trustedDeviceId: device.trustedDeviceId,
      nonce: randomBytes(32).toString('base64url'),
    });
    if (!begun.ok) throw new Error('begin failed');
    const channels = {
      session: createClientHandshake().publicKey,
      protocol: createClientHandshake().publicKey,
      http: createClientHandshake().publicKey,
    };
    const fields = deviceAuthFields({
      origin: RELAY_ORIGIN,
      challenge: begun.challenge,
      hostPublicKey: begun.hostPublicKey,
      trustedDeviceId: device.trustedDeviceId,
      channels,
    });
    expect(
      await h.access('relay').finishDeviceAuth({
        trustedDeviceId: device.trustedDeviceId,
        challengeId: begun.challengeId,
        channels,
        signature: signed(device.identity.privateKey, DEVICE_AUTH_TAG, fields),
      }),
    ).toBeUndefined();
  });

  it('distinguishes ending one cookie from revoking its phone key across transports', async () => {
    const h = await host();
    await bothOn(h);
    const tunnel = h.access('tunnel');
    const relay = h.access('relay');
    const phone = await enrol(tunnel, TUNNEL_ORIGIN);
    const other = await enrol(relay, RELAY_ORIGIN);
    const browser = tunnel.sessionForPasskey('Safari');
    const direct = (await signIn(tunnel, TUNNEL_ORIGIN, phone))!;
    const viaRelay = (await signIn(relay, RELAY_ORIGIN, phone))!;
    const unrelated = (await signIn(relay, RELAY_ORIGIN, other))!;
    expect(tunnel.state(undefined, true).devices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: direct.record.id, trustKind: 'device-key' }),
        expect.objectContaining({ id: browser.record.id, trustKind: 'passkey' }),
      ]),
    );
    expect(await tunnel.revokeDevice(direct.record.id)).toBe(true);
    expect(tunnel.authorize(direct.token)).toBeUndefined();
    expect(relay.authorize(viaRelay.token)).toBeDefined();
    const reconnected = (await signIn(tunnel, TUNNEL_ORIGIN, phone))!;
    expect(await h.control.remote.revokeTrustedDevice(phone.trustedDeviceId)).toBe(true);
    expect(tunnel.authorize(reconnected.token)).toBeUndefined();
    expect(relay.authorize(viaRelay.token)).toBeUndefined();
    expect(relay.authorize(unrelated.token)).toBeDefined();
    expect(tunnel.authorize(browser.token)).toBeDefined();
  });

  it('revokes a device key on both transports at once', async () => {
    const h = await host();
    await bothOn(h);
    const device = await enrol(h.access('tunnel'), TUNNEL_ORIGIN);
    const onRelay = (await signIn(h.access('relay'), RELAY_ORIGIN, device))!;
    const onTunnel = (await signIn(h.access('tunnel'), TUNNEL_ORIGIN, device))!;
    expect(await h.control.remote.revokeTrustedDevice(device.trustedDeviceId)).toBe(true);
    expect(h.access('relay').authorize(onRelay.token)).toBeUndefined();
    expect(h.access('tunnel').authorize(onTunnel.token)).toBeUndefined();
    expect(h.access('tunnel').authorize(device.session.token)).toBeUndefined();
    expect(await signIn(h.access('relay'), RELAY_ORIGIN, device)).toBeUndefined();
    expect(await signIn(h.access('tunnel'), TUNNEL_ORIGIN, device)).toBeUndefined();
    expect(h.access('relay').state().trustedDevices).toEqual([]);
  });

  it('turns both transports off together from the host, and keeps legacy routes on the tunnel', async () => {
    const h = await host();
    expect((await local(h.control, '/api/remote/enable', 'POST', false)).status).toBe(200);
    expect(h.access('tunnel').state().status).toBe('on');
    expect(h.access('relay').state().status).toBe('off');
    expect(
      ((await (await local(h.control, '/api/remote', 'GET', false)).json()) as { state: { status: string } }).state
        .status,
    ).toBe('on');
    expect((await local(h.control, '/api/remote/relay/enable', 'POST')).status).toBe(200);
    expect((await local(h.control, '/api/remote/disable', 'POST', false)).status).toBe(200);
    expect(h.access('tunnel').state().status).toBe('off');
    expect(h.access('relay').state().status).toBe('off');
    expect(h.closeRelay).toHaveBeenCalledOnce();
    expect(h.stopTunnel).toHaveBeenCalledOnce();
  });

  it('closes both when the runtime closes', async () => {
    const h = await host();
    await bothOn(h);
    await h.control.close();
    expect(h.closeRelay).toHaveBeenCalledOnce();
    expect(h.stopTunnel).toHaveBeenCalledOnce();
  });

  it('keeps the setup paths host-only: no CSRF header, no public tunnel, no relay', async () => {
    const h = await host();
    await bothOn(h);
    for (const transport of ['tunnel', 'relay']) {
      for (const [method, op] of [
        ['GET', 'state'],
        ['POST', 'enable'],
        ['POST', 'disable'],
        ['POST', 'codes'],
      ] as const) {
        const route = `/api/remote/${transport}/${op}`;
        expect((await local(h.control, route, method, false)).status, `local ${route}`).toBe(403);
        const publicTunnel = await viaTunnel(h.access('tunnel').tunnelPort()!, route, method);
        expect([401, 403, 404], `tunnel ${route}`).toContain(publicTunnel.status);
        expect(publicTunnel.text).not.toContain('"state"');
        expect(
          (await viaRelay(h.control, route, method, method === 'POST' ? {} : undefined)).status,
          `relay ${route}`,
        ).toBe(404);
      }
    }
    expect(h.access('tunnel').state().status).toBe('on');
    expect(h.access('relay').state().status).toBe('on');
  });
});

it('projects only scoped non-redeemable refs and derives a match code for committed claims', async () => {
  const v = PAIRING_COMMITMENT_VECTOR;
  expect(clientCommitment(v.identityPublicKey, digest)).toBe(v.clientCommitment);
  expect(comparisonCode(v.hostPublicKey, v.requestId, v.clientCommitment, digest)).toBe(v.comparisonCode);
  const h = await host();
  await bothOn(h);
  for (const transport of ['tunnel', 'relay'] as const) {
    const access = h.access(transport);
    const invitation = access.mintPairing()!;
    expect(invitation.transport).toBe(transport);
    expect(new URLSearchParams(new URL(invitation.pairUrl).hash.slice(1)).get('cc')).toBe('1');
    const input = {
      code: invitation.code,
      userAgent: 'Phone',
      edgeIp: undefined,
      sourceAddress: undefined,
      clientCommitment: v.clientCommitment,
    };
    const claim = access.claim(input);
    if (!claim.ok) throw new Error('claim');
    expect(access.claim({ ...input, code: invitation.manualCode }).ok).toBe(false);
    const state = access.state(undefined, true);
    expect(JSON.stringify(state)).not.toContain(claim.requestId);
    expect(state.invitationState).toBe('claimed');
    const ref = state.pending[0]!.approvalRef!;
    expect(ref.startsWith('pair_' + transport + '_')).toBe(true);
    const route = '/api/remote/pairing/requests/' + ref;
    expect(await (await local(h.control, route)).json()).toMatchObject({
      request: {
        id: ref,
        approvalRef: ref,
        transport,
        invitationGeneration: invitation.invitationGeneration,
        commitmentBound: true,
        comparisonCode: comparisonCode(access.channelPublicKey()!, claim.requestId, v.clientCommitment, digest),
      },
    });
    expect((await local(h.control, route + 'stale')).status).toBe(404);
    expect((await local(h.control, '/api/remote/pair/status?request=' + ref)).status).toBe(404);
    const wrong = transport === 'relay' ? 'tunnel' : 'relay';
    expect((await local(h.control, '/api/remote/' + wrong + '/pairing/' + ref + '/deny', 'POST')).status).toBe(404);
    expect((await local(h.control, '/api/remote/pairing/' + claim.requestId + '/approve', 'POST')).status).toBe(404);
    const approve = '/api/remote/' + transport + '/pairing/' + ref + '/approve';
    expect((await local(h.control, approve, 'POST')).status).toBe(200);
    expect((await local(h.control, approve, 'POST')).status).toBe(409);
    expect((await local(h.control, route)).status).toBe(409);
    expect(access.state(undefined, true).correlations).toContainEqual({
      approvalRef: ref,
      stage: 'approved',
      federationStatus: 'not_requested',
    });
  }
});

it('revokes invalid registration, tears down unsigned HTTP and requires signed reconnect for the single-use grant', async () => {
  const h = await host();
  await bothOn(h);
  const access = h.access('relay');
  for (const mode of ['invalid', 'mismatch'] as const)
    await expect(enrol(access, RELAY_ORIGIN, mode)).rejects.toThrow('refused');
  expect(access.state().trustedDevices).toEqual([]);
  const device = await enrol(access, RELAY_ORIGIN, 'bound');
  const pairing = device.session.record;
  const progress = () => access.state(undefined, true).correlations!.at(-1);
  expect(progress()?.stage).toBe('key_registered');
  const handshake = createClientHandshake();
  const session = (await signIn(access, RELAY_ORIGIN, device, RELAY_ORIGIN, handshake))!;
  for (const scope of ['session', 'protocol', 'http'] as const)
    expect(access.channelFor(session.record.id, scope)).toBeDefined();
  expect(progress()?.stage).toBe('phone_confirmed');
  const channel = handshake.accept(access.channelPublicKey()!)!;
  const confirm = async (trustedDeviceId: string) => {
    const sealed = channel.seal(
      Buffer.from(
        JSON.stringify({
          v: 1,
          method: 'POST',
          target: '/api/remote/trusted-devices/confirm',
          headers: [['content-type', 'application/json']],
          body: Buffer.from(JSON.stringify({ trustedDeviceId })).toString('base64'),
        }),
      ),
    );
    if (!sealed.ok) throw new Error('seal');
    const response = await viaRelay(
      h.control,
      '/api/remote/request',
      'POST',
      sealed.envelope,
      '__Host-po_device=' + session.token,
    );
    const answer = channel.open(await response.json());
    if (!answer.ok) throw new Error('open');
    return JSON.parse(Buffer.from(answer.plaintext).toString()).status;
  };
  expect(await confirm('other')).toBe(403);
  expect(await confirm(device.trustedDeviceId)).toBe(200);
  expect(access.consumeEnrollmentGrant(session.record.id, pairing.id, 0)).toBeUndefined();
  expect(access.consumeEnrollmentGrant(session.record.id, pairing.id, pairing.createdAt)).toBe(device.trustedDeviceId);
  expect(access.consumeEnrollmentGrant(session.record.id, pairing.id, pairing.createdAt)).toBeUndefined();
  access.federationResult(pairing.id, false);
  expect(progress()).toMatchObject({ stage: 'phone_confirmed', federationStatus: 'binding_failed' });
});

it('limits the enrollment cookie and the streamed relay even with normalized inner paths', async () => {
  const h = await host();
  await bothOn(h);
  const access = h.access('relay');
  const { code } = access.mintPairing()!;
  const claim = access.claim({
    code,
    clientCommitment: PAIRING_COMMITMENT_VECTOR.clientCommitment,
    userAgent: 'Phone',
    edgeIp: undefined,
    sourceAddress: undefined,
  });
  if (!claim.ok) throw new Error('claim');
  access.approve(claim.requestId);
  const session = access.redeem(claim.requestId)!;
  const cookie = '__Host-po_device=' + session.token;
  for (const path of ['/api/remote', '/api/remote/pair/status', '/api/workspaces', '/api/remote/dev-proxy/targets'])
    expect((await viaRelay(h.control, path, 'GET', undefined, cookie)).status).toBe(403);
  const handshake = createClientHandshake();
  expect(access.openChannel(session.record.id, 'http', handshake.publicKey)).toBe(true);
  const channel = handshake.accept(access.channelPublicKey()!)!;
  const stream = (method: string, target: string) => {
    const sealed = channel.seal(Buffer.from(JSON.stringify({ v: 1, method, target, headers: [] })));
    if (!sealed.ok) throw new Error('seal');
    return h.control.fetchPrivateRelay(
      new Request(RELAY_ORIGIN + '/api/remote/request', {
        method: 'POST',
        headers: { origin: RELAY_ORIGIN, cookie, 'x-po-relay-request': JSON.stringify(sealed.envelope) },
      }),
    );
  };
  expect(await (await stream('get', '/api/remote')).json()).toEqual({
    state: {
      devices: [
        { id: session.record.id, self: true, trustKind: 'pairing-enrollment', createdAt: session.record.createdAt },
      ],
    },
  });
  for (const path of [
    '/api/remote/trusted-devices/../federation/enroll',
    '/api/remote/passkeys/register',
    '/api/remote/trusted-devices/confirm',
    '/api/workspaces',
    '/api/sessions',
  ])
    expect((await stream('POST', path)).status).toBe(403);
});
