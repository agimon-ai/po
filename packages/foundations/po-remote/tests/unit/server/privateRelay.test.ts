import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import type { ProtocolLink } from '@agimon-ai/po-core/protocolTransport';
import { createNodePlatform, NodeExecutionEnv, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { createClientHandshake as rawCreateClientHandshake } from '@agimon-ai/po-web-security/node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDevProxyStoreAsync } from '../../../src/services/devProxyStore';
import type { RemoteAccess } from '../../../src/services/remoteAccess';
import type { RemoteAccessRouter } from '../../../src/services/remoteAccessRouter';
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
 * The private relay mode: no listener and no tunnel, with requests handed in by the carrier. These tests
 * drive the same pairing and sealed-gateway rules the tunnel and private network have, through `fetchPrivateRelay`.
 */
const trust = {
  publicKey: Buffer.alloc(32, 7).toString('base64url'),
  revision: 1,
};
const ORIGIN = 'https://cloud.example.com';
const ROUTE = '/api/private-relay/org-1/host-1';
const CAPABILITY = Buffer.alloc(32, 9).toString('base64url');
const homes: string[] = [];
const runtimes: RemoteRuntime[] = [];

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((control) => control.close()));
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

async function runtime(overrides: Partial<RemoteRuntimeOptions> = {}) {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-relay-test-'));
  homes.push(homeDirectory);
  const closed = vi.fn();
  const open = vi.fn(async () => ({ close: closed }));
  const forward = vi.fn(async (request: Request) =>
    Response.json({
      locality: request.headers.get('x-po-api-caller-locality'),
      device: request.headers.get('x-po-api-caller-device-id'),
      stepUp: request.headers.get('x-po-api-caller-step-up'),
    }),
  );
  const launchTunnel = vi.fn<NonNullable<RemoteRuntimeOptions['launchTunnel']>>(async () => {
    throw new Error('A tunnel must never start beside the private relay.');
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
    homeDirectory,
    registrationToken: 'isolated-registration-token',
    bundleTrust: () => trust,
    attestHost: () => 'attestation',
    onNotice: () => undefined,
    forward,
    acceptProtocol: () => true,
    launchTunnel,
    privateRelay: {
      origin: ORIGIN,
      pairingRoute: ROUTE,
      capability: CAPABILITY,
      open,
    },
    ...overrides,
  });
  runtimes.push(control);
  return { control, forward, launchTunnel, open, closed };
}

interface RelayInit {
  method?: string;
  body?: unknown;
  cookie?: string;
  headers?: Record<string, string>;
  /** Defaults to the relay's own origin. `false` sends none. */
  origin?: string | false;
  base?: string;
}

function relay(control: RemoteRuntime, route: string, init: RelayInit = {}): Promise<Response> {
  const method = init.method ?? 'GET';
  return control.fetchPrivateRelay(
    new Request(`${init.base ?? ORIGIN}${route}`, {
      method,
      headers: {
        ...(init.cookie === undefined ? {} : { cookie: init.cookie }),
        ...(method === 'GET' || method === 'HEAD'
          ? {}
          : {
              'content-type': 'application/json',
              ...(init.origin === false ? {} : { origin: init.origin ?? ORIGIN }),
            }),
        ...init.headers,
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }),
  );
}

async function pair(control: RemoteRuntime, remote: RemoteAccess = control.remote) {
  const minted = remote.mintPairing()!;
  const claimed = await relay(control, '/api/remote/pair', {
    method: 'POST',
    body: { code: minted.code },
  });
  expect(claimed.status).toBe(202);
  const { requestId } = (await claimed.json()) as { requestId: string };
  expect(remote.approve(requestId)).toBe('approved');
  const redeemed = await relay(control, `/api/remote/pair/status?request=${requestId}`);
  const approval = (await redeemed.json()) as {
    status: string;
    hostPublicKey: string;
  };
  expect(approval.status).toBe('approved');
  return {
    approval,
    cookie: redeemed.headers.get('set-cookie')!.split(';')[0]!,
  };
}

describe('private relay mode', () => {
  it('opens through the carrier, binds no listener, and publishes no origin or tunnel', async () => {
    const { control, launchTunnel, open, closed } = await runtime();
    expect(open).not.toHaveBeenCalled();
    expect(await control.remote.enable()).toEqual({ ok: true });
    expect(open).toHaveBeenCalledOnce();
    expect(control.remote.state().status).toBe('on');
    expect(control.remote.tunnelPort()).toBeUndefined();
    expect(control.remote.publicOrigin()).toBeUndefined();
    expect(control.remote.state().publicUrl).toBeUndefined();
    expect(control.tunnelIntent()).toBeUndefined();
    expect(control.remote.passkeys().support()).toMatchObject({
      supported: false,
    });
    expect(await control.restoreTunnel({ hostname: 'remote.example.com' })).toMatchObject({ ok: false });
    expect(launchTunnel).not.toHaveBeenCalled();
    await control.remote.disable();
    expect(closed).toHaveBeenCalledOnce();
    expect((await relay(control, '/api/remote/pair/status?request=x')).status).toBe(503);
  });

  it('opens the owner-selected Cloud relay without an environment override or tunnel fallback', async () => {
    const close = vi.fn();
    const open = vi.fn(async () => ({ close }));
    const start = vi.fn(async () => ({
      url: `${ORIGIN}/approve?user_code=WXYZ2345`,
      userCode: 'WXYZ2345',
      expiresAt: 1000,
    }));
    const setup: NonNullable<RemoteRuntimeOptions['privateRelaySetup']> = {
      state: () => ({ linked: true, origin: ORIGIN }),
      start,
      finish: async () => 'linked',
      carrier: () => ({
        origin: ORIGIN,
        pairingRoute: ROUTE,
        capability: CAPABILITY,
        open,
      }),
    };
    const { control, launchTunnel } = await runtime({
      privateRelay: undefined,
      privateRelaySetup: setup,
    });
    const command = (op: string, body?: object, csrf = true) =>
      control.fetchLocal(
        new Request(`http://po.local/api/remote/relay/${op}`, {
          method: 'POST',
          headers: {
            ...(csrf ? { 'x-po-csrf': '1' } : {}),
            'content-type': 'application/json',
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      );
    expect((await command('start', { origin: ORIGIN }, false)).status).toBe(403);
    expect(start).not.toHaveBeenCalled();
    expect((await command('start', { origin: ORIGIN })).status).toBe(200);
    expect(start).toHaveBeenCalledWith(ORIGIN, undefined);
    expect((await command('finish')).status).toBe(200);
    expect(open).not.toHaveBeenCalled();
    open.mockRejectedValueOnce(new Error('Po Cloud refused this computer.'));
    expect((await command('enable')).status).toBe(502);
    expect(control.remote.mintPairing()).toBeUndefined();
    expect((await command('enable')).status).toBe(200);
    expect(control.remote.publicOrigin()).toBeUndefined();
    expect(control.remote.tunnelPort()).toBeUndefined();
    expect(launchTunnel).not.toHaveBeenCalled();
    expect(
      (
        await relay(control, '/api/remote/relay/finish', {
          method: 'POST',
          headers: { 'x-po-csrf': '1' },
        })
      ).status,
    ).toBe(404);
    // Set up from the cockpit, the relay is its own instance beside the tunnel's.
    const relayAccess = (control.remote as RemoteAccessRouter).instance('relay');
    await pair(control, relayAccess);
    await relayAccess.disable();
    expect(close).toHaveBeenCalledOnce();
  });
  it('keeps grant management local and stops authority before carrier shutdown', async () => {
    const grant = vi.fn(async () => Response.json({ enabled: false }));
    const stop = vi.fn(async () => undefined);
    const close = vi.fn();
    const unlink = vi.fn(async () => undefined);
    const { control } = await runtime({
      privateRelay: undefined,
      accountRelayGrant: grant,
      accountRelayStop: stop,
      privateRelaySetup: {
        state: () => ({ linked: true, origin: ORIGIN }),
        start: async () => ({ url: ORIGIN, userCode: 'code', expiresAt: 1000 }),
        finish: async () => 'linked',
        unlink,
        carrier: () => ({ origin: ORIGIN, pairingRoute: ROUTE, capability: CAPABILITY, open: async () => ({ close }) }),
      },
    });
    const command = (op: string, method = 'POST', csrf = true) =>
      control.fetchLocal(
        new Request('http://po.local/api/remote/relay/' + op, { method, headers: csrf ? { 'x-po-csrf': '1' } : {} }),
      );
    expect((await command('grant', 'POST', false)).status).toBe(403);
    expect(grant).not.toHaveBeenCalled();
    expect((await command('grant', 'GET')).status).toBe(200);
    expect((await command('grant')).status).toBe(200);
    expect((await command('enable')).status).toBe(200);
    expect((await relay(control, '/api/remote/relay/grant', { headers: { 'x-po-csrf': '1' } })).status).toBe(404);
    expect(grant).toHaveBeenCalledTimes(2);
    expect((await command('disable')).status).toBe(200);
    expect(stop).toHaveBeenCalledBefore(close);
    expect((await command('unlink')).status).toBe(200);
    expect(stop).toHaveBeenCalledTimes(2);
    expect(unlink).toHaveBeenCalledOnce();
  });

  it('reports the relay switched on and off, and reconnects it after a restart only while linked', async () => {
    let linked = true;
    const close = vi.fn();
    const open = vi.fn(async () => ({ close }));
    const changed = vi.fn();
    const { control } = await runtime({
      privateRelay: undefined,
      onRelayIntentChanged: changed,
      privateRelaySetup: {
        state: () => ({ linked, origin: ORIGIN }),
        start: async () => ({ url: `${ORIGIN}/approve`, userCode: 'WXYZ2345', expiresAt: 1000 }),
        finish: async () => 'linked',
        carrier: () => ({ origin: ORIGIN, pairingRoute: ROUTE, capability: CAPABILITY, open }),
      },
    });
    expect(await control.restoreRelay()).toEqual({ ok: true });
    expect(open).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenLastCalledWith(true);
    await (control.remote as RemoteAccessRouter).instance('relay').disable();
    expect(changed).toHaveBeenLastCalledWith(false);
    linked = false;
    expect((await control.restoreRelay()).ok).toBe(false);
    expect(open).toHaveBeenCalledOnce();
    // A runtime shutdown is not switching it off: the kept state survives.
    linked = true;
    await control.restoreRelay();
    changed.mockClear();
    await control.close();
    expect(changed).not.toHaveBeenCalled();
  });
  it('stays off with the reason when the carrier cannot open', async () => {
    const { control } = await runtime({
      privateRelay: {
        origin: ORIGIN,
        pairingRoute: ROUTE,
        capability: CAPABILITY,
        open: async () => {
          throw new Error('The broker refused this host.');
        },
      },
    });
    const result = await control.remote.enable();
    expect(result).toMatchObject({ ok: false });
    expect(control.remote.state().status).toBe('failed');
    expect(control.remote.mintPairing()).toBeUndefined();
    expect((await relay(control, '/api/remote/pair/status?request=x')).status).toBe(503);
  });

  it('carries the relay route and capability in the QR fragment, bound to the Cloud origin', async () => {
    const { control } = await runtime();
    await control.remote.enable();
    const url = new URL(control.remote.mintPairing()!.pairUrl);
    expect(url.origin).toBe(ORIGIN);
    expect(url.pathname).toBe('/pair');
    const fragment = new URLSearchParams(url.hash.slice(1));
    expect(fragment.getAll('relay')).toEqual([ROUTE]);
    expect(fragment.getAll('cap')).toEqual([CAPABILITY]);
    for (const key of ['c', 'k', 's', 'r']) expect(fragment.getAll(key)).toHaveLength(1);
    expect(fragment.has('p')).toBe(false);
    // Nothing a server sees: the route and capability are fragment-only.
    expect(url.search).toBe('');
  });

  it('refuses a relay and a private network together, and a malformed relay at construction', async () => {
    await expect(runtime({ lanTls: { address: '127.0.0.1', cert: 'x', key: 'y' } })).rejects.toThrow(
      /cannot both be on/u,
    );
    const base = {
      origin: ORIGIN,
      pairingRoute: ROUTE,
      capability: CAPABILITY,
      open: async () => ({ close() {} }),
    };
    for (const bad of [
      { ...base, origin: 'http://cloud.example.com' },
      { ...base, origin: `${ORIGIN}/path` },
      { ...base, origin: 'https://user:pw@cloud.example.com' },
      { ...base, pairingRoute: '/api/networks/org/relay' },
      { ...base, pairingRoute: `${ROUTE}/extra` },
      { ...base, pairingRoute: `${ROUTE}?x=1` },
      { ...base, capability: 'short' },
      { ...base, capability: `${CAPABILITY}=` },
    ])
      await expect(runtime({ privateRelay: bad })).rejects.toThrow();
  });

  it('answers exactly the Native bootstrap routes and the sealed gateway, and nothing else', async () => {
    const { control, forward } = await runtime();
    await control.remote.enable();
    const code = control.remote.mintPairing()!.code;
    const claimed = await relay(control, '/api/remote/pair', {
      method: 'POST',
      body: { code },
    });
    expect(claimed.status).toBe(202);
    const { requestId } = (await claimed.json()) as { requestId: string };
    expect((await relay(control, `/api/remote/pair/status?request=${requestId}`)).status).toBe(200);

    const closed: [string, string][] = [
      ['GET', '/'],
      ['GET', '/pair'],
      ['GET', '/api/remote'],
      ['POST', '/api/remote/enable'],
      ['POST', '/api/remote/codes'],
      ['POST', '/api/remote/pairing/x/approve'],
      ['GET', '/api/workspaces'],
      ['GET', '/api/network/capabilities'],
      ['GET', '/api/networks/n/relay'],
      ['GET', '/hosts/anything/api/x'],
      ['GET', '/mcp-file/abcdefghijklmnopqrstuvwxyzabcdefghijklmnopq'],
      ['POST', '/api/remote/passkeys/auth/begin'],
      ['GET', '/api/ws'],
      ['GET', '/api/remote/'],
      ['GET', '/api/remote/pa%69r'],
      ['GET', '/api/remote/pair/../'],
      ['GET', '/api/remote/pair/status/x'],
    ];
    for (const [method, route] of closed) {
      const response = await relay(control, route, {
        method,
        ...(method === 'POST' ? { body: {} } : {}),
      });
      expect(response.status, `${method} ${route}`).toBe(404);
    }
    expect(forward).not.toHaveBeenCalled();
  });

  it('keeps the origin and host rules the tunnel has, and takes no host from the client', async () => {
    const { control, forward } = await runtime();
    await control.remote.enable();
    const body = { code: 'whatever' };
    for (const origin of ['https://evil.example', 'http://cloud.example.com', `${ORIGIN}:8443`, false] as const) {
      const response = await relay(control, '/api/remote/pair', {
        method: 'POST',
        body,
        origin,
      });
      expect(response.status).toBe(403);
      expect(((await response.json()) as { error: string }).error).toMatch(/^Tunnel request refused: bad-origin/u);
    }
    // A host header the client writes is replaced by the relay's own, so it cannot change the rule.
    const spoofed = await relay(control, '/api/remote/pair', {
      method: 'POST',
      body,
      headers: { host: 'evil.example' },
    });
    expect(spoofed.status).not.toBe(403);
    // A request that is not on the relay origin is not for this host at all.
    for (const base of ['https://evil.example', 'http://cloud.example.com', `${ORIGIN}:8443`]) {
      expect(
        (
          await relay(control, '/api/remote/pair', {
            method: 'POST',
            body,
            base,
          })
        ).status,
      ).toBe(404);
    }
    expect((await relay(control, '/api/remote/pair#frag', { method: 'POST', body })).status).toBe(404);
    expect(forward).not.toHaveBeenCalled();
  });

  it('drops address claims and caller stamps the client writes', async () => {
    const { control, forward } = await runtime();
    await control.remote.enable();
    const code = control.remote.mintPairing()!.code;
    const claimed = await relay(control, '/api/remote/pair', {
      method: 'POST',
      body: { code },
      headers: {
        'cf-connecting-ip': '203.0.113.9',
        'x-forwarded-for': '203.0.113.9',
        'x-po-api-caller-locality': 'local',
      },
    });
    expect(claimed.status).toBe(202);
    // The pending request names no address the client supplied.
    const pending = control.remote.state(undefined, true).pending;
    expect(pending).toHaveLength(1);
    expect(JSON.stringify(pending)).not.toContain('203.0.113.9');
    expect(forward).not.toHaveBeenCalled();
  });

  it('refuses a body past the request limit without reading it into the host', async () => {
    const { control } = await runtime();
    await control.remote.enable();
    const oversized = await control.fetchPrivateRelay(
      new Request(`${ORIGIN}/api/remote/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: new Uint8Array(8 * 1024 * 1024 + 1),
      }),
    );
    expect(oversized.status).toBe(413);
  });

  it('pairs a phone, and its sealed requests meet the same remote stamps and gates as over a tunnel', async () => {
    const { control, forward } = await runtime();
    await control.remote.enable();
    const { approval, cookie } = await pair(control);
    // The cookie opens the sealed gateway only. Outside it the route list says not found, not unauthorized.
    expect((await relay(control, '/api/workspaces', { cookie })).status).toBe(404);
    const handshake = createClientHandshake();
    const channel = handshake.accept(approval.hostPublicKey)!;
    const opened = await relay(control, '/api/remote/channel', {
      method: 'POST',
      cookie,
      body: { scope: 'http', clientPublicKey: handshake.publicKey },
    });
    expect(opened.status).toBe(200);
    const sealedCall = async (method: string, target: string, headers: [string, string][] = []) => {
      const sealed = channel.seal(Buffer.from(JSON.stringify({ v: 1, method, target, headers })));
      if (!sealed.ok) throw new Error('Could not seal the request.');
      const response = await relay(control, '/api/remote/request', {
        method: 'POST',
        cookie,
        body: sealed.envelope,
      });
      expect(response.status).toBe(200);
      const answer = channel.open(await response.json());
      if (!answer.ok) throw new Error('Could not open the response.');
      const inner = JSON.parse(Buffer.from(answer.plaintext).toString('utf8')) as { status: number; body: string };
      return {
        status: inner.status,
        body: JSON.parse(Buffer.from(inner.body, 'base64').toString('utf8')) as unknown,
      };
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
    // An unpaired caller gets nowhere, and a forged cookie is no better.
    expect(
      (
        await relay(control, '/api/remote/request', {
          method: 'POST',
          body: {},
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await relay(control, '/api/remote/request', {
          method: 'POST',
          body: {},
          cookie: '__Host-po_device=forged',
        })
      ).status,
    ).toBe(401);
  });

  it('ends every paired session when remote access closes, and keeps them out when it is off', async () => {
    const { control } = await runtime();
    await control.remote.enable();
    const { cookie } = await pair(control);
    expect(control.remote.authorize(cookie.split('=')[1])).toBeDefined();
    await control.remote.disable();
    expect(control.remote.authorize(cookie.split('=')[1])).toBeUndefined();
    expect(
      (
        await relay(control, '/api/remote/request', {
          method: 'POST',
          cookie,
          body: {},
        })
      ).status,
    ).toBe(503);
  });

  describe('Cloud account streams', () => {
    const caller = {
      issuer: ORIGIN,
      org: 'org-1',
      subject: 'linker-1',
      hostId: 'host',
      protocolVersion: 1,
      linkBinding: 'binding',
      enrollmentGeneration: 'generation',
      deviceAdmissionId: 'phone-1',
      grantEpoch: 'epoch',
    } as const;
    const scope = {
      view: true,
      send: true,
      start: true,
      reviewApprovals: false,
      workspaces: [{ workspaceId: 'w1', sessionIds: ['s1'] }],
    };
    function scoped(options: Partial<RemoteRuntimeOptions> = {}) {
      return runtime({
        accountRelayScope: (principal) => (principal.grantEpoch === caller.grantEpoch ? scope : undefined),
        ...options,
      });
    }
    const cloud = (control: RemoteRuntime, route: string, method = 'GET', headers = {}) =>
      control.fetchCloudRelay(
        new Request(`${ORIGIN}${route}`, {
          method,
          headers,
          ...(method === 'POST' ? { body: '{}' } : {}),
        }),
        caller,
      );

    it('forwards scoped reads, starts and sends as a member, not a federated owner', async () => {
      const { control, forward } = await scoped();
      await control.remote.enable();
      for (const [path, method] of [
        ['/api/workspaces', 'GET'],
        ['/api/workspaces/w1/sessions', 'GET'],
        ['/api/workspaces/w1/sessions', 'POST'],
        ['/api/workspaces/w1/sessions/s1/submit', 'POST'],
        ['/api/workspaces/w1/sessions/s1', 'GET'],
      ] as const) {
        expect((await cloud(control, path, method)).status).toBe(200);
      }
      const stamped = forward.mock.calls.at(-1)![0];
      expect(stamped.headers.get('x-po-api-caller-locality')).toBe('remote');
      expect(stamped.headers.get('x-po-api-caller-federation')).toBeNull();
      expect(JSON.parse(stamped.headers.get('x-po-api-caller-account-relay')!)).toEqual(caller);
      expect(control.remote.trustedDeviceOf(caller.deviceAdmissionId)).toBeUndefined();
    });

    it('fails closed without a grant or matching epoch, and returns no selection metadata in permissions', async () => {
      const { control, forward } = await scoped();
      await control.remote.enable();
      expect(
        (await control.fetchCloudRelay(new Request(ORIGIN + '/api/workspaces'), { ...caller, grantEpoch: 'old' }))
          .status,
      ).toBe(403);
      const missing = await runtime();
      await missing.control.remote.enable();
      expect((await cloud(missing.control, '/api/workspaces')).status).toBe(403);
      expect(await (await cloud(control, '/api/relay/permissions')).json()).toEqual({
        view: true,
        send: true,
        start: true,
        reviewApprovals: false,
      });
      expect(forward).not.toHaveBeenCalled();
    });

    it('cancels only the disconnected device streams, then aborts the rest on stop', async () => {
      const { control, forward } = await scoped();
      await control.remote.enable();
      const cancel = vi.fn();
      forward.mockImplementation(async () => new Response(new ReadableStream({ cancel })));
      const first = await cloud(control, '/api/workspaces');
      const second = await control.fetchCloudRelay(new Request(ORIGIN + '/api/workspaces'), {
        ...caller,
        deviceAdmissionId: 'phone-2',
      });
      control.revokeCloudRelay('device_disconnected', caller.deviceAdmissionId);
      expect(cancel).toHaveBeenCalledOnce();
      expect(forward.mock.calls[0]![0].signal.aborted).toBe(true);
      expect(forward.mock.calls[1]![0].signal.aborted).toBe(false);
      await expect(first.text()).rejects.toThrow('device_disconnected');
      await control.remote.disable();
      expect(cancel).toHaveBeenCalledTimes(2);
      await expect(second.text()).rejects.toThrow('host_stopped');
    });

    it('cancels a pending upload before dispatch and rejects a duplicate in-flight request id', async () => {
      const cancel = vi.fn();
      const { control, forward } = await scoped();
      await control.remote.enable();
      const target = ORIGIN + '/api/workspaces/w1/sessions';
      const pending = control.fetchCloudRelay(
        new Request(target, { method: 'POST', body: new ReadableStream({ cancel }), duplex: 'half' }),
        caller,
        'request-1',
      );
      const duplicate = await control.fetchCloudRelay(new Request(target), caller, 'request-1');
      expect(duplicate.status).toBe(409);
      control.revokeCloudRelay('grant_revoked');
      await expect(pending).rejects.toThrow('grant_revoked');
      expect(cancel).toHaveBeenCalledOnce();
      expect(forward).not.toHaveBeenCalled();
    });

    it('overwrites any stamp or cookie the stream carries', async () => {
      const { control, forward } = await scoped();
      await control.remote.enable();
      await cloud(control, '/api/workspaces', 'GET', {
        cookie: 'po_device=x',
        'x-po-api-caller-access': 'owner',
        'x-po-api-caller-account-relay': JSON.stringify({ ...caller, grantEpoch: 'forged' }),
        'x-po-api-caller-federation': 'forged',
        'x-po-api-caller-device-id': 'paired',
        'x-po-api-caller-step-up': 'verified',
      });
      const stamped = forward.mock.calls[0]![0];
      expect(stamped.headers.get('cookie')).toBeNull();
      expect(stamped.headers.get('x-po-api-caller-federation')).toBeNull();
      expect(JSON.parse(stamped.headers.get('x-po-api-caller-account-relay')!)).toEqual(caller);
      expect(stamped.headers.get('x-po-api-caller-access')).toBe('member');
      expect(stamped.headers.get('x-po-api-caller-device-id')).toBe(caller.deviceAdmissionId);
      expect(stamped.headers.get('x-po-api-caller-step-up')).toBe('unavailable');
    });

    it.each([
      ['/api/workspaces', 'POST'],
      ['/api/workspaces/w1', 'DELETE'],
      ['/api/workspaces/w1/sessions/s1/access', 'PUT'],
      ['/api/workspaces/w1/sessions/s1/plugins/files', 'GET'],
      ['/api/client-devices', 'GET'],
      ['/api/directories/browse', 'GET'],
      ['/api/plugins/space/sessions/s1/file', 'GET'],
      ['/api/plugins/po/logins', 'GET'],
      ['/api/plugins/po/logins', 'DELETE'],
      ['/api/remote', 'GET'],
      ['/api/remote/pair', 'POST'],
      ['/api/remote/trusted-devices/d1', 'DELETE'],
      ['/api/workspaces/w1/..%2f..%2fremote', 'GET'],
      ['/api/workspaces/%2e%2e/%2e%2e/remote', 'GET'],
      ['/api/../remote', 'GET'],
      ['/api/workspaces//sessions', 'GET'],
      ['/api/network/peers', 'GET'],
      ['/api/networks/n1/roster', 'GET'],
      ['/api/auth/session', 'GET'],
      ['/api/owner/relay-computers', 'GET'],
      ['/api/plugins/po/logins', 'POST'],
      ['/api/settings/value', 'PUT'],
      ['/api/workspaces/w1/sessions/s1/plugins/computer-use/activate', 'POST'],
      ['/api/plugins/session-peer/link/accept', 'POST'],
      ['/api/workspaces', 'OPTIONS'],
      ['/', 'GET'],
    ])('denies administration, step-up actions and odd spellings %s %s', async (route, method) => {
      const { control, forward } = await scoped();
      await control.remote.enable();
      expect((await cloud(control, route, method)).status).toBe(403);
      expect(forward).not.toHaveBeenCalled();
    });

    describe('chat protocol door', () => {
      const SOCKET = '/api/workspaces/w1/sessions/s1/ws';
      const prefixed = (text: string): Uint8Array => {
        const body = new TextEncoder().encode(text);
        const out = new Uint8Array(4 + body.byteLength);
        new DataView(out.buffer).setUint32(0, body.byteLength);
        out.set(body, 4);
        return out;
      };
      const door = (control: RemoteRuntime, selected: string | null, body: ReadableStream<Uint8Array> | null) =>
        control.fetchCloudRelay(
          new Request(`${ORIGIN}/api/remote/protocol`, {
            method: 'POST',
            headers: selected === null ? {} : { 'x-po-relay-protocol': selected },
            ...(body === null ? {} : { body, duplex: 'half' as const }),
          }),
          caller,
        );
      function streamBody() {
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start(started) {
            controller = started;
          },
        });
        return { body, push: (text: string) => controller.enqueue(prefixed(text)) };
      }

      it('admits one exact session socket, streams frames both ways and closes when the request ends', async () => {
        const received: string[] = [];
        const closed = vi.fn();
        let link: ProtocolLink | undefined;
        const acceptCloudChat = vi.fn((_path: string, opened: ProtocolLink) => {
          link = opened;
          opened.onMessage((message) => received.push(new TextDecoder().decode(message)));
          opened.onClose(closed);
          return true;
        });
        const { control, forward } = await scoped({ acceptCloudChat });
        await control.remote.enable();
        const { body, push } = streamBody();
        const response = await door(control, SOCKET, body);
        expect(response.status).toBe(200);
        expect(response.headers.get('x-po-relay-protocol')).toBe('1');
        push('{"type":"hello"}');
        await vi.waitFor(() => expect(received).toEqual(['{"type":"hello"}']));
        expect(acceptCloudChat).toHaveBeenCalledWith(SOCKET, expect.anything(), caller, undefined);
        link!.send(new TextEncoder().encode('{"type":"state"}'));
        const reader = response.body!.getReader();
        const first = await reader.read();
        expect(new TextDecoder().decode(first.value!.subarray(4))).toBe('{"type":"state"}');
        await reader.cancel();
        await vi.waitFor(() => expect(closed).toHaveBeenCalled());
        expect(forward).not.toHaveBeenCalled();
      });

      it('admits the scoped host socket without waking anything', async () => {
        const acceptCloudChat = vi.fn(() => true);
        const { control, forward } = await scoped({ acceptCloudChat });
        await control.remote.enable();
        const { body, push } = streamBody();
        expect((await door(control, '/api/ws', body)).status).toBe(200);
        push('{"type":"hello"}');
        await vi.waitFor(() =>
          expect(acceptCloudChat).toHaveBeenCalledWith('/api/ws', expect.anything(), caller, undefined),
        );
        expect(forward).not.toHaveBeenCalled();
      });

      it('admits exactly 21 of 37 sessions over both HTTP and socket ingress without reviving them', async () => {
        const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => prefix + i);
        const launch = ids('launch', 7),
          engineering = ids('engineering', 14);
        const fixture = [
          { workspaceId: 'launch', sessionIds: [...launch, 'partner-pricing'] },
          { workspaceId: 'engineering', sessionIds: engineering },
          { workspaceId: 'personal', sessionIds: ids('personal', 7) },
          { workspaceId: 'clients', sessionIds: ids('clients', 8) },
        ];
        const grant = {
          ...scope,
          send: false,
          start: false,
          workspaces: [
            { workspaceId: 'launch', sessionIds: launch },
            { workspaceId: 'engineering', sessionIds: engineering },
          ],
        };
        const { control, forward } = await scoped({ accountRelayScope: () => grant, acceptCloudChat: () => true });
        await control.remote.enable();
        const admitted: string[] = [];
        for (const workspace of fixture)
          for (const id of workspace.sessionIds) {
            const path = '/api/workspaces/' + workspace.workspaceId + '/sessions/' + id;
            const response = await cloud(control, path);
            const socket = await door(control, path + '/ws', streamBody().body);
            expect(socket.status).toEqual(response.status);
            if (response.ok) admitted.push(id);
            else expect(response.status).toBe(404);
            await response.body?.cancel();
            await socket.body?.cancel();
          }
        expect(admitted).toEqual([...launch, ...engineering]);
        expect(forward).toHaveBeenCalledTimes(21);
        for (const path of [
          '/api/workspaces/launch/sessions/engineering0',
          '/api/workspaces/launch/sessions/missing',
          '/api/workspaces/launch/sessions/partner-pricing',
        ])
          expect((await cloud(control, path)).status).toBe(404);
        for (const path of [
          '/api/workspaces/launch/sessions',
          '/api/workspaces/launch/sessions/launch0/revive',
          '/api/workspaces/launch/sessions/launch0/submit',
        ])
          expect((await cloud(control, path, 'POST')).status).toBe(404);
      });

      it.each(['/api/ws', SOCKET])('immediately closes an active %s on revocation', async (path) => {
        const closed = vi.fn();
        const admitted = vi.fn();
        const { control } = await scoped({
          acceptCloudChat: (_, link) => {
            admitted(link);
            link.onClose(closed);
            return true;
          },
        });
        await control.remote.enable();
        const { body, push } = streamBody();
        const response = await door(control, path, body);
        push('{"type":"hello"}');
        await vi.waitFor(() => expect(admitted).toHaveBeenCalledOnce());
        control.revokeCloudRelay('grant_revoked');
        await expect(response.text()).rejects.toThrow('grant_revoked');
        expect(closed).toHaveBeenCalledOnce();
      });

      it.each([
        ['no protocol header', null],
        ['a workspace socket', '/api/workspaces/w1/ws'],
        ['an encoded id', '/api/workspaces/w1/sessions/%73/ws'],
        ['a dot id', '/api/workspaces/w1/sessions/../ws'],
        ['a trailing path', `${SOCKET}/x`],
        ['a query', `${SOCKET}?a=1`],
      ])('refuses %s', async (_name, selected) => {
        const acceptCloudChat = vi.fn(() => true);
        const { control } = await scoped({ acceptCloudChat });
        await control.remote.enable();
        const response = await door(control, selected, streamBody().body);
        expect(response.status).toBe(400);
        expect(acceptCloudChat).not.toHaveBeenCalled();
      });

      it('stays closed without an acceptor, and for ordinary relay traffic', async () => {
        const acceptCloudChat = vi.fn(() => true);
        const { control } = await scoped({ acceptCloudChat });
        await control.remote.enable();
        const ordinary = await relay(control, '/api/remote/protocol', {
          method: 'POST',
          headers: { 'x-po-relay-protocol': SOCKET },
        });
        expect(ordinary.status).toBe(401);
        expect(acceptCloudChat).not.toHaveBeenCalled();
        const closedRuntime = await scoped();
        await closedRuntime.control.remote.enable();
        expect((await door(closedRuntime.control, SOCKET, streamBody().body)).status).toBe(503);
      });

      it('ends the link on an oversized first frame', async () => {
        const closed = vi.fn();
        const acceptCloudChat = vi.fn((_path: string, opened: ProtocolLink) => {
          opened.onClose(closed);
          return true;
        });
        const { control } = await scoped({ acceptCloudChat });
        await control.remote.enable();
        const { body, push } = streamBody();
        const response = await door(control, SOCKET, body);
        push('x'.repeat(9 * 1024));
        await response.body!.getReader().read();
        expect(acceptCloudChat).not.toHaveBeenCalled();
      });
    });

    it('answers nothing while the relay is closed or for another origin', async () => {
      const { control, forward } = await scoped();
      expect((await cloud(control, '/api/workspaces')).status).toBe(503);
      await control.remote.enable();
      const other = await control.fetchCloudRelay(new Request('https://other.example.com/api/workspaces'), caller);
      expect(other.status).toBe(404);
      expect(forward).not.toHaveBeenCalled();
    });

    it('does not let ordinary relay traffic or its headers reach the Cloud stamps', async () => {
      const { control, forward } = await scoped();
      await control.remote.enable();
      const response = await relay(control, '/api/workspaces', {
        headers: {
          'x-po-api-caller-access': 'owner',
          'x-po-api-caller-account-relay': JSON.stringify({ ...caller, grantEpoch: 'forged' }),
          'x-po-api-caller-federation': 'forged',
          'x-po-cloud-caller': JSON.stringify(caller),
        },
      });
      expect(response.status).toBe(404);
      expect(forward).not.toHaveBeenCalled();
    });
  });

  it('answers 503 when the runtime was built without a relay', async () => {
    const { control } = await runtime({ privateRelay: undefined });
    expect((await relay(control, '/api/remote/pair/status?request=x')).status).toBe(503);
  });
});
