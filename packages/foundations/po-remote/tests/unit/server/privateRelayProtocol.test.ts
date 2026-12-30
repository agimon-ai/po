import fs from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { poClientMetadataPreface } from '@agimon-ai/po-core/clientMetadata';
import type { ProtocolLink } from '@agimon-ai/po-core/protocolTransport';
import { createNodePlatform, NodeExecutionEnv, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { createClientHandshake as rawCreateClientHandshake } from '@agimon-ai/po-web-security/node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDevProxyStoreAsync } from '../../../src/services/devProxyStore';
import { createRemoteAccessStoreAsync, defaultRemoteStateDir } from '../../../src/services/remoteAccessStore';
import {
  createRemoteRuntime,
  type RemoteRuntime,
  type RemoteRuntimeOptions,
} from '../../../src/services/remoteRuntime';
import { asyncContext, hostCrypto } from '../hostCrypto';

const nodePlatform = createNodePlatform();
const hostPath = nodePlatform.path;
const createClientHandshake = () => rawCreateClientHandshake(NodeWebSecurityCryptoLive);

/**
 * The relay's live protocol: `POST /api/remote/protocol` with length-prefixed frames in the request and the response,
 * in place of the WebSocket upgrade the relay cannot carry. The admission it runs is the socket's own, so these tests
 * pin what is new (the door, the framing, the bounds) and that the same gates stand in front of it.
 */
const trust = { publicKey: Buffer.alloc(32, 7).toString('base64url'), revision: 1 };
const ORIGIN = 'https://cloud.example.com';
const PUBLIC_ORIGIN = 'https://remote.example.com';
const ROUTE = '/api/private-relay/org-1/host-1';
const CAPABILITY = Buffer.alloc(32, 9).toString('base64url');
const PROTOCOL_HEADER = 'x-po-relay-protocol';
const RESPONSE_HEADER = 'x-po-relay-response';
const encoder = new TextEncoder();
const homes: string[] = [];
const runtimes: RemoteRuntime[] = [];

type ClientChannel = NonNullable<ReturnType<ReturnType<typeof createClientHandshake>['accept']>>;
interface Phone {
  cookie: string;
  device: string;
  protocol: ClientChannel;
}
interface Accepted {
  pathname: string;
  device: string;
  metadata: unknown;
  link: ProtocolLink;
  closed: ReturnType<typeof vi.fn>;
}

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((control) => control.close()));
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

/** A host whose protocol is an echo, recording what was admitted and whether each link was closed. */
async function started(overrides: Partial<RemoteRuntimeOptions> = {}) {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-relay-protocol-'));
  homes.push(homeDirectory);
  const accepted: Accepted[] = [];
  const stateDir = defaultRemoteStateDir(hostPath, homeDirectory);
  const env = new NodeExecutionEnv({ cwd: homeDirectory });
  const control = createRemoteRuntime({
    asyncContext,
    hostCrypto,
    webSecurityCrypto: NodeWebSecurityCryptoLive,
    path: hostPath,
    remoteAccessStore: await createRemoteAccessStoreAsync(
      env,
      { path: hostPath, stateDir, hostProcess: nodePlatform.hostProcess },
      BACKGROUND_CONTEXT,
    ),
    devProxyStore: await createDevProxyStoreAsync(
      env,
      { path: hostPath, stateDir, hostProcess: nodePlatform.hostProcess },
      BACKGROUND_CONTEXT,
    ),
    createRemoteServer: (onRequest, tls) =>
      tls === undefined ? createServer(onRequest) : createHttpsServer(tls, onRequest),
    homeDirectory,
    registrationToken: 'isolated-registration-token',
    bundleTrust: () => trust,
    attestHost: () => 'attestation',
    onNotice: () => undefined,
    forward: async () => Response.json({ forwarded: true }),
    acceptProtocol: (pathname, link, device, metadata) => {
      const closed = vi.fn();
      link.onClose(closed);
      link.onMessage((message) => link.send(message));
      accepted.push({ pathname, device, metadata, link, closed });
      return true;
    },
    privateRelay: { origin: ORIGIN, pairingRoute: ROUTE, capability: CAPABILITY, open: async () => ({ close() {} }) },
    ...overrides,
  });
  runtimes.push(control);
  await control.remote.enable();
  return { control, accepted };
}

function call(control: RemoteRuntime, route: string, init: { method?: string; body?: unknown; cookie?: string } = {}) {
  const method = init.method ?? 'GET';
  return control.fetchPrivateRelay(
    new Request(`${ORIGIN}${route}`, {
      method,
      headers: {
        ...(init.cookie === undefined ? {} : { cookie: init.cookie }),
        ...(method === 'GET' ? {} : { 'content-type': 'application/json', origin: ORIGIN }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }),
  );
}

/** A phone paired through the relay, with the host's `protocol` channel open. `scope: 'http'` opens the wrong one. */
async function pairedDevice(
  control: RemoteRuntime,
  options: { scope?: 'protocol' | 'http' | 'none' } = {},
): Promise<Phone> {
  const minted = control.remote.mintPairing()!;
  const claimed = await call(control, '/api/remote/pair', { method: 'POST', body: { code: minted.code } });
  const { requestId } = (await claimed.json()) as { requestId: string };
  expect(control.remote.approve(requestId)).toBe('approved');
  const redeemed = await call(control, `/api/remote/pair/status?request=${requestId}`);
  const approval = (await redeemed.json()) as { hostPublicKey: string };
  const cookie = redeemed.headers.get('set-cookie')!.split(';')[0]!;
  const handshake = createClientHandshake();
  const protocol = handshake.accept(approval.hostPublicKey)!;
  const scope = options.scope ?? 'protocol';
  if (scope !== 'none') {
    const opened = await call(control, '/api/remote/channel', {
      method: 'POST',
      cookie,
      body: { scope, clientPublicKey: handshake.publicKey },
    });
    expect(opened.status).toBe(200);
  }
  return { cookie, device: control.remote.authorize(cookie.split('=')[1])!, protocol };
}

const lengthPrefixed = (payload: Uint8Array): Uint8Array => {
  const out = new Uint8Array(4 + payload.length);
  new DataView(out.buffer).setUint32(0, payload.length);
  out.set(payload, 4);
  return out;
};

/** One sealed protocol message, framed as the client sends it. */
function sealedFrame(channel: ClientChannel, text: string): Uint8Array {
  const sealed = channel.seal(encoder.encode(text));
  if (!sealed.ok) throw new Error(sealed.failure);
  return lengthPrefixed(encoder.encode(JSON.stringify(sealed.envelope)));
}

/** The request body of a live protocol: written to as the client speaks, and observable when the host stops reading. */
function duplex() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(started) {
      controller = started;
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    stream,
    push: (bytes: Uint8Array) => controller.enqueue(bytes),
    end: () => controller.close(),
    cancelled: () => cancelled,
  };
}

/** The frames the host sends, read off the response. */
function frames(response: Response) {
  const reader = response.body!.getReader();
  let buffer = Buffer.alloc(0);
  return {
    async next(): Promise<Buffer | undefined> {
      for (;;) {
        if (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0)) {
          const length = buffer.readUInt32BE(0);
          const frame = buffer.subarray(4, 4 + length);
          buffer = buffer.subarray(4 + length);
          return frame;
        }
        const { done, value } = await reader.read();
        if (done) return undefined;
        buffer = Buffer.concat([buffer, value]);
      }
    },
    async drain(): Promise<number> {
      let total = buffer.length;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return total;
        total += value.byteLength;
      }
    },
  };
}

function openProtocol(
  control: RemoteRuntime,
  init: { cookie?: string; selector?: string | null; body?: ReadableStream<Uint8Array>; signal?: AbortSignal },
): Promise<Response> {
  return control.fetchPrivateRelay(
    new Request(`${ORIGIN}/api/remote/protocol`, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        origin: ORIGIN,
        ...(init.cookie === undefined ? {} : { cookie: init.cookie }),
        ...(init.selector === null ? {} : { [PROTOCOL_HEADER]: init.selector ?? '/api/ws' }),
      },
      ...(init.signal === undefined ? {} : { signal: init.signal }),
      ...(init.body === undefined ? {} : { body: init.body, duplex: 'half' }),
    }),
  );
}

const preface = () =>
  JSON.stringify(
    poClientMetadataPreface({
      version: 1,
      deviceId: 'device-1',
      instanceId: 'app-1',
      clientKind: 'ios',
      deviceName: 'Phone',
      nameUpdatedAt: 1,
    } as never),
  );

/** Opens the protocol and speaks the preface, leaving an admitted echo link. */
async function admitted(settings: Parameters<RemoteRuntime['remote']['updateSettings']>[0] = {}) {
  const made = await started();
  await made.control.remote.updateSettings(settings);
  const phone = await pairedDevice(made.control);
  const body = duplex();
  const response = await openProtocol(made.control, { cookie: phone.cookie, body: body.stream });
  expect(response.status).toBe(200);
  body.push(sealedFrame(phone.protocol, preface()));
  await vi.waitFor(() => expect(made.accepted).toHaveLength(1));
  return { ...made, phone, body, response, read: frames(response) };
}

describe('the relay protocol door', () => {
  it('admits the protocol and carries sealed frames both ways', async () => {
    const { control, accepted, phone, body, response, read } = await admitted();
    expect(response.headers.get(PROTOCOL_HEADER)).toBe('1');
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get(RESPONSE_HEADER)).toBeNull();
    // The preface was the admission frame: the protocol was opened for this device and told who it is.
    expect(accepted[0]).toMatchObject({
      pathname: '/api/ws',
      device: phone.device,
      metadata: { deviceId: 'device-1', instanceId: 'app-1' },
    });
    body.push(sealedFrame(phone.protocol, JSON.stringify({ t: 'ping', n: 3 })));
    const echoed = await read.next();
    const opened = phone.protocol.open(JSON.parse(echoed!.toString('utf8')));
    expect(opened.ok && Buffer.from(opened.plaintext).toString('utf8')).toBe(JSON.stringify({ t: 'ping', n: 3 }));
    expect(control.remote.isDeviceConnected(phone.device)).toBe(true);
    expect(accepted[0]!.closed).not.toHaveBeenCalled();
  });

  it('reassembles frames however the carrier splits them', async () => {
    const { phone, body, read } = await admitted();
    // Two frames in one chunk, then a third a byte at a time, across its length prefix and its payload.
    body.push(
      Buffer.concat([
        sealedFrame(phone.protocol, JSON.stringify({ t: 'one' })),
        sealedFrame(phone.protocol, JSON.stringify({ t: 'two' })),
      ]),
    );
    for (const byte of sealedFrame(phone.protocol, JSON.stringify({ t: 'three' }))) body.push(Uint8Array.of(byte));
    const seen: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const opened = phone.protocol.open(JSON.parse((await read.next())!.toString('utf8')));
      seen.push(opened.ok ? Buffer.from(opened.plaintext).toString('utf8') : opened.failure);
    }
    expect(seen).toEqual([JSON.stringify({ t: 'one' }), JSON.stringify({ t: 'two' }), JSON.stringify({ t: 'three' })]);
  });

  it('serves only the socket path the protocol is opened on today', async () => {
    const { control, accepted } = await started();
    const phone = await pairedDevice(control);
    const selectors: (string | null)[] = [
      '/api/workspaces/w/ws',
      '/api/workspaces/w/sessions/s/ws',
      '/api/networks/n/relay',
      '/api/ws/',
      '/api/ws?x=1',
      '//api/ws',
      '/api/WS',
      '',
      null,
    ];
    for (const selector of selectors) {
      const body = duplex();
      const response = await openProtocol(control, { cookie: phone.cookie, selector, body: body.stream });
      expect(response.status, String(selector)).toBe(400);
      expect(response.headers.get(PROTOCOL_HEADER), String(selector)).toBeNull();
      await vi.waitFor(() => expect(body.cancelled(), String(selector)).toBe(true));
    }
    expect(accepted).toHaveLength(0);
  });

  it('wants a paired cookie and the protocol channel, and the HTTP channel does not stand in', async () => {
    const { control, accepted } = await started();
    const httpOnly = await pairedDevice(control, { scope: 'http' });
    const noChannel = await pairedDevice(control, { scope: 'none' });
    const cases: [string, string | undefined][] = [
      ['no cookie', undefined],
      ['a forged cookie', '__Host-po_device=forged'],
      ['only the HTTP channel', httpOnly.cookie],
      ['no channel', noChannel.cookie],
    ];
    for (const [name, cookie] of cases) {
      const body = duplex();
      const response = await openProtocol(control, { body: body.stream, ...(cookie === undefined ? {} : { cookie }) });
      expect(response.status, name).toBe(401);
      expect(response.headers.get(PROTOCOL_HEADER), name).toBeNull();
      await vi.waitFor(() => expect(body.cancelled(), name).toBe(true));
    }
    expect(accepted).toHaveLength(0);
  });

  it('answers a request with no body, and keeps the origin rule the tunnel has', async () => {
    const { control, accepted } = await started();
    const phone = await pairedDevice(control);
    expect((await openProtocol(control, { cookie: phone.cookie })).status).toBe(400);
    const body = duplex();
    const foreign = await control.fetchPrivateRelay(
      new Request(`${ORIGIN}/api/remote/protocol`, {
        method: 'POST',
        headers: { cookie: phone.cookie, origin: 'https://evil.example', [PROTOCOL_HEADER]: '/api/ws' },
        body: body.stream,
        duplex: 'half',
      } as RequestInit),
    );
    expect(foreign.status).toBe(403);
    await vi.waitFor(() => expect(body.cancelled()).toBe(true));
    // It is a POST door: nothing else reaches it.
    const get = await control.fetchPrivateRelay(
      new Request(`${ORIGIN}/api/remote/protocol`, { method: 'GET', headers: { cookie: phone.cookie } }),
    );
    expect(get.status).toBe(404);
    expect(accepted).toHaveLength(0);
  });

  it('is the relay’s alone: the local listener and a public tunnel do not answer it', async () => {
    const { control, accepted } = await started();
    const phone = await pairedDevice(control);
    const local = await control.fetchLocal(
      new Request('http://po.local/api/remote/protocol', {
        method: 'POST',
        headers: { cookie: phone.cookie, [PROTOCOL_HEADER]: '/api/ws' },
        body: new Uint8Array(0),
      }),
    );
    expect(local.status).toBe(404);

    const tunnelled = await started({
      privateRelay: undefined,
      launchTunnel: async ({ acceptOrigin }) => {
        acceptOrigin?.(PUBLIC_ORIGIN);
        return { ok: true, publicOrigin: PUBLIC_ORIGIN, stop: async () => undefined };
      },
    });
    const minted = tunnelled.control.remote.mintPairing()!;
    const claim = tunnelled.control.remote.claim({
      code: minted.code,
      userAgent: 'Phone',
      edgeIp: undefined,
      sourceAddress: undefined,
    });
    if (!claim.ok) throw new Error('Could not claim pairing.');
    tunnelled.control.remote.approve(claim.requestId);
    const session = tunnelled.control.remote.redeem(claim.requestId)!;
    const handshake = createClientHandshake();
    expect(tunnelled.control.remote.openChannel(session.record.id, 'protocol', handshake.publicKey)).toBe(true);
    const viaTunnel = await new Promise<{ status: number; header: string | string[] | undefined }>(
      (resolve, reject) => {
        const outgoing = httpRequest(
          {
            host: '127.0.0.1',
            port: tunnelled.control.remote.tunnelPort()!,
            path: '/api/remote/protocol',
            method: 'POST',
            headers: {
              host: 'remote.example.com',
              origin: PUBLIC_ORIGIN,
              cookie: `__Host-po_device=${session.token}`,
              [PROTOCOL_HEADER]: '/api/ws',
            },
          },
          (response) => {
            response.resume();
            resolve({ status: response.statusCode ?? 0, header: response.headers[PROTOCOL_HEADER] });
          },
        );
        outgoing.on('error', reject);
        outgoing.end();
      },
    );
    expect(viaTunnel.status).toBe(401);
    expect(viaTunnel.header).toBeUndefined();
    expect(accepted).toHaveLength(0);
    expect(tunnelled.accepted).toHaveLength(0);
  });
});

describe('how long a live protocol lives, and what replaces it', () => {
  it('lives until revoked unless the owner turns session expiry on, then ends when its session idles out', async () => {
    // Off by default: a paired session lasts until it is revoked or remote access is switched off.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const forever = await admitted();
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(forever.accepted[0]!.closed).not.toHaveBeenCalled();
      expect(forever.control.remote.authorize(forever.phone.cookie.split('=')[1])).toBe(forever.phone.device);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends when its session idles out, since the stream itself does not keep the session alive', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { control, accepted, phone, body, read } = await admitted({ sessionExpiryEnabled: true, idleMinutes: 30 });
      const token = phone.cookie.split('=')[1]!;
      await vi.advanceTimersByTimeAsync(25 * 60_000);
      // Traffic on the stream is not a request the session sees, so it earns no time.
      body.push(sealedFrame(phone.protocol, JSON.stringify({ t: 'alive' })));
      expect((await read.next())!.length).toBeGreaterThan(0);
      // An authorized request does: it moves the idle deadline, so the stream outlives the first deadline.
      expect(control.remote.authorize(token)).toBe(phone.device);
      await vi.advanceTimersByTimeAsync(25 * 60_000);
      expect(accepted[0]!.closed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      await vi.waitFor(() => expect(accepted[0]!.closed).toHaveBeenCalled());
      await read.drain();
      expect(control.remote.authorize(token)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not follow a re-keyed protocol channel: the next frame under the new key ends it', async () => {
    const { control, accepted, phone, body, read } = await admitted();
    const next = createClientHandshake();
    const rekeyed = next.accept(control.remote.channelPublicKey()!)!;
    const reopened = await call(control, '/api/remote/channel', {
      method: 'POST',
      cookie: phone.cookie,
      body: { scope: 'protocol', clientPublicKey: next.publicKey },
    });
    expect(reopened.status).toBe(200);
    // The old stream is still the old channel's until something is sent on it.
    expect(accepted[0]!.closed).not.toHaveBeenCalled();
    body.push(sealedFrame(rekeyed, JSON.stringify({ t: 'new key' })));
    await read.drain();
    await vi.waitFor(() => expect(accepted[0]!.closed).toHaveBeenCalled());
    // A new stream under the new key is admitted.
    const again = duplex();
    const second = await openProtocol(control, { cookie: phone.cookie, body: again.stream });
    expect(second.status).toBe(200);
    again.push(sealedFrame(rekeyed, preface()));
    await vi.waitFor(() => expect(accepted).toHaveLength(2));
  });

  it('has no fallback: another method, path or upgrade is not the protocol', async () => {
    const { control, accepted } = await started();
    const phone = await pairedDevice(control);
    for (const [method, route] of [
      ['GET', '/api/remote/protocol'],
      ['HEAD', '/api/remote/protocol'],
      ['PUT', '/api/remote/protocol'],
      ['PATCH', '/api/remote/protocol'],
      ['DELETE', '/api/remote/protocol'],
      ['GET', '/api/ws'],
      ['POST', '/api/ws'],
      ['POST', '/api/remote/protocol/'],
      ['POST', '/api/remote/protocol/x'],
      ['POST', '/api/workspaces/w/ws'],
    ] as const) {
      const response = await control.fetchPrivateRelay(
        new Request(`${ORIGIN}${route}`, {
          method,
          headers: {
            cookie: phone.cookie,
            origin: ORIGIN,
            upgrade: 'websocket',
            [PROTOCOL_HEADER]: '/api/ws',
          },
        }),
      );
      expect(response.status, `${method} ${route}`).toBe(404);
      expect(response.headers.get(PROTOCOL_HEADER), `${method} ${route}`).toBeNull();
    }
    expect(accepted).toHaveLength(0);
  });
});

describe('what the host refuses on the live protocol', () => {
  it('ends the stream on a length that outgrows the admission frame, without waiting for its bytes', async () => {
    const { control, accepted } = await started();
    const phone = await pairedDevice(control);
    const body = duplex();
    const response = await openProtocol(control, { cookie: phone.cookie, body: body.stream });
    // Declared 8 KiB + 1, and not one byte of it follows: the length alone is enough to refuse.
    body.push(Uint8Array.of(0, 0, 0x20, 0x01));
    expect(await frames(response).drain()).toBe(0);
    await vi.waitFor(() => expect(body.cancelled()).toBe(true));
    expect(accepted).toHaveLength(0);
  });

  it.each([
    ['a zero length', Uint8Array.of(0, 0, 0, 0)],
    ['a length near 4 GiB', Uint8Array.of(0xff, 0xff, 0xff, 0xff)],
  ])('ends an admitted protocol on %s', async (_name, header) => {
    const { accepted, body, read } = await admitted();
    body.push(header);
    expect(await read.drain()).toBeGreaterThanOrEqual(0);
    await vi.waitFor(() => expect(accepted[0]!.closed).toHaveBeenCalled());
    expect(body.cancelled()).toBe(true);
  });

  it('ends the stream when the request body stops inside a frame', async () => {
    const { accepted, body, phone, read } = await admitted();
    body.push(sealedFrame(phone.protocol, JSON.stringify({ t: 'whole' })).subarray(0, 9));
    body.end();
    await read.drain();
    await vi.waitFor(() => expect(accepted[0]!.closed).toHaveBeenCalled());
  });

  it('ends the stream when the client closes its side cleanly', async () => {
    const { accepted, body, read } = await admitted();
    body.end();
    await read.drain();
    await vi.waitFor(() => expect(accepted[0]!.closed).toHaveBeenCalled());
  });

  it('refuses an admission frame that is not sealed, and a replayed one', async () => {
    const plain = await started();
    const phonePlain = await pairedDevice(plain.control);
    const bodyPlain = duplex();
    const plainResponse = await openProtocol(plain.control, { cookie: phonePlain.cookie, body: bodyPlain.stream });
    bodyPlain.push(lengthPrefixed(encoder.encode(JSON.stringify([{ t: 'hello' }]))));
    await frames(plainResponse).drain();
    expect(plain.accepted).toHaveLength(0);

    const { accepted, phone, body, read } = await admitted();
    const frame = sealedFrame(phone.protocol, JSON.stringify({ t: 'once' }));
    body.push(frame);
    expect((await read.next())!.length).toBeGreaterThan(0);
    body.push(frame);
    await read.drain();
    await vi.waitFor(() => expect(accepted[0]!.closed).toHaveBeenCalled());
  });

  it('ends a live stream when its device is revoked, and when remote access is switched off', async () => {
    const first = await admitted();
    expect(await first.control.remote.revokeDevice(first.phone.device)).toBe(true);
    await first.read.drain();
    await vi.waitFor(() => expect(first.accepted[0]!.closed).toHaveBeenCalled());
    // Whatever the revoked cookie sends next reaches nothing.
    expect((await openProtocol(first.control, { cookie: first.phone.cookie, body: duplex().stream })).status).toBe(401);

    const second = await admitted();
    await second.control.remote.disable();
    await second.read.drain();
    await vi.waitFor(() => expect(second.accepted[0]!.closed).toHaveBeenCalled());
  });

  it('ends a live stream when the carrier abandons it', async () => {
    const made = await started();
    const phone = await pairedDevice(made.control);
    const carrier = new AbortController();
    const body = duplex();
    const response = await openProtocol(made.control, {
      cookie: phone.cookie,
      body: body.stream,
      signal: carrier.signal,
    });
    body.push(sealedFrame(phone.protocol, preface()));
    await vi.waitFor(() => expect(made.accepted).toHaveLength(1));
    carrier.abort();
    await vi.waitFor(() => expect(made.accepted[0]!.closed).toHaveBeenCalled());
    await frames(response)
      .drain()
      .catch(() => 0);
  });

  it('closes a client that stops reading rather than queueing for it without end', async () => {
    const made = await started({
      acceptProtocol: (pathname, link, device, metadata) => {
        const closed = vi.fn();
        link.onClose(closed);
        // Every message asked of the host is answered with 40 MiB the client never reads.
        link.onMessage(() => {
          for (let sent = 0; sent < 40; sent += 1) link.send(encoder.encode('x'.repeat(1024 * 1024)));
        });
        made.accepted.push({ pathname, device, metadata, link, closed });
        return true;
      },
    });
    const phone = await pairedDevice(made.control);
    const body = duplex();
    const response = await openProtocol(made.control, { cookie: phone.cookie, body: body.stream });
    body.push(sealedFrame(phone.protocol, JSON.stringify([{ t: 'ask' }])));
    await vi.waitFor(() => expect(made.accepted).toHaveLength(1));
    await vi.waitFor(() => expect(made.accepted[0]!.closed).toHaveBeenCalled());
    // What was queued stops at the bound instead of reaching the 40 MiB asked for.
    const queued = await frames(response).drain();
    expect(queued).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(queued).toBeGreaterThan(0);
  });
});
