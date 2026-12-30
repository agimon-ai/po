import { spawn } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import type { AuthPairingIdentity } from '@agimon-ai/po-core';
import type { CallerAccess, HostTeam } from '@agimon-ai/po-core/packageApi';
import type { ServerTelemetry } from '@agimon-ai/po-core/serverTelemetry';
import { createNodePlatform, NodeExecutionEnv, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { attestationBytes } from '@agimon-ai/po-web-security';
import { createClientHandshake as rawCreateClientHandshake } from '@agimon-ai/po-web-security/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';

import { DEVICE_REGISTER_TAG, DEVICE_STEP_UP_TAG } from '../../../src/exports/remoteContract';
import type { TunnelStartResult } from '../../../src/exports/remoteContract';
import { deviceRegisterFields, deviceStepUpFields } from '../../../src/services/deviceTrust';
import type { DevProxyTransport } from '../../../src/services/devProxyForward';
import { createDevProxyStoreAsync } from '../../../src/services/devProxyStore';
import { PAIRING_PAGE_MARKER } from '../../../src/services/pairingPage';
import type { PublicFileShareFileSystem } from '../../../src/services/publicFileShares';
import { createRemoteAccess } from '../../../src/services/remoteAccess';
import { createRemoteAccessStoreAsync, defaultRemoteStateDir } from '../../../src/services/remoteAccessStore';
import { SETTINGS_FILE } from '../../../src/services/remoteAccessStore/remoteAccessRecords';
import {
  createRemoteRuntime,
  type RemoteRequestListener,
  type RemoteRuntime,
  type RemoteRuntimeOptions,
  type RemoteServerTlsOptions,
  type RemoteWebSocketServerOptions,
} from '../../../src/services/remoteRuntime';
import type { TunnelHealthEvent } from '../../../src/services/tunnelProcess';
import { asyncContext, hostCrypto } from '../hostCrypto';

const nodePlatform = createNodePlatform();
const hostPath = nodePlatform.path;
const hostProcess = nodePlatform.hostProcess;

const PUBLIC_HOST = 'remote.example.com';
const PUBLIC_ORIGIN = `https://${PUBLIC_HOST}`;
const ACCOUNT_COOKIE = 'account=opaque';
const REGISTRATION_TOKEN = 'isolated-registration-token';
const trust = { publicKey: Buffer.alloc(32, 7).toString('base64url'), revision: 1 };
const createClientHandshake = () => rawCreateClientHandshake(NodeWebSecurityCryptoLive);
const homes: string[] = [];
const runtimes: RemoteRuntime[] = [];
const protocols: WebSocketServer[] = [];
const frontends: Server[] = [];

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
  await Promise.all(protocols.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(frontends.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

const nodeDevProxyTransport: DevProxyTransport = (input) =>
  new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: input.host,
        port: input.port,
        path: input.path,
        method: input.method,
        headers: input.headers,
        signal: input.signal,
      },
      (incoming) => {
        const status = incoming.statusCode;
        const empty = status === 204 || status === 304;
        if (empty) incoming.resume();
        resolve({
          status,
          headers: incoming.headers,
          body: empty ? null : (Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>),
        });
      },
    );
    request.once('error', reject);
    if (input.body === null) {
      request.end();
      return;
    }
    Readable.fromWeb(input.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>)
      .on('error', reject)
      .pipe(request);
  });

const nodePublicFileShareFs: PublicFileShareFileSystem = {
  realpath: fsPromises.realpath,
  lstat: fsPromises.lstat,
  async openReadOnlyNoFollow(filePath) {
    const handle = await fsPromises.open(filePath, fsPromises.constants.O_RDONLY | fsPromises.constants.O_NOFOLLOW);
    return {
      stat: () => handle.stat(),
      close: () => handle.close(),
      stream: (size) =>
        Readable.toWeb(handle.createReadStream({ start: 0, end: size - 1 })) as unknown as ReadableStream<Uint8Array>,
    };
  },
};

async function runtime(
  forward: (request: Request) => Promise<Response> = async () => Response.json({ ok: true }),
  overrides: Partial<RemoteRuntimeOptions> = {},
): Promise<RemoteRuntime> {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-remote-test-'));
  homes.push(homeDirectory);
  const stateDir = defaultRemoteStateDir(hostPath, overrides.homeDirectory ?? homeDirectory);
  const env = new NodeExecutionEnv({ cwd: homeDirectory });
  const value = createRemoteRuntime({
    asyncContext,
    hostCrypto,
    webSecurityCrypto: NodeWebSecurityCryptoLive,
    path: hostPath,
    remoteAccessStore: await createRemoteAccessStoreAsync(env, { path: hostPath, stateDir }, BACKGROUND_CONTEXT),
    devProxyStore: await createDevProxyStoreAsync(env, { path: hostPath, stateDir }, BACKGROUND_CONTEXT),
    devProxyTransport: nodeDevProxyTransport,
    hostProcess,
    tunnelFs: fsPromises,
    tunnelSyncFs: fs,
    tailcatFs: fsPromises,
    publicFileShareFs: nodePublicFileShareFs,
    createRemoteServer: (onRequest, tls) =>
      tls === undefined ? createServer(onRequest) : createHttpsServer(tls, onRequest),
    createWebSocketServer: (options) => new WebSocketServer(options),
    createWebSocket: (target, protocols, options) =>
      protocols === undefined || protocols.length === 0
        ? new WebSocket(target, options)
        : new WebSocket(target, [...protocols], options),
    homeDirectory,
    registrationToken: REGISTRATION_TOKEN,
    bundleTrust: () => trust,
    onNotice: () => undefined,
    forward,
    // Stands in for the protocol host: every relayed frame comes straight back.
    acceptProtocol: (_pathname, link) => {
      link.onMessage((message) => link.send(message));
      return true;
    },
    launchTunnel: async ({ acceptOrigin }) => {
      acceptOrigin?.(PUBLIC_ORIGIN);
      return { ok: true, publicOrigin: PUBLIC_ORIGIN, stop: async () => undefined };
    },
    ...overrides,
  });
  runtimes.push(value);
  return value;
}

function local(
  runtime: RemoteRuntime,
  path: string,
  method = 'GET',
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return runtime.fetchLocal(
    new Request(`http://po.local${path}`, {
      method,
      headers: { ...extraHeaders, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

function tunnel(
  port: number,
  route: string,
  method = 'GET',
  body?: unknown,
  cookie?: string,
  includeOrigin = true,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const form = body instanceof URLSearchParams;
    const encodedBody = body === undefined ? undefined : form ? body.toString() : JSON.stringify(body);
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: route,
        method,
        agent: false,
        headers: {
          host: PUBLIC_HOST,
          ...(cookie === undefined ? {} : { cookie }),
          ...(method === 'GET'
            ? {}
            : {
                ...(includeOrigin ? { origin: PUBLIC_ORIGIN } : {}),
                'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
              }),
          ...extraHeaders,
        },
      },
      async (response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of response) chunks.push(Buffer.from(chunk));
        const headers = new Headers();
        for (const [name, value] of Object.entries(response.headers))
          if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
        resolve(
          new Response(Buffer.concat(chunks), {
            status: response.statusCode,
            headers,
          }),
        );
      },
    );
    request.on('error', reject);
    request.end(encodedBody);
  });
}

describe('Tunnel availability', () => {
  it('(a-c) keeps state() synchronous, honours PO_TAILCAT off PATH, and sees cloudflared installed mid-session', async () => {
    const onPath = fs.mkdtempSync(path.join(os.tmpdir(), 'po-remote-path-'));
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'po-remote-bin-'));
    homes.push(onPath, elsewhere);
    const executable = (file: string): void => {
      fs.writeFileSync(file, '');
      fs.chmodSync(file, 0o700);
    };
    executable(path.join(elsewhere, 'tailcat'));
    const control = await runtime(undefined, {
      environment: { PATH: onPath, PO_TAILCAT: path.join(elsewhere, 'tailcat') },
    });
    const check = async () =>
      ((await (await local(control, '/api/remote?refresh=1')).json()) as { state: { available?: unknown } }).state;
    expect((await check()).available).toEqual({ cloudflared: false, tailcat: true });
    const state = control.remote.state();
    expect(state).not.toBeInstanceOf(Promise);
    expect(state).toMatchObject({ transport: 'tunnel', available: { cloudflared: false, tailcat: true } });
    executable(path.join(onPath, 'cloudflared'));
    expect((await check()).available).toEqual({ cloudflared: true, tailcat: true });
    expect(control.remote.state().available).toEqual({ cloudflared: true, tailcat: true });
  });
});

describe('Tailcat ingress', () => {
  it('points tailcat at a loopback listener that answers only the native routes', async () => {
    const launches: { port: number; allow?: readonly string[] }[] = [];
    const forward = vi.fn(async () => Response.json({ ok: true }));
    const notices: string[] = [];
    const control = await runtime(forward, {
      onNotice: (message) => notices.push(message),
      launchTunnel: async ({ port, allow }) => {
        launches.push({ port, allow });
        return { ok: true, publicOrigin: `tc${'x'.repeat(30)}`, stop: async () => undefined };
      },
    });
    await control.remote.updateSettings({ tunnel: { kind: 'tailcat' } });
    expect(await control.remote.enable()).toEqual({ ok: true });
    const port = control.remote.tunnelPort()!;
    expect(launches).toEqual([{ port, allow: [] }]);
    const headers = { host: 'tailcat.invalid', origin: 'https://tailcat.invalid' };
    for (const [method, route] of [
      ['GET', '/pair'],
      ['GET', '/api/health'],
      ['POST', '/api/plugins/example'],
    ] as const)
      expect(
        (await tunnel(port, route, method, method === 'GET' ? undefined : {}, undefined, true, headers)).status,
      ).toBe(404);
    expect(forward).not.toHaveBeenCalled();
    const { code } = control.remote.mintPairing()!;
    expect((await tunnel(port, '/api/remote/pair', 'POST', { code }, undefined, true, headers)).status).toBe(202);
    const exposed = JSON.stringify([control.tunnelIntent(), control.remote.state(undefined, true), notices]);
    expect(exposed).not.toContain('tcxxx');
  });
});

describe('Tailscale Serve ingress', () => {
  const hostname = 'po-test.example-tailnet.ts.net';
  const origin = `https://${hostname}`;
  /** Reaches the Serve backend the way Tailscale's proxy would, so the self-test runs end to end. */
  const throughServe = async (url: string) => {
    const target = new URL(url);
    const response = await tunnel(7543, target.pathname, 'GET', undefined, undefined, true, { host: target.host });
    return { status: response.status, body: await response.text() };
  };

  it('requires explicit enable and preserves the proxy authority without trusting forwarded headers', async () => {
    const forward = vi.fn(async () => Response.json({ ok: true }));
    const host = 'po.example:8443';
    const origin = 'https://' + host;
    const control = await runtime(forward, {
      environment: { PO_REMOTE_PUBLIC_ORIGIN: origin },
      probeServe: throughServe,
    });
    expect(control.remote.publicOrigin()).toBeUndefined();
    expect(await control.remote.enable()).toEqual({ ok: true });
    expect(control.remote.mintPairing()?.pairUrl).toContain(origin + '/pair#');
    expect(control.tunnelIntent()).toBeUndefined();
    const headers = { host, origin, 'x-forwarded-host': host, 'x-forwarded-proto': 'https' };
    expect(
      (await tunnel(7543, '/pair', 'GET', undefined, undefined, true, { ...headers, host: 'wrong.example' })).status,
    ).toBe(403);
    expect(
      (
        await tunnel(7543, '/api/remote/pair', 'POST', {}, undefined, true, {
          ...headers,
          origin: 'https://wrong.example',
        })
      ).status,
    ).toBe(403);
    expect((await tunnel(7543, '/api/remote/enable', 'POST', {}, undefined, true, headers)).status).toBe(401);
    expect(forward).not.toHaveBeenCalled();
  });

  it('binds only the fixed loopback backend and requires the canonical origin and device admission', async () => {
    const launchTunnel = vi.fn();
    const forward = vi.fn(async () => Response.json({ ok: true }));
    const notices: string[] = [];
    const control = await runtime(forward, {
      environment: { PO_TAILSCALE_SERVE_HOSTNAME: hostname },
      launchTunnel,
      probeServe: throughServe,
      onNotice: (message) => notices.push(message),
    });
    expect(await control.remote.enable()).toEqual({ ok: true });
    const port = control.remote.tunnelPort()!;
    expect(port).toBe(7543);
    expect(launchTunnel).not.toHaveBeenCalled();
    expect(control.tunnelIntent()).toBeUndefined();
    expect((await control.restoreTunnel({ hostname })).ok).toBe(false);
    expect((await tunnel(port, '/pair', 'GET', undefined, undefined, true, { host: hostname })).status).toBe(200);
    expect((await tunnel(port, '/pair')).status).toBe(403);
    expect((await tunnel(port, '/api/remote/pair', 'POST', {}, undefined, true, { host: hostname })).status).toBe(403);
    expect(notices.filter((message) => message.startsWith('tunnel pairing claim refused'))).toEqual([
      'tunnel pairing claim refused: bad-origin',
    ]);
    expect((await tunnel(port, '/api/health', 'GET', undefined, undefined, true, { host: hostname })).status).toBe(401);
    const federation = await tunnel(port, '/api/plugins/example', 'POST', {}, undefined, true, {
      host: hostname,
      origin,
    });
    expect(federation.status).toBe(401);
    const relay = new WebSocket(`ws://127.0.0.1:${port}/api/networks/test/relay`, {
      headers: { host: hostname, origin },
    });
    await expect(once(relay, 'open')).rejects.toThrow('Unexpected server response: 403');
    expect(
      (await tunnel(port, '/api/remote/approve', 'POST', {}, undefined, true, { host: hostname, origin })).status,
    ).toBe(401);
    expect(forward).not.toHaveBeenCalled();
    const pairing = control.remote.mintPairing();
    expect(pairing?.pairUrl).toContain(`${origin}/pair#`);
    const response = await tunnel(port, '/api/remote/pair', 'POST', { code: pairing!.code }, undefined, true, {
      host: hostname,
      origin,
      'cf-connecting-ip': '192.0.2.10',
    });
    expect(response.status).toBe(202);
    expect(control.remote.state(undefined, true).pending).toMatchObject([{ edgeIp: 'unknown' }]);
    const { requestId } = (await response.json()) as { requestId: string };
    expect(
      (
        await local(
          control,
          `/api/remote/pairing/${control.remote.state(undefined, true).pending[0]!.approvalRef}/approve`,
          'POST',
        )
      ).status,
    ).toBe(200);
    const redeemed = await tunnel(
      port,
      `/api/remote/pair/status?request=${requestId}`,
      'GET',
      undefined,
      undefined,
      true,
      {
        host: hostname,
      },
    );
    const setCookie = redeemed.headers.get('set-cookie');
    expect(setCookie).toMatch(/^__Host-po_device=.*Secure/);
    const cookie = setCookie!.split(';')[0]!;
    const { hostPublicKey } = (await redeemed.json()) as { hostPublicKey: string };
    // Each browser socket uses a new protocol channel, including when reconnecting with the same device cookie.
    for (const t of ['first', 'reconnect']) {
      const handshake = createClientHandshake();
      const channel = handshake.accept(hostPublicKey)!;
      const admission = await tunnel(
        port,
        '/api/remote/channel',
        'POST',
        { scope: 'protocol', clientPublicKey: handshake.publicKey },
        cookie,
        true,
        { host: hostname, origin },
      );
      expect(admission.status).toBe(200);
      const socket = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, { headers: { host: hostname, origin, cookie } });
      try {
        await once(socket, 'open');
        const data = channel.seal(Buffer.from(JSON.stringify({ t })));
        if (!data.ok) throw new Error('Could not seal the test frame.');
        const response = once(socket, 'message');
        socket.send(JSON.stringify(data.envelope));
        const [message] = (await response) as [Buffer];
        const opened = channel.open(JSON.parse(message.toString('utf8')));
        if (!opened.ok) throw new Error('Could not open the echoed frame.');
        expect(JSON.parse(Buffer.from(opened.plaintext).toString('utf8'))).toEqual({ t });
      } finally {
        if (socket.readyState !== WebSocket.CLOSED) {
          const closed = once(socket, 'close');
          socket.close();
          await closed;
        }
      }
    }
    await control.remote.disable();
    await expect(tunnel(port, '/pair')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  it.each(['', 'https://po-test.example-tailnet.ts.net', 'po-test.example-tailnet.ts.net:443', 'po.example.com'])(
    'rejects invalid operator configuration %j before binding',
    async (value) => {
      await expect(runtime(undefined, { environment: { PO_TAILSCALE_SERVE_HOSTNAME: value } })).rejects.toThrow(
        'PO_TAILSCALE_SERVE_HOSTNAME must be the exact device DNS name',
      );
    },
  );

  it('refuses listener startup when the borrowed federation authority fails', async () => {
    const openAuthority = vi.fn(async () => {
      throw new Error('authority unavailable');
    });
    const launchTunnel = vi.fn();
    const control = await runtime(undefined, {
      launchTunnel,
      federationPlatform: {
        crypto: NodeWebSecurityCryptoLive,
        openAuthority,
        sqlite: createNodePlatform().sqlite,
        fetch,
        publicKey: () => 'key',
        attest: () => 'signature',
        resolve: async () => undefined,
      },
    });
    expect(await control.remote.enable()).toMatchObject({ ok: false });
    expect(openAuthority).toHaveBeenCalledWith(
      path.join(defaultRemoteStateDir(hostPath, homes.at(-1)!), 'federation.sqlite'),
    );
    expect(launchTunnel).not.toHaveBeenCalled();
    expect(control.remote.tunnelPort()).toBeUndefined();
  });

  it('turns Serve on from the setting after the end-to-end check, and keeps the intent', async () => {
    const launchTunnel = vi.fn();
    const control = await runtime(undefined, { launchTunnel, probeServe: throughServe });
    await control.remote.updateSettings({ tunnel: { kind: 'tailscale', hostname } });
    expect(await control.remote.enable()).toEqual({ ok: true });
    expect(control.remote.tunnelPort()).toBe(7543);
    expect(launchTunnel).not.toHaveBeenCalled();
    expect(control.tunnelIntent()).toEqual({ hostname });
    expect(control.remote.mintPairing()?.pairUrl).toContain(`${origin}/pair#`);
  });

  it('lets the environment override win over the setting', async () => {
    const control = await runtime(undefined, {
      environment: { PO_TAILSCALE_SERVE_HOSTNAME: hostname },
      probeServe: throughServe,
    });
    await control.remote.updateSettings({ tunnel: { kind: 'tailscale', hostname: 'other.example-tailnet.ts.net' } });
    expect(await control.remote.enable()).toEqual({ ok: true });
    expect(control.remote.mintPairing()?.pairUrl).toContain(`${origin}/pair#`);
  });

  it.each([200, 530])('leaves the connection off when /api/health answers %i through Serve', async (status) => {
    const control = await runtime(undefined, {
      probeServe: async (url) => (url.endsWith('/api/health') ? { status, body: '' } : throughServe(url)),
    });
    await control.remote.updateSettings({ tunnel: { kind: 'tailscale', hostname } });
    expect((await control.remote.enable()).ok).toBe(false);
    expect(control.remote.state(undefined, true).status).not.toBe('on');
    await expect(tunnel(7543, '/pair')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('reports the detected tailnet name to the host only', async () => {
    const control = await runtime(undefined, { detectTailscale: async () => hostname });
    const detected = await local(control, '/api/remote/tunnel/tailscale', 'GET', undefined, { 'x-po-csrf': '1' });
    expect(await detected.json()).toEqual({ hostname });
    expect((await local(control, '/api/remote/tunnel/tailscale')).status).toBe(403);
  });

  it.each([
    [false, undefined],
    [true, [origin]],
  ])('advertises the tailnet origin for the roster only when opted in (publish %s)', async (publish, endpoints) => {
    const control = await runtime(undefined, {
      probeServe: throughServe,
      federation: {
        federationHost: () => ({ hostId: 'host', hostPublicKey: 'key' }),
      } as unknown as RemoteRuntimeOptions['federation'],
    });
    await control.remote.updateSettings({
      tunnel: { kind: 'tailscale', hostname, ...(publish ? { publish: true } : {}) },
    });
    expect(await control.remote.enable()).toEqual({ ok: true });
    const pairing = control.remote.mintPairing()!;
    const pending = await tunnel(7543, '/api/remote/pair', 'POST', { code: pairing.code }, undefined, true, {
      host: hostname,
      origin,
    });
    const { requestId } = (await pending.json()) as { requestId: string };
    expect(
      (
        await local(
          control,
          `/api/remote/pairing/${control.remote.state(undefined, true).pending[0]!.approvalRef}/approve`,
          'POST',
        )
      ).status,
    ).toBe(200);
    const redeemed = await tunnel(
      7543,
      `/api/remote/pair/status?request=${requestId}`,
      'GET',
      undefined,
      undefined,
      true,
      {
        host: hostname,
      },
    );
    const { federationHost } = (await redeemed.json()) as { federationHost: { endpoints?: string[] } };
    expect(federationHost).toMatchObject({ hostId: 'host', hostPublicKey: 'key' });
    expect(federationHost.endpoints).toEqual(endpoints);
  });
  it('forwards only verified chat operations, replacing rather than trusting client stamps', async () => {
    const caller = {
      principal: { issuer: 'https://issuer.example', subject: 'peer' },
      org: 'o',
      device: { keyId: 'd' },
    };
    const forward = vi.fn(async (request: Request) =>
      Response.json({
        caller: request.headers.get('x-po-api-caller-federation'),
        access: request.headers.get('x-po-api-caller-access'),
        proof: request.headers.get('x-po-federation-envelope'),
      }),
    );
    const verify = vi.fn(async (request: Request) =>
      request.headers.get('x-po-federation-envelope') === 'valid' ? caller : undefined,
    );
    const control = await runtime(forward, {
      environment: { PO_TAILSCALE_SERVE_HOSTNAME: hostname },
      probeServe: throughServe,
      federation: { verify } as unknown as RemoteRuntimeOptions['federation'],
      federationPlatform: {
        resolve: async () => ({ workspaceId: 'w', sessionId: 's', operation: 'chat.read' }),
      } as unknown as RemoteRuntimeOptions['federationPlatform'],
    });
    expect(await control.remote.enable()).toEqual({ ok: true });
    const send = (op: string, proof: string) =>
      tunnel(7543, '/api/workspaces/w/sessions/s/chat/' + op, 'POST', { limit: 5 }, undefined, true, {
        host: hostname,
        origin,
        'x-po-api-caller-access': 'owner',
        'x-po-api-caller-federation': 'forged',
        'x-po-federation-envelope': proof,
      });
    expect((await send('read', 'forged')).status).toBe(401);
    expect((await send('prompt', 'valid')).ok).toBe(false);
    expect(await (await send('read', 'valid')).json()).toEqual({
      caller: JSON.stringify(caller),
      access: null,
      proof: null,
    });
    expect(forward).toHaveBeenCalledOnce();
  });
  it('admits raw federation on Serve only with an envelope, which the verifier still checks', async () => {
    const forward = vi.fn(async (request: Request) =>
      Response.json({ caller: request.headers.get('x-po-api-caller-federation') }),
    );
    const caller = { principal: { issuer: 'https://issuer.example', subject: 'peer' } };
    const verify = vi.fn(async (request: Request) =>
      request.headers.get('x-po-federation-envelope') === 'valid' ? caller : undefined,
    );
    const control = await runtime(forward, {
      environment: { PO_TAILSCALE_SERVE_HOSTNAME: hostname },
      probeServe: throughServe,
      federation: { verify } as unknown as RemoteRuntimeOptions['federation'],
      federationPlatform: {
        resolve: async () => ({ workspaceId: 'w', operation: 'example' }),
      } as unknown as RemoteRuntimeOptions['federationPlatform'],
    });
    expect(await control.remote.enable()).toEqual({ ok: true });
    const send = (headers: Record<string, string>) =>
      tunnel(7543, '/api/workspaces/w/plugins/example', 'POST', {}, undefined, true, {
        host: hostname,
        origin,
        ...headers,
      });
    expect((await send({})).status).toBe(401);
    expect(verify).not.toHaveBeenCalled();
    expect((await send({ 'x-po-federation-envelope': 'forged' })).status).toBe(401);
    const admitted = await send({ 'x-po-federation-envelope': 'valid' });
    expect(admitted.status).toBe(200);
    expect(await admitted.json()).toEqual({ caller: JSON.stringify(caller) });
    expect(forward).toHaveBeenCalledOnce();
  });
});

describe('same-origin account routes', () => {
  it('serves only the cohosted issuer without using the computer forwarder or trusting caller stamps', async () => {
    const forward = vi.fn(async () => Response.json({ computer: true }));
    const fetchAuth = vi.fn(async (request: Request) => {
      expect(request.url).toBe(`${PUBLIC_ORIGIN}/api/auth/browser/sign-in?next=%2Fpair`);
      expect(request.headers.get('cookie')).toBe(ACCOUNT_COOKIE);
      expect(request.headers.get('x-po-token')).toBeNull();
      expect(request.headers.get('x-po-api-caller-access')).toBeNull();
      expect(request.headers.get('x-po-api-peer-address')).toMatch(/127\.0\.0\.1|::1/u);
      return new Response('account page', { headers: { 'set-cookie': 'account=next; Secure; HttpOnly; Path=/' } });
    });
    let issuer: string | undefined = PUBLIC_ORIGIN;
    const control = await runtime(forward, { publicAuth: { issuer: () => issuer, fetch: fetchAuth } });
    await control.remote.enable();
    const port = control.remote.tunnelPort()!;
    const route = '/api/auth/browser/sign-in?next=%2Fpair';
    const page = await tunnel(port, route, 'GET', undefined, ACCOUNT_COOKIE, true, {
      'x-po-token': 'forged',
      'x-po-api-caller-access': 'owner',
      'x-po-api-peer-address': 'forged',
    });
    expect(page.status).toBe(200);
    expect(await page.text()).toBe('account page');
    expect(page.headers.get('set-cookie')).toContain('account=next');
    expect((await tunnel(port, '/api/workspaces', 'GET', undefined, ACCOUNT_COOKIE)).status).toBe(401);
    expect((await tunnel(port, '/api/remote/approve', 'POST', {}, ACCOUNT_COOKIE)).status).toBe(401);
    for (issuer of [undefined, 'https://other.example', `${PUBLIC_ORIGIN}/nested`])
      expect((await tunnel(port, route)).status).toBe(404);
    expect(fetchAuth).toHaveBeenCalledOnce();
    expect(forward).not.toHaveBeenCalled();
  });

  it('dispatches issuer network and account APIs without computer authority and preserves roster proofs for issuer validation', async () => {
    const forward = vi.fn(async () => Response.json({ computer: true }));
    const fetchAuth = vi.fn(async (request: Request) => {
      if (new URL(request.url).pathname === '/api/account/not-registered') return new Response(null, { status: 404 });
      if (new URL(request.url).pathname === '/api/account/unavailable') return new Response(null, { status: 503 });
      expect(['po://', PUBLIC_ORIGIN]).toContain(request.headers.get('origin'));
      expect(request.headers.get('cookie')).toBe(ACCOUNT_COOKIE);
      expect(request.headers.get('x-po-csrf')).toBe('1');
      expect(request.headers.get('x-po-roster-proof')).toBe('opaque-proof-for-issuer-validation');
      for (const name of [
        'x-po-token',
        'x-po-api-caller-access',
        'x-po-api-caller-federation',
        'x-po-federation-envelope',
        'x-po-host-proof',
      ])
        expect(request.headers.get(name)).toBeNull();
      expect(request.headers.get('x-po-api-peer-address')).toMatch(/127\.0\.0\.1|::1/u);
      return Response.json({ issuer: true });
    });
    let issuer: string | undefined = PUBLIC_ORIGIN;
    const control = await runtime(forward, { publicAuth: { issuer: () => issuer, fetch: fetchAuth } });
    await control.remote.enable();
    const port = control.remote.tunnelPort()!;
    const routes = [
      ['POST', '/api/networks/own-hub-link'],
      ['POST', '/api/networks/network-id/hosts'],
      ['GET', '/api/networks/network-id/roster'],
      ['GET', '/api/account/settings?org=team'],
      ['PUT', '/api/account/settings?org=team&expectedHash=previous'],
    ] as const;
    for (const origin of ['po://', PUBLIC_ORIGIN])
      for (const [method, route] of routes) {
        const response = await tunnel(port, route, method, method === 'GET' ? undefined : {}, ACCOUNT_COOKIE, true, {
          origin,
          'x-po-csrf': '1',
          'x-po-roster-proof': 'opaque-proof-for-issuer-validation',
          'x-po-token': 'forged',
          'x-po-api-caller-access': 'owner',
          'x-po-api-caller-federation': 'forged',
          'x-po-federation-envelope': 'forged',
          'x-po-host-proof': 'forged',
          'x-po-api-peer-address': 'forged',
        });
        expect(response.status, route).toBe(200);
        expect(await response.json()).toEqual({ issuer: true });
      }
    expect((await tunnel(port, '/api/account/not-registered')).status).toBe(404);
    expect((await tunnel(port, '/api/account/unavailable')).status).toBe(503);
    expect(fetchAuth).toHaveBeenCalledTimes(routes.length * 2 + 2);
    for (issuer of [undefined, 'https://other.example', `${PUBLIC_ORIGIN}/nested`])
      for (const route of ['/api/networks/network-id/roster', '/api/account/settings?org=team'])
        expect((await tunnel(port, route)).status).toBe(404);
    expect(fetchAuth).toHaveBeenCalledTimes(routes.length * 2 + 2);
    expect(forward).not.toHaveBeenCalled();
  });

  it('keeps issuer network/account Origin and raw-path boundaries separate from computer network routes', async () => {
    const fetchAuth = vi.fn(async () => Response.json({ issuer: true }));
    const forward = vi.fn(async () => Response.json({ computer: true }));
    const control = await runtime(forward, { publicAuth: { issuer: () => PUBLIC_ORIGIN, fetch: fetchAuth } });
    await control.remote.enable();
    const port = control.remote.tunnelPort()!;
    for (const route of ['/api/networks/own-hub-link', '/api/account/settings?org=team'])
      for (const origin of [undefined, 'null', 'https://other.example'])
        expect((await tunnel(port, route, 'POST', {}, undefined, false, origin ? { origin } : {})).status).toBe(403);
    for (const route of [
      '/api/%6eetworks/own-hub-link',
      '/api/networks%2Fown-hub-link',
      '/api/networks/%2e%2e/remote/codes',
      '/api/%61ccount/settings',
      '/api/account/%2e%2e/remote/codes',
      '/api/accounting/settings',
      '/api/networks-other/roster',
      '/api/network/metadata',
      '/api/networks/network-id/network/metadata',
    ])
      expect((await tunnel(port, route, 'POST', {}, undefined, true, { origin: 'po://' })).status, route).not.toBe(200);
    expect(fetchAuth).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });
  it('keeps auth mutations same-origin and encoded or sibling routes away from the issuer', async () => {
    const fetchAuth = vi.fn(async () => Response.json({ ok: true }));
    const control = await runtime(undefined, { publicAuth: { issuer: () => PUBLIC_ORIGIN, fetch: fetchAuth } });
    await control.remote.enable();
    const port = control.remote.tunnelPort()!;
    expect((await tunnel(port, '/api/auth/sign-in/email', 'POST', {}, undefined, false)).status).toBe(403);
    expect(
      (await tunnel(port, '/api/auth/sign-in/email', 'POST', {}, undefined, true, { origin: 'https://other.example' }))
        .status,
    ).toBe(403);
    for (const route of [
      '/api/auth/%2e%2e/workspaces',
      '/api/%61uth/bootstrap',
      '/api/auth%2Fbootstrap',
      '/api/accounting/settings',
      '/api/authentic/bootstrap',
    ])
      expect((await tunnel(port, route)).status).not.toBe(200);
    expect(fetchAuth).not.toHaveBeenCalled();
    expect((await tunnel(port, '/api/auth/sign-in/email', 'POST', {})).status).toBe(200);
    expect(fetchAuth).toHaveBeenCalledOnce();
    expect((await tunnel(port, '/api/auth/device/code', 'POST', {}, undefined, true, { origin: 'po://' })).status).toBe(
      200,
    );
    expect(fetchAuth).toHaveBeenCalledTimes(2);
    expect((await tunnel(port, '/api/remote/codes', 'POST', {}, undefined, true, { origin: 'po://' })).status).toBe(
      403,
    );
  });
  it('adds the account step only to a team pairing page with a same-origin issuer, never local attach', async () => {
    let team: HostTeam | 'loading' | undefined;
    let issuer: string | undefined = PUBLIC_ORIGIN;
    const control = await runtime(undefined, {
      publicAuth: { issuer: () => issuer, fetch: async () => Response.json({}) },
      federation: { verify: async () => undefined, team: () => team },
    });
    await control.remote.enable();
    const port = control.remote.tunnelPort()!;
    const page = async () => (await tunnel(port, '/pair')).text();
    expect(await page()).not.toContain('data-account-pairing');
    team = { issuer: PUBLIC_ORIGIN, org: 'team', size: 2, role: () => 'member' };
    expect(await page()).toContain('data-account-pairing="1"');
    expect(await (await local(control, '/pair')).text()).not.toContain('data-account-pairing');
    team = 'loading';
    expect(await page()).toContain('data-account-pairing="1"');
    issuer = 'https://elsewhere.example';
    expect(await page()).not.toContain('data-account-pairing');
  });
});

describe('named tunnel intent', () => {
  const named = { kind: 'named' as const, hostname: PUBLIC_HOST, tokenFile: '/private/token' };

  it('restores a public-only intent and preserves its deadline across settings changes', async () => {
    const changed = vi.fn();
    const control = await runtime(undefined, { onTunnelIntentChanged: changed });
    await control.remote.updateSettings({ tunnel: named });
    const closesAt = Date.now() + 60_000;
    expect(await control.restoreTunnel({ hostname: named.hostname, closesAt })).toEqual({ ok: true });
    expect(control.tunnelIntent()).toEqual({ hostname: named.hostname, closesAt });
    expect(changed).toHaveBeenLastCalledWith({ hostname: named.hostname, closesAt });
    await control.remote.updateSettings({ autoCloseEnabled: true, autoCloseMinutes: 120 });
    await control.remote.updateSettings({ autoCloseEnabled: false });
    await control.remote.updateSettings({ autoCloseEnabled: true, autoCloseMinutes: 180 });
    expect(control.tunnelIntent()).toEqual({ hostname: named.hostname, closesAt });
    await control.remote.disable();
    expect(control.tunnelIntent()).toBeUndefined();
    expect(changed).toHaveBeenLastCalledWith(undefined);
  });

  it('never restores quick, changed, expired, or corrected stored settings', async () => {
    const launchTunnel = vi.fn(async (): Promise<TunnelStartResult> => ({
      ok: true,
      publicOrigin: PUBLIC_ORIGIN,
      stop: async () => undefined,
    }));
    const control = await runtime(undefined, { launchTunnel });
    expect((await control.restoreTunnel({ hostname: named.hostname })).ok).toBe(false);
    await control.remote.updateSettings({ tunnel: named });
    expect((await control.restoreTunnel({ hostname: 'other.example.com' })).ok).toBe(false);
    expect((await control.restoreTunnel({ hostname: named.hostname, closesAt: Date.now() - 1 })).ok).toBe(false);
    expect((await control.restoreTunnel({ hostname: named.hostname, closesAt: NaN })).ok).toBe(false);
    const settingsPath = path.join(defaultRemoteStateDir(hostPath, homes.at(-1)!), SETTINGS_FILE);
    const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    // The normalized cache is valid and named, but the current file requires a correction.
    fs.writeFileSync(settingsPath, JSON.stringify({ ...raw, autoCloseMinutes: -1 }));
    expect((await control.restoreTunnel({ hostname: named.hostname })).ok).toBe(false);
    fs.writeFileSync(settingsPath, '{broken');
    expect((await control.restoreTunnel({ hostname: named.hostname })).ok).toBe(false);
    fs.writeFileSync(settingsPath, JSON.stringify({ ...raw, tunnel: { kind: 'quick' } }));
    expect((await control.restoreTunnel({ hostname: named.hostname })).ok).toBe(false);
    expect(launchTunnel).not.toHaveBeenCalled();
    expect(control.remote.state().status).toBe('off');
  });

  it('keeps shutdown distinct from disable and does not persist quick tunnel intent', async () => {
    const changed = vi.fn();
    const control = await runtime(undefined, { onTunnelIntentChanged: changed });
    await control.remote.enable();
    expect(control.tunnelIntent()).toBeUndefined();
    expect(changed).not.toHaveBeenCalled();
    await control.remote.disable();
    await control.remote.updateSettings({ tunnel: named });
    await control.remote.enable();
    expect(changed).toHaveBeenLastCalledWith({ hostname: named.hostname });
    await control.close();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('cancels restore during launch, including a late successful launcher', async () => {
    let finish!: (result: TunnelStartResult) => void;
    let started!: () => void;
    const launching = new Promise<void>((resolve) => {
      started = resolve;
    });
    const stop = vi.fn(async () => undefined);
    let signal: AbortSignal | undefined;
    const control = await runtime(undefined, {
      launchTunnel: (input) => {
        signal = input.signal;
        started();
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    });
    await control.remote.updateSettings({ tunnel: named });
    const restored = control.restoreTunnel({ hostname: named.hostname });
    await launching;
    const disabled = control.remote.disable();
    expect(signal?.aborted).toBe(true);
    finish({ ok: true, publicOrigin: PUBLIC_ORIGIN, stop });
    await disabled;
    expect((await restored).ok).toBe(false);
    expect(control.remote.state().status).toBe('off');
    expect(control.remote.tunnelPort()).toBeUndefined();
    expect(control.tunnelIntent()).toBeUndefined();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('shortens the original deadline and actually closes even after auto-close is switched off', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-remote-deadline-'));
    homes.push(home);
    vi.useFakeTimers();
    const stop = vi.fn(async () => undefined);
    const closeListener = vi.fn(async (_reason?: 'time-limit') => undefined);
    const remote = createRemoteAccess({
      hostCrypto,
      webSecurityCrypto: NodeWebSecurityCryptoLive,
      store: await createRemoteAccessStoreAsync(
        new NodeExecutionEnv({ cwd: home }),
        { path: hostPath, stateDir: home },
        BACKGROUND_CONTEXT,
      ),
      launchTunnel: async () => ({ ok: true, publicOrigin: PUBLIC_ORIGIN, stop }),
      bindListener: async () => ({ port: 12345, close: closeListener }),
    });
    try {
      await remote.updateSettings({ autoCloseEnabled: true, autoCloseMinutes: 120 });
      await remote.enable();
      const original = Date.parse(remote.state().closesAt!);
      await remote.updateSettings({ autoCloseMinutes: 180 });
      expect(Date.parse(remote.state().closesAt!)).toBe(original);
      await remote.updateSettings({ autoCloseMinutes: 1 });
      const shortened = Date.parse(remote.state().closesAt!);
      expect(shortened).toBeLessThan(original);
      await remote.updateSettings({ autoCloseEnabled: false });
      expect(Date.parse(remote.state().closesAt!)).toBe(shortened);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(remote.state().status).toBe('off');
      expect(stop).toHaveBeenCalledOnce();
      // The owner can see it was the time limit, not a failure, until it is turned on again.
      expect(remote.state()).toMatchObject({ closedAtLimit: new Date(Date.now()).toISOString() });
      expect(remote.state().error).toBeUndefined();
      // The relay is told why, so Cloud can say so to a phone.
      expect(closeListener).toHaveBeenLastCalledWith('time-limit');
      await remote.enable();
      expect(remote.state().closedAtLimit).toBeUndefined();
      await remote.disable();
      expect(closeListener).toHaveBeenLastCalledWith(undefined);
      expect(await remote.enable(Date.now() - 1)).toMatchObject({ ok: false });
      expect(await remote.enable(Number.MAX_VALUE)).toMatchObject({ ok: false });
    } finally {
      await remote.close();
      vi.useRealTimers();
    }
  });

  it('refuses an absolute deadline that expires while launch is pending', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-remote-expired-'));
    homes.push(home);
    let at = Date.now();
    let finish!: (result: TunnelStartResult) => void;
    let started!: () => void;
    const launching = new Promise<void>((resolve) => {
      started = resolve;
    });
    const stop = vi.fn(async () => undefined);
    const remote = createRemoteAccess({
      hostCrypto,
      webSecurityCrypto: NodeWebSecurityCryptoLive,
      store: await createRemoteAccessStoreAsync(
        new NodeExecutionEnv({ cwd: home }),
        { path: hostPath, stateDir: home },
        BACKGROUND_CONTEXT,
      ),
      now: () => at,
      launchTunnel: () => {
        started();
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
      bindListener: async () => ({ port: 12345, close: async () => undefined }),
    });
    try {
      const enabled = remote.enable(at + 1000);
      await launching;
      at += 1001;
      finish({ ok: true, publicOrigin: PUBLIC_ORIGIN, stop });
      expect((await enabled).ok).toBe(false);
      expect(remote.state().status).toBe('off');
      expect(remote.publicOrigin()).toBeUndefined();
      expect(stop).toHaveBeenCalledOnce();
    } finally {
      await remote.close();
    }
  });

  it('aborts and closes at the absolute deadline while launch remains pending', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-remote-launch-deadline-'));
    homes.push(home);
    vi.useFakeTimers();
    let finish!: (result: TunnelStartResult) => void;
    let signal: AbortSignal | undefined;
    const close = vi.fn(async () => undefined);
    const stop = vi.fn(async () => undefined);
    const broadcastAll = vi.fn();
    const remote = createRemoteAccess({
      hostCrypto,
      webSecurityCrypto: NodeWebSecurityCryptoLive,
      store: await createRemoteAccessStoreAsync(
        new NodeExecutionEnv({ cwd: home }),
        { path: hostPath, stateDir: home },
        BACKGROUND_CONTEXT,
      ),
      broadcastAll,
      launchTunnel: (input) => {
        signal = input.signal;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
      bindListener: async () => ({ port: 12345, close }),
    });
    try {
      const deadline = Date.now() + 1000;
      const enabled = remote.enable(deadline);
      await vi.advanceTimersByTimeAsync(0);
      await remote.updateSettings({ autoCloseEnabled: true, autoCloseMinutes: 180 });
      await remote.updateSettings({ autoCloseEnabled: false });
      expect(Date.parse(remote.state().closesAt!)).toBe(deadline);
      await vi.advanceTimersByTimeAsync(999);
      expect(signal?.aborted).toBe(false);
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      expect(close).toHaveBeenCalledOnce();
      const disabled = remote.disable();
      finish({ ok: true, publicOrigin: PUBLIC_ORIGIN, stop });
      await disabled;
      expect((await enabled).ok).toBe(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(remote.state().status).toBe('off');
      expect(remote.publicOrigin()).toBeUndefined();
      expect(remote.tunnelPort()).toBeUndefined();
      expect(stop).toHaveBeenCalledOnce();
      expect(broadcastAll.mock.calls.some(([frame]) => frame.state.status === 'on')).toBe(false);
    } finally {
      finish?.({ ok: true, publicOrigin: PUBLIC_ORIGIN, stop });
      await remote.close();
      vi.useRealTimers();
    }
  });

  it('cancels at the absolute deadline during bind and never launches the late listener', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-remote-bind-deadline-'));
    homes.push(home);
    vi.useFakeTimers();
    let bound!: (listener: { port: number; close: () => Promise<void> }) => void;
    const close = vi.fn(async () => undefined);
    const launchTunnel = vi.fn();
    const remote = createRemoteAccess({
      hostCrypto,
      webSecurityCrypto: NodeWebSecurityCryptoLive,
      store: await createRemoteAccessStoreAsync(
        new NodeExecutionEnv({ cwd: home }),
        { path: hostPath, stateDir: home },
        BACKGROUND_CONTEXT,
      ),
      launchTunnel,
      bindListener: () =>
        new Promise((resolve) => {
          bound = resolve;
        }),
    });
    try {
      const enabled = remote.enable(Date.now() + 1000);
      await vi.advanceTimersByTimeAsync(1000);
      expect(remote.state().status).toBe('off');
      bound({ port: 12345, close });
      expect((await enabled).ok).toBe(false);
      expect(close).toHaveBeenCalledOnce();
      expect(launchTunnel).not.toHaveBeenCalled();
      expect(remote.state().status).toBe('off');
      expect(remote.tunnelPort()).toBeUndefined();
    } finally {
      await remote.close();
      vi.useRealTimers();
    }
  });

  it('cancels enable while binding and closes the late listener without launching', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-remote-binding-'));
    homes.push(home);
    let bound!: (listener: { port: number; close: () => Promise<void> }) => void;
    const close = vi.fn(async () => undefined);
    const launchTunnel = vi.fn();
    const remote = createRemoteAccess({
      hostCrypto,
      webSecurityCrypto: NodeWebSecurityCryptoLive,
      store: await createRemoteAccessStoreAsync(
        new NodeExecutionEnv({ cwd: home }),
        { path: hostPath, stateDir: home },
        BACKGROUND_CONTEXT,
      ),
      launchTunnel,
      bindListener: () =>
        new Promise((resolve) => {
          bound = resolve;
        }),
    });
    try {
      const enabled = remote.enable();
      await remote.disable();
      bound({ port: 12345, close });
      expect((await enabled).ok).toBe(false);
      expect(remote.state().status).toBe('off');
      expect(remote.tunnelPort()).toBeUndefined();
      expect(close).toHaveBeenCalledOnce();
      expect(launchTunnel).not.toHaveBeenCalled();
    } finally {
      await remote.close();
    }
  });
});

describe('remembered tunnel methods', () => {
  const named = { kind: 'named' as const, hostname: PUBLIC_HOST, tokenFile: '/private/token' };
  const tailscale = { kind: 'tailscale' as const, hostname: 'po-test.example-tailnet.ts.net' };

  it('keeps every profile and the limits through Named, Tailscale, Quick and a reload', async () => {
    const first = await runtime();
    await first.remote.updateSettings({ idleMinutes: 45, tunnel: named });
    await first.remote.updateSettings({ tunnel: tailscale });
    await first.remote.updateSettings({ tunnel: { kind: 'quick' } });
    const reloaded = await runtime(undefined, { homeDirectory: homes.at(-1)! });
    const { settings } = reloaded.remote.state(undefined, true);
    expect(settings.tunnel).toEqual({ kind: 'quick' });
    expect(settings.idleMinutes).toBe(45);
    expect(settings.tunnelProfiles).toEqual({ named, tailscale });
  });

  it('merges saves that edited different methods, and keeps profiles off paired devices', async () => {
    const control = await runtime();
    await control.remote.updateSettings({ tunnel: { kind: 'quick' }, tunnelProfiles: { named } });
    await control.remote.updateSettings({ tunnel: { kind: 'quick' }, tunnelProfiles: { tailscale } });
    expect(control.remote.state(undefined, true).settings.tunnelProfiles).toEqual({ named, tailscale });
    expect(control.remote.state().settings).not.toHaveProperty('tunnelProfiles');
  });

  it('names the running method without files and asks for a restart until the saved one runs', async () => {
    const control = await runtime(undefined, {
      launchTunnel: async () => ({ ok: true, publicOrigin: `tc${'x'.repeat(30)}`, stop: async () => undefined }),
    });
    await control.remote.updateSettings({ tunnel: { kind: 'tailcat' } });
    await control.remote.enable();
    await control.remote.updateSettings({ tunnel: { kind: 'quick' } });
    expect(control.remote.state()).toMatchObject({ runningTunnel: { kind: 'tailcat' }, restartRequired: true });
  });

  it('counts a token file change as unapplied, and a restart applies it', async () => {
    const control = await runtime();
    await control.remote.updateSettings({ tunnel: named });
    await control.remote.enable();
    expect(control.remote.state()).toMatchObject({ restartRequired: false });
    await control.remote.updateSettings({ tunnel: { ...named, tokenFile: '/private/other' } });
    const running = control.remote.state();
    expect(running).toMatchObject({ runningTunnel: { kind: 'named', hostname: PUBLIC_HOST }, restartRequired: true });
    expect(JSON.stringify(running.runningTunnel)).not.toContain('/private');
    await control.remote.disable();
    await control.remote.enable();
    expect(control.remote.state()).toMatchObject({ restartRequired: false });
  });
});
describe('global remote control', () => {
  it('admits only exact proof-gated gateway peer routes and strips caller authority', async () => {
    const forward = vi.fn(async (request: Request) => {
      expect(request.headers.get('x-po-host-proof')).toBe('invalid-proof');
      for (const name of [
        'x-po-api-caller-locality',
        'x-po-api-caller-device-id',
        'x-po-api-caller-step-up',
        'x-po-api-caller-federation',
        'x-po-identity-token',
        'x-po-federation-envelope',
        'x-po-federation-grant',
      ])
        expect(request.headers.has(name), name).toBe(false);
      return Response.json({ error: 'Invalid host proof.' }, { status: 401 });
    });
    const verify = vi.fn();
    const control = await runtime(forward, { federation: { verify } });
    await control.remote.enable();
    const port = control.remote.tunnelPort()!;
    const spoof = {
      'x-po-host-proof': 'invalid-proof',
      'x-po-api-caller-locality': 'local',
      'x-po-api-caller-device-id': 'forged',
      'x-po-api-caller-step-up': 'verified',
      'x-po-api-caller-federation': '{}',
      'x-po-identity-token': 'forged',
      'x-po-federation-envelope': 'forged',
      'x-po-federation-grant': 'forged',
    };
    for (const [method, route] of [
      ['GET', '/api/plugins/gateway/catalog'],
      ['POST', '/api/plugins/gateway/calls'],
    ]) {
      const response = await tunnel(port, route, method, undefined, undefined, false, spoof);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'Invalid host proof.' });
      expect(
        (
          await tunnel(port, route, method, undefined, undefined, true, {
            'x-po-host-proof': 'proof',
            origin: 'https://evil.example',
          })
        ).status,
      ).toBe(403);
      expect((await tunnel(port, route, method)).status).toBe(401);
    }
    expect(verify).not.toHaveBeenCalled();
    expect(forward).toHaveBeenCalledTimes(2);
    for (const [method, route] of [
      ['POST', '/api/plugins/gateway/catalog'],
      ['GET', '/api/plugins/gateway/calls'],
      ['HEAD', '/api/plugins/gateway/catalog'],
      ['GET', '/api/plugins/gateway/catalog/'],
      ['GET', '/api/plugins/gateway/%63atalog'],
      ['GET', '/api/plugins/gateway/other/../catalog'],
      ['POST', '/api/plugins/gateway/calls/extra'],
      ['PUT', '/api/plugins/gateway/settings'],
      ['POST', '/api/plugins/gateway/settings'],
    ]) {
      expect(
        (
          await tunnel(port, route, method, undefined, undefined, true, {
            'x-po-host-proof': 'proof',
          })
        ).status,
        `${method} ${route}`,
      ).toBe(401);
    }
    expect(forward).toHaveBeenCalledTimes(2);
  });

  it('forwards only the exact public MCP, peer and OAuth allowlist without pairing', async () => {
    const forward = vi.fn(async (request: Request) => Response.json({ path: new URL(request.url).pathname }));
    const control = await runtime(forward);
    await local(control, '/api/remote/settings', 'PUT', {
      tunnel: { kind: 'named', hostname: PUBLIC_HOST },
    });
    expect((await local(control, '/api/remote/enable', 'POST')).status).toBe(200);
    const port = control.remote.tunnelPort()!;
    const discovery = await tunnel(port, '/.well-known/oauth-authorization-server');
    expect(discovery.status).toBe(200);
    expect(await discovery.json()).toEqual({ path: '/.well-known/oauth-authorization-server' });
    const mcp = await tunnel(port, '/api/workspaces/work/sessions/session/mcp', 'POST', {}, undefined, false);
    expect(mcp.status).toBe(200);
    expect(await mcp.json()).toEqual({ path: '/api/workspaces/work/sessions/session/mcp' });
    const signedMcp = await tunnel(
      port,
      '/api/workspaces/work/sessions/session/mcp/eyJhbGciOiJIUzI1NiJ9.payload.signature',
      'POST',
      {},
      undefined,
      false,
    );
    expect(signedMcp.status).toBe(200);
    expect(await signedMcp.json()).toEqual({
      path: '/api/workspaces/work/sessions/session/mcp/eyJhbGciOiJIUzI1NiJ9.payload.signature',
    });
    const peerInbox = await tunnel(port, '/api/plugins/session-peer/inbox', 'POST', {}, undefined, false);
    expect(peerInbox.status).toBe(200);
    expect(await peerInbox.json()).toEqual({ path: '/api/plugins/session-peer/inbox' });
    for (const name of ['peer', 'peer-ownership', 'peer-media', 'peer-agent']) {
      const path = '/api/plugins/voice/' + name;
      const response = await tunnel(port, path, 'POST', {}, undefined, false);
      expect(response.status, path).toBe(200);
      expect(await response.json()).toEqual({ path });
      expect((await tunnel(port, path)).status).toBe(401);
      expect((await tunnel(port, path, 'DELETE')).status).toBe(401);
      expect((await tunnel(port, path + '/', 'POST', {}, undefined, false)).status).toBe(403);
      const foreign = await tunnel(port, path, 'POST', {}, undefined, false, { origin: 'https://evil.example' });
      expect(foreign.status).toBe(403);
    }
    const token = await tunnel(port, '/oauth/token', 'POST', {}, undefined, false);
    expect(token.status).toBe(200);
    expect(await token.json()).toEqual({ path: '/oauth/token' });
    expect((await tunnel(port, '/api/plugins/session-peer/other', 'POST', {}, undefined, false)).status).toBe(403);
    expect((await tunnel(port, '/api/workspaces/work/sessions/session/mcp/clients')).status).toBe(401);
    expect((await tunnel(port, '/oauth/register', 'POST', {})).status).toBe(401);
    // A package public route is loopback-only: an unpaired tunnel request is refused, never forwarded.
    expect((await tunnel(port, '/api/plugins/browse/extension')).status).toBe(401);
    expect((await tunnel(port, '/api/plugins/browse/extension', 'POST', {}, undefined, false)).status).toBe(403);
    expect(forward).toHaveBeenCalledTimes(9);
  });

  it('accepts an unpaired OAuth redirect only on the exact tunnel GET and consumes its state once', async () => {
    const forward = vi.fn(async () => Response.json({ forwarded: true }));
    const control = await runtime(forward);
    expect(control.oauthRedirects.current()).toBeUndefined();
    await local(control, '/api/remote/settings', 'PUT', { tunnel: { kind: 'named', hostname: PUBLIC_HOST } });
    expect((await local(control, '/api/remote/enable', 'POST')).status).toBe(200);
    const port = control.remote.tunnelPort()!;
    const redirect = control.oauthRedirects.current()!;
    expect(redirect.redirectUri).toBe(PUBLIC_ORIGIN + '/oauth/callback');
    const state = 'a'.repeat(32);
    await redirect.reserve(state);
    const route = '/oauth/callback?code=fixture&state=' + state;
    expect((await local(control, route)).status).toBe(404);
    expect(
      (await tunnel(port, route, 'GET', undefined, undefined, true, { origin: 'https://evil.example' })).status,
    ).toBe(403);
    for (const method of ['POST', 'HEAD']) expect((await tunnel(port, route, method)).ok).toBe(false);
    for (const alias of ['/oauth/%63allback', '/other/../oauth/callback', '/oauth/callback/']) {
      expect((await tunnel(port, route.replace('/oauth/callback', alias))).ok).toBe(false);
    }
    expect((await tunnel(port, '/api/remote/settings')).status).toBe(401);
    expect((await tunnel(port, '/oauth/callback?code=fixture&state=unknown')).status).toBe(400);
    const waiting = redirect.wait(state);
    const response = await tunnel(port, route);
    expect(response.status).toBe(200);
    await expect(waiting).resolves.toEqual({ code: 'fixture', state });
    expect((await tunnel(port, route)).status).toBe(400);
    expect(forward).not.toHaveBeenCalled();
  });

  it('serves an exact public file share without pairing and never forwards its namespace', async () => {
    const forward = vi.fn(async () => Response.json({ forwarded: true }));
    const control = await runtime(forward);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'po-remote-share-'));
    homes.push(cwd);
    fs.writeFileSync(path.join(cwd, 'report.pdf'), '%PDF-1.7');
    await expect(control.fileShares.mint({ sessionId: 's', cwd, path: 'report.pdf', label: 'test' })).rejects.toThrow(
      'Remote access is off',
    );
    await local(control, '/api/remote/settings', 'PUT', {
      tunnel: { kind: 'named', hostname: PUBLIC_HOST },
    });
    expect((await local(control, '/api/remote/enable', 'POST')).status).toBe(200);
    const port = control.remote.tunnelPort()!;
    const shared = await control.fileShares.mint({ sessionId: 's', cwd, path: 'report.pdf', label: 'test' });
    const route = new URL(shared.url).pathname;
    expect(shared.url).toBe(`${PUBLIC_ORIGIN}${route}`);
    const token = route.slice('/mcp-file/'.length);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);

    expect((await local(control, route)).status).toBe(404);
    expect(
      (await tunnel(port, route, 'GET', undefined, undefined, true, { origin: 'https://evil.example' })).status,
    ).toBe(403);
    for (const refused of [
      `/mcp-file/${token.slice(1)}`,
      `/mcp-file/${token}A`,
      `/mcp-file/${token}/x`,
      `/mcp-file/${token}/`,
      `/mcp-file/%${token.charCodeAt(0).toString(16)}${token.slice(1)}`,
      `/mcp%2Dfile/${token}`,
      `/mcp-file/${token}%3Fdownload=1`,
      '/mcp-file/',
      '/mcp-file',
    ])
      expect((await tunnel(port, refused)).status, refused).toBe(404);
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH'])
      // Node sends a DELETE body unframed, which the parser rejects before routing.
      expect((await tunnel(port, route, method, method === 'DELETE' ? undefined : {})).status, method).toBe(404);

    for (let head = 0; head < 4; head += 1) {
      const probe = await tunnel(port, route, 'HEAD');
      expect(probe.status).toBe(200);
      expect(probe.headers.get('content-length')).toBe('8');
    }
    for (let download = 0; download < 3; download += 1) {
      const served = await tunnel(port, route);
      expect(served.status).toBe(200);
      expect(await served.text()).toBe('%PDF-1.7');
      expect(served.headers.get('content-type')).toBe('application/octet-stream');
      expect(served.headers.get('access-control-allow-origin')).toBeNull();
    }
    expect((await tunnel(port, route)).status).toBe(404);

    const revoked = await control.fileShares.mint({ sessionId: 's', cwd, path: 'report.pdf', label: 'test' });
    revoked.revoke();
    expect((await tunnel(port, new URL(revoked.url).pathname)).status).toBe(404);
    expect((await local(control, '/api/remote/disable', 'POST')).status).toBe(200);
    await expect(control.fileShares.mint({ sessionId: 's', cwd, path: 'report.pdf', label: 'test' })).rejects.toThrow(
      'Remote access is off',
    );
    expect(forward).not.toHaveBeenCalled();
  });

  it.each(['before headers', 'midstream', 'during fetch'])(
    'handles a public MCP client disconnect quietly %s',
    async (stage) => {
      const notices: string[] = [];
      let markStarted!: (signal: AbortSignal) => void;
      let markCancelled!: () => void;
      const started = new Promise<AbortSignal>((resolve) => {
        markStarted = resolve;
      });
      const cancelled = new Promise<void>((resolve) => {
        markCancelled = resolve;
      });
      const control = await runtime(
        async (request) => {
          markStarted(request.signal);
          if (stage !== 'midstream') await once(request.signal, 'abort');
          if (stage === 'during fetch') {
            markCancelled();
            request.signal.throwIfAborted();
          }
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array([1]));
              },
              cancel() {
                markCancelled();
              },
            }),
          );
        },
        { onNotice: (message) => notices.push(message) },
      );
      await local(control, '/api/remote/settings', 'PUT', {
        tunnel: { kind: 'named', hostname: PUBLIC_HOST },
      });
      expect((await local(control, '/api/remote/enable', 'POST')).status).toBe(200);
      const port = control.remote.tunnelPort()!;
      const request = httpRequest({
        host: '127.0.0.1',
        port,
        path: '/api/workspaces/work/sessions/session/mcp',
        method: 'POST',
        headers: { host: PUBLIC_HOST, 'content-type': 'application/json' },
      });
      request.once('error', () => undefined);
      request.end('{}');
      const signal = await started;
      if (stage === 'midstream') {
        const [response] = await once(request, 'response');
        await once(response, 'data');
      }
      request.destroy();
      await cancelled;
      expect(signal.aborted).toBe(true);
      expect((await tunnel(port, '/pair')).status).toBe(200);
      expect(notices.filter((message) => message.startsWith('tunnel request failed'))).toEqual([]);
    },
  );

  it('reports a fetch abort while the client is connected', async () => {
    const notices: string[] = [];
    const control = await runtime(
      async () => {
        throw new DOMException('upstream failed', 'AbortError');
      },
      { onNotice: (message) => notices.push(message) },
    );
    await local(control, '/api/remote/settings', 'PUT', {
      tunnel: { kind: 'named', hostname: PUBLIC_HOST },
    });
    expect((await local(control, '/api/remote/enable', 'POST')).status).toBe(200);
    expect(
      (await tunnel(control.remote.tunnelPort()!, '/api/workspaces/work/sessions/session/mcp', 'POST', {})).status,
    ).toBe(500);
    expect(notices).toContain('tunnel request failed: AbortError: upstream failed');
  });
  it.each(['Error', 'AbortError'])(
    'reports an upstream %s even when pipeline teardown closes the socket',
    async (name) => {
      const notices: string[] = [];
      const control = await runtime(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new DOMException('upstream failed', name));
              },
            }),
          ),
        { onNotice: (message) => notices.push(message) },
      );
      await local(control, '/api/remote/settings', 'PUT', {
        tunnel: { kind: 'named', hostname: PUBLIC_HOST },
      });
      expect((await local(control, '/api/remote/enable', 'POST')).status).toBe(200);
      await expect(
        tunnel(control.remote.tunnelPort()!, '/api/workspaces/work/sessions/session/mcp', 'POST', {}),
      ).rejects.toMatchObject({ code: 'ECONNRESET' });
      expect(notices).toContain('tunnel request failed: ' + name + ': upstream failed');
    },
  );
  it('notifies state revisions for remote changes and local pairing requests, approvals, and denials', async () => {
    const onStateChanged = vi.fn();
    const control = await runtime(undefined, { onStateChanged });
    await control.remote.enable();
    expect(onStateChanged).toHaveBeenCalled();
    const claim = () => {
      const minted = control.remote.mintPairing()!;
      onStateChanged.mockClear();
      const outcome = control.remote.claim({
        code: minted.code,
        userAgent: 'Phone',
        edgeIp: undefined,
        sourceAddress: undefined,
      });
      expect(onStateChanged).toHaveBeenCalledOnce();
      if (!outcome.ok) throw new Error('Could not claim pairing.');
      onStateChanged.mockClear();
      return outcome.requestId;
    };
    expect(control.remote.approve(claim())).toBe('approved');
    expect(onStateChanged).toHaveBeenCalledOnce();
    expect(control.remote.deny(claim())).toBe('denied');
    expect(onStateChanged).toHaveBeenCalledOnce();
    onStateChanged.mockClear();
    await control.remote.disable();
    expect(onStateChanged).toHaveBeenCalled();
  });

  it('enables a separate guarded listener and completes host-approved pairing', async () => {
    const control = await runtime(
      async (request) =>
        new URL(request.url).pathname === '/api/plugins/voice/relay'
          ? Response.json({
              locality: request.headers.get('x-po-api-caller-locality'),
              deviceId: request.headers.get('x-po-api-caller-device-id'),
              stepUp: request.headers.get('x-po-api-caller-step-up'),
            })
          : Response.json({ ok: true }),
      { frontendFetch: fetch },
    );
    const first = await local(control, '/api/remote');
    expect(first.status).toBe(200);
    expect(((await first.json()) as { state: { status: string } }).state.status).toBe('off');
    const configured = await local(control, '/api/remote/settings', 'PUT', {
      tunnel: { kind: 'named', hostname: PUBLIC_HOST },
    });
    expect(configured.status).toBe(200);
    expect((await local(control, '/api/remote/enable', 'POST')).status).toBe(200);
    const port = control.remote.tunnelPort();
    expect(port).toBeTypeOf('number');
    const publicPort = port!;

    const page = await tunnel(publicPort, '/pair');
    const pageHtml = await page.text();
    expect(page.status, pageHtml).toBe(200);
    expect(pageHtml).toContain('po-pairing-page');
    expect((await tunnel(publicPort, '/api/remote')).status).toBe(401);
    const minted = await local(control, '/api/remote/codes', 'POST');
    expect(minted.status).toBe(201);
    const code = ((await minted.json()) as { code: string }).code;
    const claimed = await tunnel(publicPort, '/api/remote/pair', 'POST', { code });
    expect(claimed.status).toBe(202);
    const requestId = ((await claimed.json()) as { requestId: string }).requestId;
    const state = ((await (await local(control, '/api/remote')).json()) as { state: { pending: unknown[] } }).state;
    expect(state.pending).toHaveLength(1);
    expect(
      (
        await local(
          control,
          `/api/remote/pairing/${control.remote.state(undefined, true).pending[0]!.approvalRef}/approve`,
          'POST',
        )
      ).status,
    ).toBe(200);
    const redeemed = await tunnel(publicPort, `/api/remote/pair/status?request=${requestId}`);
    const approval = (await redeemed.json()) as { status: string; hostPublicKey: string };
    expect(approval.status).toBe('approved');
    expect(redeemed.headers.get('set-cookie')).toContain('__Host-po_device=');
    expect(redeemed.headers.get('set-cookie')).toContain('Secure');
    const cookie = redeemed.headers.get('set-cookie')!.split(';')[0];
    const manifest = await tunnel(publicPort, '/bundle-manifest.json', 'GET', undefined, cookie);
    expect(manifest.status).toBe(200);
    expect(await manifest.json()).toEqual({ ok: true });
    const bundleAsset = await tunnel(publicPort, '/bundle-assets/1/index.html', 'GET', undefined, cookie);
    expect(bundleAsset.status).toBe(200);
    expect(await bundleAsset.json()).toEqual({ ok: true });
    const frontendPaths: string[] = [];
    const frontend = createServer((request, response) => {
      frontendPaths.push(request.url ?? '');
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<title>isolated cockpit</title>');
    });
    frontends.push(frontend);
    await new Promise<void>((resolve) => frontend.listen(0, '127.0.0.1', resolve));
    const address = frontend.address();
    if (!address || typeof address === 'string') throw new Error('The test frontend is not ready.');
    expect(
      (
        await local(control, '/api/remote/frontend', 'POST', {
          origin: `http://127.0.0.1:${String(address.port)}`,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await local(
          control,
          '/api/remote/frontend',
          'POST',
          {
            origin: `http://127.0.0.1:${String(address.port)}`,
          },
          { 'x-po-web-registration': REGISTRATION_TOKEN },
        )
      ).status,
    ).toBe(200);
    const shell = await tunnel(publicPort, '/', 'GET', undefined, cookie);
    expect(await shell.text()).toContain('isolated cockpit');
    // One domain is one hub: the local cockpit's proxy to other hubs never answers over the tunnel.
    frontendPaths.length = 0;
    for (const path of [
      '/hosts',
      '/hosts/',
      '/hosts/studio/api/sessions',
      '/HOSTS/studio',
      '/%68osts/studio',
      '/hosts?x=1',
    ])
      for (const method of ['GET', 'HEAD'] as const)
        expect((await tunnel(publicPort, path, method, undefined, cookie)).status, `${method} ${path}`).toBe(404);
    expect((await tunnel(publicPort, '/hosts/studio')).status).toBe(401);
    expect(frontendPaths).toEqual([]);
    expect((await tunnel(publicPort, '/hostsettings', 'GET', undefined, cookie)).status).toBe(200);
    expect((await tunnel(publicPort, '/api/remote', 'GET', undefined, cookie)).status).toBe(401);
    const client = createClientHandshake();
    const channel = client.accept(approval.hostPublicKey)!;
    expect(
      (
        await tunnel(
          publicPort,
          '/api/remote/channel',
          'POST',
          { scope: 'http', clientPublicKey: client.publicKey },
          cookie,
        )
      ).status,
    ).toBe(200);
    const query = channel.seal(
      Buffer.from(JSON.stringify({ v: 1, method: 'GET', target: '/api/remote', headers: [] })),
    );
    expect(query.ok).toBe(true);
    if (!query.ok) throw new Error('Could not seal the test request.');
    const gateway = await tunnel(publicPort, '/api/remote/request', 'POST', query.envelope, cookie);
    expect(gateway.status).toBe(200);
    const opened = channel.open(await gateway.json());
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error('Could not open the test response.');
    const inner = JSON.parse(Buffer.from(opened.plaintext).toString('utf8')) as { body: string; status: number };
    expect(inner.status).toBe(200);
    expect(inner.status).toBe(200);
    expect(
      (JSON.parse(Buffer.from(inner.body, 'base64').toString('utf8')) as { state: { status: string } }).state.status,
    ).toBe('on');
    const caller = channel.seal(
      Buffer.from(
        JSON.stringify({
          v: 1,
          method: 'POST',
          target: '/api/plugins/voice/relay',
          headers: [
            ['x-po-api-caller-locality', 'local'],
            ['x-po-api-caller-device-id', 'forged'],
            ['x-po-api-caller-step-up', 'verified'],
          ],
          body: Buffer.from('{}').toString('base64'),
        }),
      ),
    );
    if (!caller.ok) throw new Error('Could not seal the caller test request.');
    const callerGateway = await tunnel(publicPort, '/api/remote/request', 'POST', caller.envelope, cookie);
    const openedCaller = channel.open(await callerGateway.json());
    expect(openedCaller.ok).toBe(true);
    if (!openedCaller.ok) throw new Error('Could not open the caller test response.');
    const callerResponse = JSON.parse(Buffer.from(openedCaller.plaintext).toString('utf8')) as {
      body: string;
      status: number;
    };
    expect(callerResponse.status).toBe(200);
    expect(JSON.parse(Buffer.from(callerResponse.body, 'base64').toString('utf8'))).toEqual({
      locality: 'remote',
      deviceId: expect.any(String),
      stepUp: 'not-required',
    });
    // Settings on a phone reads the config and lists clients; activity and single-client reads stay host-only.
    const managementStatus = async (method: string, target: string): Promise<number> => {
      const management = channel.seal(Buffer.from(JSON.stringify({ v: 1, method, target, headers: [] })));
      if (!management.ok) throw new Error('Could not seal the MCP management request.');
      const managementGateway = await tunnel(publicPort, '/api/remote/request', 'POST', management.envelope, cookie);
      const openedManagement = channel.open(await managementGateway.json());
      if (!openedManagement.ok) throw new Error('Could not open the MCP management response.');
      return (JSON.parse(Buffer.from(openedManagement.plaintext).toString('utf8')) as { status: number }).status;
    };
    const mcp = '/api/workspaces/test-workspace/sessions/one/mcp';
    expect(await managementStatus('GET', `${mcp}/clients`)).toBe(200);
    expect(await managementStatus('GET', `${mcp}/config`)).toBe(200);
    expect(await managementStatus('GET', `${mcp}/clients/c`)).toBe(403);
    expect(await managementStatus('GET', `${mcp}/activity`)).toBe(403);
    // Creating and revoking are reachable but need a fresh gesture first.
    expect(await managementStatus('POST', `${mcp}/clients`)).toBe(401);
    expect(await managementStatus('DELETE', `${mcp}/clients/c`)).toBe(401);
    const create = channel.seal(
      Buffer.from(
        JSON.stringify({
          v: 1,
          method: 'POST',
          target: '/api/workspaces/test-workspace/sessions',
          headers: [['content-type', 'application/json']],
          body: Buffer.from(JSON.stringify({ cwd: '/workspace' })).toString('base64'),
        }),
      ),
    );
    if (!create.ok) throw new Error('Could not seal the session creation request.');
    const challenged = await tunnel(publicPort, '/api/remote/request', 'POST', create.envelope, cookie);
    expect(challenged.status).toBe(200);
    const openedChallenge = channel.open(await challenged.json());
    expect(openedChallenge.ok).toBe(true);
    if (!openedChallenge.ok) throw new Error('Could not open the step-up challenge.');
    const challenge = JSON.parse(Buffer.from(openedChallenge.plaintext).toString('utf8')) as {
      status: number;
      body: string;
    };
    expect(challenge.status).toBe(401);
    expect(JSON.parse(Buffer.from(challenge.body, 'base64').toString('utf8'))).toMatchObject({
      action: 'session.create',
    });
    const passkeyStart = await tunnel(publicPort, '/api/remote/passkeys/register/begin', 'POST', {}, cookie);
    expect(passkeyStart.status, await passkeyStart.clone().text()).toBe(200);
    const passkeyCeremony = (await passkeyStart.json()) as { ceremonyId: string; options: unknown };
    expect(passkeyCeremony.ceremonyId).toBeTypeOf('string');
    expect(passkeyCeremony.options).toBeTypeOf('object');
    const invalidPasskey = await tunnel(
      publicPort,
      '/api/remote/passkeys/register/finish',
      'POST',
      { ceremonyId: passkeyCeremony.ceremonyId, response: {} },
      cookie,
    );
    expect(invalidPasskey.status).toBe(400);
    const protocolClient = createClientHandshake();
    const protocolChannel = protocolClient.accept(approval.hostPublicKey)!;
    expect(
      (
        await tunnel(
          publicPort,
          '/api/remote/channel',
          'POST',
          { scope: 'protocol', clientPublicKey: protocolClient.publicKey },
          cookie,
        )
      ).status,
    ).toBe(200);
    const socket = new WebSocket(`ws://127.0.0.1:${String(publicPort)}/api/ws`, {
      headers: { host: PUBLIC_HOST, origin: PUBLIC_ORIGIN, cookie },
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    const echoed = new Promise<string>((resolve, reject) => {
      socket.once('message', (message) => {
        try {
          const opened = protocolChannel.open(JSON.parse(Buffer.from(message as Buffer).toString('utf8')));
          if (!opened.ok) throw new Error(`The echoed protocol frame was refused: ${opened.failure}.`);
          resolve(Buffer.from(opened.plaintext).toString('utf8'));
        } catch (error) {
          reject(error);
        }
      });
      socket.once('error', reject);
    });
    const outbound = protocolChannel.seal(Buffer.from(JSON.stringify({ t: 'smoke' })));
    if (!outbound.ok) throw new Error('Could not seal the protocol frame.');
    socket.send(Buffer.from(JSON.stringify(outbound.envelope)));
    expect(JSON.parse(await echoed)).toEqual({ t: 'smoke' });
    socket.close();
    expect((await tunnel(publicPort, `/api/remote/pair/status?request=${requestId}`)).status).toBe(200);
    expect((await local(control, '/api/remote/disable', 'POST')).status).toBe(200);
    expect(control.remote.tunnelPort()).toBeUndefined();
  });
});

describe('dev proxy through remote control', () => {
  async function pairedTunnel(control: RemoteRuntime): Promise<{ port: number; cookie: string }> {
    await local(control, '/api/remote/settings', 'PUT', { tunnel: { kind: 'named', hostname: PUBLIC_HOST } });
    expect((await local(control, '/api/remote/enable', 'POST')).status).toBe(200);
    const port = control.remote.tunnelPort()!;
    const code = ((await (await local(control, '/api/remote/codes', 'POST')).json()) as { code: string }).code;
    const requestId = (
      (await (await tunnel(port, '/api/remote/pair', 'POST', { code })).json()) as { requestId: string }
    ).requestId;
    expect(
      (
        await local(
          control,
          `/api/remote/pairing/${control.remote.state(undefined, true).pending[0]!.approvalRef}/approve`,
          'POST',
        )
      ).status,
    ).toBe(200);
    const redeemed = await tunnel(port, `/api/remote/pair/status?request=${requestId}`);
    return { port, cookie: redeemed.headers.get('set-cookie')!.split(';')[0]! };
  }

  it.each(['preface', 'legacy', 'invalid', 'oversized', 'silent'] as const)(
    'defers sealed protocol admission for %s first frames',
    async (mode) => {
      const received: unknown[] = [];
      const acceptProtocol = vi.fn<RemoteRuntimeOptions['acceptProtocol']>((_path, link) => {
        link.onMessage((message) => received.push(JSON.parse(new TextDecoder().decode(message))));
        return true;
      });
      const control = await runtime(undefined, { acceptProtocol });
      const { port, cookie } = await pairedTunnel(control);
      const handshake = createClientHandshake();
      const channel = handshake.accept(control.remote.channelPublicKey()!)!;
      expect(
        (
          await tunnel(
            port,
            '/api/remote/channel',
            'POST',
            {
              scope: 'protocol',
              clientPublicKey: handshake.publicKey,
            },
            cookie,
          )
        ).status,
      ).toBe(200);
      const socket = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, {
        headers: { host: PUBLIC_HOST, origin: PUBLIC_ORIGIN, cookie },
      });
      await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      });
      expect(acceptProtocol).not.toHaveBeenCalled();
      const metadata = {
        version: 1,
        deviceId: 'display-device',
        instanceId: 'tab-a',
        clientKind: 'web',
        deviceName: 'My browser',
        nameUpdatedAt: 1,
      };
      const send = (value: unknown) => {
        const sealed = channel.seal(Buffer.from(JSON.stringify(value)));
        if (!sealed.ok) throw new Error('Could not seal test frame.');
        socket.send(JSON.stringify(sealed.envelope));
      };
      if (mode === 'preface') {
        send({ poClient: metadata });
        send({ t: 'smoke' });
      } else if (mode === 'legacy') send({ t: 'smoke' });
      else if (mode === 'invalid') send({ poClient: { version: 1 } });
      else if (mode === 'oversized') socket.send('x'.repeat(8193));
      if (mode === 'preface' || mode === 'legacy') {
        await vi.waitFor(() => expect(received).toEqual([{ t: 'smoke' }]));
        expect(acceptProtocol).toHaveBeenCalledTimes(1);
        expect(acceptProtocol.mock.calls[0]![3]).toEqual(mode === 'preface' ? metadata : undefined);
        expect(acceptProtocol.mock.calls[0]![2]).not.toBe('display-device');
        socket.close();
      } else {
        await new Promise<void>((resolve) => socket.once('close', () => resolve()));
        expect(acceptProtocol).not.toHaveBeenCalled();
        expect(received).toEqual([]);
      }
    },
    15_000,
  );

  // The kernel server migration dropped these routes, so the cockpit's dev sites panel 404ed.
  it('serves a registered dev site and its HMR socket to a paired device', async () => {
    const devServer = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(`${request.method ?? ''} ${request.url ?? ''} host=${request.headers.host ?? ''}`);
    });
    frontends.push(devServer);
    const hmr = new WebSocketServer({ server: devServer });
    protocols.push(hmr);
    hmr.on('connection', (socket, request) => {
      socket.send(`protocol=${socket.protocol} path=${request.url ?? ''}`);
      socket.on('message', (message) => socket.send(`echo:${Buffer.from(message as Buffer).toString('utf8')}`));
    });
    await new Promise<void>((resolve) => devServer.listen(0, '127.0.0.1', resolve));
    const devAddress = devServer.address();
    if (!devAddress || typeof devAddress === 'string') throw new Error('The dev server is not ready.');

    const control = await runtime();
    const { port, cookie } = await pairedTunnel(control);

    const created = await local(control, '/api/remote/dev-proxy/targets', 'POST', {
      name: 'storefront',
      port: devAddress.port,
    });
    expect(created.status).toBe(201);
    expect((await local(control, '/api/remote/dev-proxy/targets', 'POST', { name: 'loop', port })).status).toBe(400);
    expect(await (await local(control, '/api/remote/dev-proxy/targets')).json()).toMatchObject({
      canRegister: true,
      targets: [{ name: 'storefront', port: devAddress.port }],
    });

    expect((await tunnel(port, '/devproxy/storefront/')).status).toBe(401);
    const page = await tunnel(port, '/devproxy/storefront/app?x=1', 'GET', undefined, cookie);
    expect(page.status).toBe(200);
    expect(await page.text()).toMatch(/^GET \/devproxy\/storefront\/app\?x=1 host=127\.0\.0\.1:\d+$/u);
    const posted = await tunnel(port, '/devproxy/storefront/form', 'POST', { a: 1 }, cookie);
    expect(await posted.text()).toMatch(/^POST \/devproxy\/storefront\/form /u);
    expect((await tunnel(port, '/devproxy/missing/', 'GET', undefined, cookie)).status).toBe(404);

    const socket = new WebSocket(`ws://127.0.0.1:${String(port)}/devproxy/storefront/hmr`, ['vite-hmr'], {
      headers: { host: PUBLIC_HOST, origin: PUBLIC_ORIGIN, cookie },
    });
    const messages: string[] = [];
    await new Promise<void>((resolve, reject) => {
      socket.on('message', (message) => {
        messages.push(Buffer.from(message as Buffer).toString('utf8'));
        if (messages.length === 1) socket.send('ping');
        if (messages.length === 2) resolve();
      });
      socket.on('error', reject);
    });
    socket.close();
    expect(messages).toEqual(['protocol=vite-hmr path=/devproxy/storefront/hmr', 'echo:ping']);

    expect((await local(control, '/api/remote/dev-proxy/targets/storefront', 'DELETE')).status).toBe(204);
    expect((await tunnel(port, '/devproxy/storefront/', 'GET', undefined, cookie)).status).toBe(404);
  });
});

describe('sealed host link step-up', () => {
  function key() {
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    return { ...pair, spki: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') };
  }
  function signature(privateKey: ReturnType<typeof key>['privateKey'], tag: string, fields: readonly string[]) {
    return sign('sha256', attestationBytes(tag, fields), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString(
      'base64url',
    );
  }
  async function fixture(
    origin: string,
    kind: 'pairing' | 'passkey' | 'device-key',
    overrides: Partial<RemoteRuntimeOptions> = {},
  ) {
    const forward = vi.fn(async (request: Request) =>
      Response.json({ stepUp: request.headers.get('x-po-api-caller-step-up') }),
    );
    const recordEvent = vi.fn(async () => undefined);
    const control = await runtime(forward, {
      ...overrides,
      telemetry: { recordEvent } as unknown as ServerTelemetry,
      launchTunnel: async ({ acceptOrigin }) => {
        acceptOrigin?.(origin);
        return { ok: true, publicOrigin: origin, stop: async () => {} };
      },
    });
    await control.remote.enable();
    const minted = control.remote.mintPairing()!;
    const claim = control.remote.claim({
      code: minted.code,
      userAgent: 'Phone',
      edgeIp: undefined,
      sourceAddress: undefined,
    });
    if (!claim.ok) throw new Error('Could not claim pairing.');
    control.remote.approve(claim.requestId);
    const session =
      kind === 'passkey' ? control.remote.sessionForPasskey('Browser') : control.remote.redeem(claim.requestId)!;
    const handshake = createClientHandshake();
    const channel = handshake.accept(control.remote.channelPublicKey()!)!;
    expect(control.remote.openChannel(session.record.id, 'http', handshake.publicKey)).toBe(true);
    const biometric = key();
    let trustedDeviceId: string | undefined;
    if (kind === 'device-key') {
      const identity = key();
      const fields = deviceRegisterFields({
        origin,
        hostPublicKey: control.remote.channelPublicKey()!,
        sessionDeviceId: session.record.id,
        identityPublicKey: identity.spki,
        stepUpPublicKey: biometric.spki,
        platform: 'ios',
      });
      const enrolled = await control.remote.registerTrustedDevice(session.record.id, {
        platform: 'ios',
        label: 'Phone',
        identityPublicKey: identity.spki,
        stepUpPublicKey: biometric.spki,
        identityProof: signature(identity.privateKey, DEVICE_REGISTER_TAG, fields),
        stepUpProof: signature(biometric.privateKey, DEVICE_REGISTER_TAG, fields),
      });
      expect(enrolled.ok).toBe(true);
      if (enrolled.ok) trustedDeviceId = enrolled.trustedDeviceId;
    }
    const port = control.remote.tunnelPort()!;
    const call = async (proof?: unknown) => {
      const sealed = channel.seal(
        Buffer.from(
          JSON.stringify({
            v: 1,
            method: 'POST',
            target: '/api/plugins/session-peer/link/prepare',
            headers:
              proof === undefined ? [] : [['x-po-assertion', Buffer.from(JSON.stringify(proof)).toString('base64url')]],
            body: Buffer.from('{}').toString('base64'),
          }),
        ),
      );
      if (!sealed.ok) throw new Error('Could not seal request.');
      const response = await tunnel(
        port,
        '/api/remote/request',
        'POST',
        sealed.envelope,
        `__Host-po_device=${session.token}`,
        true,
        { host: new URL(origin).host, origin },
      );
      const opened = channel.open(await response.json());
      if (!opened.ok) throw new Error('Could not open response.');
      const inner = JSON.parse(Buffer.from(opened.plaintext).toString('utf8')) as { status: number; body: string };
      return {
        status: inner.status,
        body: JSON.parse(Buffer.from(inner.body, 'base64').toString('utf8')) as Record<string, unknown>,
      };
    };
    return { control, session, biometric, forward, call, recordEvent, trustedDeviceId };
  }
  it('names a device-key session by its trusted device, so a team host knows a phone that signed back in', async () => {
    // The account a phone enrolled with is pinned to its trusted device. Every sign-in after that is a new session.
    const callerAccess = vi.fn((): undefined => undefined);
    for (const kind of ['pairing', 'device-key'] as const) {
      callerAccess.mockClear();
      const f = await fixture('https://quick.trycloudflare.com', kind, {
        federation: { verify: async () => undefined, callerAccess },
      });
      await f.call();
      expect(callerAccess).toHaveBeenCalled();
      for (const [deviceId] of callerAccess.mock.calls as unknown as [string][])
        expect(deviceId).toBe(f.trustedDeviceId ?? f.session.record.id);
      expect(f.control.callerAccess(f.session.record.id)).toBeUndefined();
      expect(callerAccess).toHaveBeenLastCalledWith(f.trustedDeviceId ?? f.session.record.id, undefined);
    }
  });
  it('refuses pairing and passkey trust on quick tunnels with the app-only explanation', async () => {
    for (const kind of ['pairing', 'passkey'] as const) {
      const f = await fixture('https://quick.trycloudflare.com', kind);
      const result = await f.call();
      expect(result.status).toBe(403);
      expect(result.body.error).toBe('Linking hosts over a quick tunnel needs the Po app.');
      expect(f.forward).not.toHaveBeenCalled();
      // A failing sealed exchange is recorded by route family, never by its raw path.
      expect(f.recordEvent).toHaveBeenCalledWith(
        'po_server.sealed_http',
        expect.objectContaining({ route_name: 'plugins.session-peer', status_code: 403, response_kind: 'json' }),
      );
      expect(JSON.stringify(f.recordEvent.mock.calls)).not.toContain('link/prepare');
    }
  });
  it('accepts only a fresh real biometric device-key step-up on a quick tunnel', async () => {
    const origin = 'https://quick.trycloudflare.com';
    const f = await fixture(origin, 'device-key');
    expect((await f.call()).status).toBe(401);
    const begun = f.control.remote.beginDeviceStepUp(f.session.record.id, 'peer.link')!;
    const proof = {
      ceremonyId: begun.ceremonyId,
      signature: signature(
        f.biometric.privateKey,
        DEVICE_STEP_UP_TAG,
        deviceStepUpFields({
          origin,
          action: 'peer.link',
          sessionDeviceId: f.session.record.id,
          challengeId: begun.ceremonyId,
          challenge: begun.challenge,
        }),
      ),
    };
    expect(await f.call(proof)).toEqual({ status: 200, body: { stepUp: 'verified' } });
    expect((await f.call(proof)).status).toBe(401);
    expect(f.forward).toHaveBeenCalledTimes(1);
  });
  it('requires and accepts a named-tunnel passkey step-up', async () => {
    const f = await fixture(PUBLIC_ORIGIN, 'passkey');
    expect((await f.call()).status).toBe(401);
    const passkeys = f.control.remote.passkeys();
    const finish = vi.fn<typeof passkeys.finishStepUp>().mockResolvedValue(true);
    vi.spyOn(f.control.remote, 'passkeys').mockReturnValue({ ...passkeys, finishStepUp: finish });
    expect(await f.call({ ceremonyId: 'passkey-ceremony', response: {} })).toEqual({
      status: 200,
      body: { stepUp: 'verified' },
    });
    expect(finish).toHaveBeenCalledWith('passkey-ceremony', `device:${f.session.record.id}`, 'peer.link', {});
  });
  it('changes the public-origin revision on start, stop and a later start', async () => {
    const control = await runtime();
    const initial = control.remote.publicOriginRevision();
    await control.remote.enable();
    const first = control.remote.publicOriginRevision();
    expect(first).toBeGreaterThan(initial);
    await control.remote.disable();
    const stopped = control.remote.publicOriginRevision();
    expect(stopped).toBeGreaterThan(first);
    await control.remote.enable();
    expect(control.remote.publicOriginRevision()).toBeGreaterThan(stopped);
  });
});

describe('a team host over the sealed gateway', () => {
  const ISSUER = 'https://team.example';
  const person = (subject: string) => ({
    principal: { issuer: ISSUER, subject },
    org: 'team',
    device: { keyId: 'key' },
  });
  /** One paired device, and what the host's team says that device is. */
  async function fixture(
    access: CallerAccess,
    account?: AuthPairingIdentity,
    team?: () => HostTeam | 'loading' | undefined,
  ) {
    const forward = vi.fn(async (request: Request) =>
      Response.json({
        access: request.headers.get('x-po-api-caller-access'),
        person: request.headers.get('x-po-api-caller-federation'),
        locality: request.headers.get('x-po-api-caller-locality'),
      }),
    );
    const acceptProtocol = vi.fn(() => true);
    const audit = vi.fn();
    const control = await runtime(forward, {
      federation: { verify: async () => undefined, callerAccess: () => access, team },
      acceptProtocol,
      audit,
    });
    await control.remote.enable();
    const minted = control.remote.mintPairing()!;
    const claim = control.remote.claim({
      code: minted.code,
      userAgent: 'Phone',
      edgeIp: undefined,
      sourceAddress: undefined,
      ...(account ? { accountRequired: true } : {}),
    });
    if (!claim.ok) throw new Error('Could not claim pairing.');
    if (account) expect(control.remote.bindPairingAccount(claim.requestId, account)).toBe(true);
    control.remote.approve(claim.requestId);
    const session = control.remote.redeem(claim.requestId)!;
    const handshake = createClientHandshake();
    const channel = handshake.accept(control.remote.channelPublicKey()!)!;
    expect(control.remote.openChannel(session.record.id, 'http', handshake.publicKey)).toBe(true);
    const call = async (method: string, target: string, headers: [string, string][] = []) => {
      const sealed = channel.seal(
        Buffer.from(JSON.stringify({ v: 1, method, target, headers, body: Buffer.from('').toString('base64') })),
      );
      if (!sealed.ok) throw new Error('Could not seal request.');
      const response = await tunnel(
        control.remote.tunnelPort()!,
        '/api/remote/request',
        'POST',
        sealed.envelope,
        `__Host-po_device=${session.token}`,
      );
      const opened = channel.open(await response.json());
      if (!opened.ok) throw new Error('Could not open response.');
      const inner = JSON.parse(Buffer.from(opened.plaintext).toString('utf8')) as { status: number; body: string };
      return {
        status: inner.status,
        body: JSON.parse(Buffer.from(inner.body, 'base64').toString('utf8')) as Record<string, unknown>,
      };
    };
    return { control, forward, call, audit, session };
  }

  it('stamps nothing on a personal host, so a paired device works as before', async () => {
    const f = await fixture(undefined);
    expect(await f.call('GET', '/api/workspaces')).toEqual({
      status: 200,
      body: { access: null, person: null, locality: 'remote' },
    });
    expect((await f.call('GET', '/api/remote/passkeys')).status).toBe(200);
  });

  it('refuses a device bound to nobody, except to set that device up', async () => {
    const f = await fixture('refused');
    expect((await f.call('GET', '/api/workspaces')).status).toBe(401);
    expect((await f.call('POST', '/api/remote/codes')).status).toBe(401);
    expect((await f.call('GET', '/api/network/peers')).status).toBe(401);
    expect(f.forward).not.toHaveBeenCalled();
    // Each refusal is kept in the audit log, as the host does for the calls it refuses itself.
    expect(f.audit.mock.calls.map(([entry]) => [entry.action, entry.resource, entry.outcome])).toEqual([
      ['GET', '/api/workspaces', 'denied'],
      ['POST', '/api/remote/codes', 'denied'],
      ['GET', '/api/network/peers', 'denied'],
    ]);
    expect(f.audit.mock.calls[0]?.[0].device).toEqual(expect.any(String));
    // Its own state stays readable, so the app can show what to do next.
    expect((await f.call('GET', '/api/remote')).status).toBe(200);
  });

  it('names a teammate, whatever the request claims, and keeps the host itself with the owner', async () => {
    const f = await fixture({ access: 'member', caller: person('ann') });
    const forged: [string, string][] = [
      ['x-po-api-caller-access', 'owner'],
      ['x-po-api-caller-federation', JSON.stringify(person('owner'))],
      ['x-po-api-caller-locality', 'local'],
    ];
    const answered = await f.call('GET', '/api/workspaces', forged);
    expect(answered).toEqual({
      status: 200,
      body: { access: 'member', person: JSON.stringify(person('ann')), locality: 'remote' },
    });
    for (const [method, target] of [
      ['GET', '/api/remote/passkeys'],
      ['POST', '/api/remote/codes'],
      ['POST', '/api/remote/disable'],
      ['PUT', '/api/remote/settings'],
      ['DELETE', '/api/remote/devices/another'],
    ] as const)
      expect((await f.call(method, target)).status, target).toBe(403);
    // The app offers to claim every host it pairs: a teammate is told the device is theirs here, and nothing is claimed.
    expect(await f.call('POST', '/api/remote/federation/claim')).toEqual({
      status: 200,
      body: { claimed: false, teammate: true },
    });
    // Work between hosts never starts from a teammate's device.
    await f.call('GET', '/api/network/peers');
    expect(f.forward).toHaveBeenLastCalledWith(expect.objectContaining({ url: 'http://po.local/api/network/peers' }));
  });

  it.each(['ann', 'owner'])(
    'keeps narrow pairing for %s a member and refuses missing or changed team authority',
    async (subject) => {
      const account = { issuer: ISSUER, subject, org: 'team' };
      const admitted: HostTeam = { issuer: ISSUER, org: 'team', size: 2, role: () => 'owner' };
      let team: HostTeam | 'loading' | undefined = admitted;
      const f = await fixture({ access: 'owner', caller: person('owner') }, account, () => team);
      const answered = await f.call('GET', '/api/workspaces', [['x-po-api-caller-access', 'owner']]);
      expect(answered.status).toBe(200);
      expect(answered.body.access).toBe('member');
      expect(JSON.parse(answered.body.person as string)).toEqual({
        principal: { issuer: ISSUER, subject },
        org: 'team',
        device: { keyId: `pairing:${f.session.record.id}` },
      });
      const returning = f.control.remote.sessionForPasskey('Browser', account)!;
      expect(f.control.callerAccess(returning.record.id)).toMatchObject({
        access: 'member',
        caller: { principal: { subject } },
      });
      f.forward.mockClear();
      for (const path of [
        '/api/remote/trusted-devices',
        '/api/remote/federation/enroll',
        '/api/network/settings-consent',
      ]) {
        expect((await f.call('POST', path)).status, path).toBe(403);
      }
      expect(f.forward).not.toHaveBeenCalled();
      for (const changed of [
        undefined,
        'loading' as const,
        { ...admitted, issuer: 'https://other' },
        { ...admitted, org: 'other' },
        { ...admitted, size: 1, role: () => undefined },
      ]) {
        team = changed;
        expect(f.control.callerAccess(f.session.record.id)).toBe('refused');
        expect((await f.call('GET', '/api/workspaces')).status).toBe(401);
      }
    },
  );

  it('stamps the owner on the owner device and leaves the remote routes open to it', async () => {
    const f = await fixture({ access: 'owner', caller: person('owner') });
    expect((await f.call('GET', '/api/workspaces')).body.access).toBe('owner');
    expect((await f.call('GET', '/api/remote/passkeys')).status).toBe(200);
  });
});

describe('tunnel gates', () => {
  const MCP = '/api/workspaces/w/sessions/s/mcp';

  async function paired(forward = vi.fn(async () => Response.json({ forwarded: true }))) {
    const control = await runtime(forward);
    await control.remote.enable();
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
    const handshake = createClientHandshake();
    const channel = handshake.accept(control.remote.channelPublicKey()!)!;
    expect(control.remote.openChannel(session.record.id, 'http', handshake.publicKey)).toBe(true);
    const port = control.remote.tunnelPort()!;
    const cookie = `__Host-po_device=${session.token}`;
    const sealedCall = async (method: string, target: string) => {
      const sealed = channel.seal(Buffer.from(JSON.stringify({ v: 1, method, target, headers: [] })));
      if (!sealed.ok) throw new Error('Could not seal request.');
      const opened = channel.open(
        await (await tunnel(port, '/api/remote/request', 'POST', sealed.envelope, cookie)).json(),
      );
      if (!opened.ok) throw new Error('Could not open response.');
      const inner = JSON.parse(Buffer.from(opened.plaintext).toString('utf8')) as { status: number; body: string };
      return {
        status: inner.status,
        body: JSON.parse(Buffer.from(inner.body, 'base64').toString('utf8')) as Record<string, unknown>,
      };
    };
    return { forward, port, cookie, sealedCall };
  }

  it('rejects a raw reverse proxy even if it forwards a trusted hostname', async () => {
    const { forward, port } = await paired();
    const response = await tunnel(port, '/api/remote/relay/state', 'GET', undefined, undefined, false, {
      host: 'proxy.example',
      'x-forwarded-host': PUBLIC_HOST,
      'x-po-csrf': '1',
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('Raw reverse proxies are unsupported');
    expect(forward).not.toHaveBeenCalled();
  });

  it('refuses a cross-origin tunnel write before any route runs', async () => {
    const { forward, port } = await paired();
    const response = await tunnel(port, MCP, 'POST', {}, undefined, true, { origin: 'https://evil.example' });
    expect(response.status).toBe(403);
    expect(((await response.json()) as { error: string }).error).toMatch(/^Tunnel request refused: /u);
    expect(forward).not.toHaveBeenCalled();
  });

  it('refuses an unpaired device, and a paired one outside the sealed gateway', async () => {
    const { forward, port, cookie } = await paired();
    const unpaired = await tunnel(port, '/api/workspaces');
    expect(unpaired.status).toBe(401);
    expect(await unpaired.json()).toEqual({ error: 'This device is not paired.' });
    const unsealed = await tunnel(port, '/api/workspaces', 'GET', undefined, cookie);
    expect(unsealed.status).toBe(401);
    expect(await unsealed.json()).toEqual({ error: 'Remote HTTP requests must use the sealed gateway.' });
    expect(forward).not.toHaveBeenCalled();
  });

  it('forwards public Session MCP routes without a device or an Origin, and nothing else of the MCP surface', async () => {
    const { forward, port } = await paired();
    expect((await tunnel(port, MCP, 'POST', {}, undefined, false)).status).toBe(200);
    expect((await tunnel(port, `/.well-known/oauth-protected-resource${MCP}`)).status).toBe(200);
    expect((await tunnel(port, '/.well-known/oauth-authorization-server')).status).toBe(200);
    expect(forward).toHaveBeenCalledTimes(3);
    expect((await tunnel(port, `${MCP}/config`)).status).toBe(401);
    expect(forward).toHaveBeenCalledTimes(3);
  });

  it('keeps Session MCP management a phone may not do on the host', async () => {
    const { forward, sealedCall } = await paired();
    for (const route of [`${MCP}/activity`, `${MCP}/conversations`]) {
      expect(await sealedCall('GET', route)).toEqual({
        status: 403,
        body: { error: 'Session MCP management is only available on the host.' },
      });
    }
    expect(forward).not.toHaveBeenCalled();
    expect((await sealedCall('GET', `${MCP}/config`)).status).toBe(200);
    expect(forward).toHaveBeenCalledOnce();
  });

  it('forwards opt-in named Cloudflare monitoring without disabling or restarting on degraded probes and cancels on disable', async () => {
    const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-remote-fake-cf-'));
    homes.push(fakeDir);
    const fakeCloudflared = path.join(fakeDir, 'cloudflared');
    fs.writeFileSync(
      fakeCloudflared,
      [
        '#!/usr/bin/env node',
        "process.stdout.write('Registered tunnel connection\n');",
        'const keepAlive = setInterval(() => {}, 60_000);',
        "process.on('SIGTERM', () => { clearInterval(keepAlive); process.exit(0); });",
      ].join('\n'),
      { mode: 0o700 },
    );

    let now = 0;
    let nextId = 1;
    const timers = new Map<number, { runAt: number; callback: () => void }>();
    const timer = (callback: () => void, delayMs: number = 0): (() => void) => {
      const id = nextId++;
      timers.set(id, { runAt: now + Math.max(0, delayMs), callback });
      return () => {
        timers.delete(id);
      };
    };
    const advanceBy = async (ms: number): Promise<void> => {
      const target = now + ms;
      while (true) {
        let nextEntry: [number, { runAt: number; callback: () => void }] | undefined;
        for (const entry of timers.entries()) {
          if (entry[1].runAt <= target && (nextEntry === undefined || entry[1].runAt < nextEntry[1].runAt)) {
            nextEntry = entry;
          }
        }
        if (nextEntry === undefined) break;
        const [id, item] = nextEntry;
        timers.delete(id);
        now = item.runAt;
        item.callback();
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      }
      now = target;
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };

    let healthy = true;
    const events: TunnelHealthEvent[] = [];
    const instance = await runtime(undefined, {
      launchTunnel: undefined,
      environment: { PO_CLOUDFLARED: fakeCloudflared },
      tunnelSpawnProcess: spawn,
      namedTunnelMonitor: {
        enabled: true,
        onHealthChange: (event) => events.push(event),
        timer,
        probe: async (url) => {
          if (!healthy) throw new Error('ECONNRESET');
          return url.endsWith('/api/health') ? { status: 401, body: '' } : { status: 200, body: PAIRING_PAGE_MARKER };
        },
      },
    });

    const configured = await local(instance, '/api/remote/settings', 'PUT', {
      tunnel: { kind: 'named', hostname: 'staging.example.test', name: 'po-staging' },
    });
    expect(configured.status).toBe(200);

    const enabled = await local(instance, '/api/remote/enable', 'POST');
    expect(enabled.status).toBe(200);
    const enabledState = ((await enabled.json()) as { state: { status: string; publicUrl?: string } }).state;
    expect(enabledState.status).toBe('on');
    expect(enabledState.publicUrl).toBe('https://staging.example.test');

    healthy = false;
    await advanceBy(90_000);
    expect(events).toEqual([{ status: 'degraded', reason: 'transport_failure', consecutiveFailures: 3 }]);

    // Remote access remains on: monitoring observes without disabling or restarting the connector.
    const state = ((await (await local(instance, '/api/remote')).json()) as { state: { status: string } }).state;
    expect(state.status).toBe('on');

    // Disabling cancels monitoring cleanly.
    const disabled = await local(instance, '/api/remote/disable', 'POST');
    expect(disabled.status).toBe(200);
    expect(timers.size).toBe(0);
  });
});

describe('injected server and WebSocket factories', () => {
  it('requires options.createRemoteServer when binding a listener', async () => {
    const instance = await runtime(undefined, { createRemoteServer: undefined });
    const result = await instance.remote.enable();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('options.createRemoteServer');
  });

  it('passes noServer and maxPayload options to options.createWebSocketServer', async () => {
    const createWebSocketServer = vi.fn((options: RemoteWebSocketServerOptions) => new WebSocketServer(options));
    const createRemoteServer = vi.fn((onRequest: RemoteRequestListener, tls?: RemoteServerTlsOptions) =>
      tls === undefined ? createServer(onRequest) : createHttpsServer(tls, onRequest),
    );
    const instance = await runtime(undefined, { createRemoteServer, createWebSocketServer });
    await instance.remote.enable();
    expect(createRemoteServer).toHaveBeenCalledTimes(1);
    expect(createWebSocketServer).toHaveBeenCalledWith({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  });
});
