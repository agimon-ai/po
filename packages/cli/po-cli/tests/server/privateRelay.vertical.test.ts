import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

import { AsyncContext, HostCrypto } from '@agimon-ai/po-contract';
import { createNodePlatform, NodePlatformLive, nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import { createBundleSigner } from '@agimon-ai/po-host-node/bundleSigner';
import { createRemoteRuntime, type RemoteRuntime } from '@agimon-ai/po-remote';
import { connectPrivateRelay, type PrivateRelayClient } from '@agimon-ai/po-web-security/browser';
import {
  createClientHandshake,
  verifyDeviceSignature,
  type BundleSigner,
  type SealedChannel,
} from '@agimon-ai/po-web-security/node';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';

import { createPrivateRelayOptions } from '../../src/builders/server/privateRelay';
import { connectPrivateRelayHost, openPrivateRelaySocket } from '../../src/builders/server/privateRelayCarrier';
import { remoteStores } from './remoteStores';

/**
 * The whole path with no listener on the host: a paired phone's client, a broker that only moves bytes,
 * this computer's outbound carrier, and the real remote runtime behind it. The broker here is a loopback
 * facade of the hosted one (same protocol and proof check, no TLS), so what this proves is the host side,
 * the client side and their end-to-end protection, not Cloudflare.
 */
const ORIGIN = 'https://cloud.example.com';
const ORG = 'org-1';
const HOST = 'host-1';
const ROUTE = `/api/private-relay/${ORG}/${HOST}`;
const HOST_TAG = 'po/private-relay-host/v1';
const TRANSCRIPT_MARKER = 'PRIVATE-TRANSCRIPT-MARKER';
const ARTIFACT_MARKER = 'PRIVATE-ARTIFACT-MARKER';
const ARTIFACT_BYTES = 3 * 1024 * 1024;
const ETAG = '"clip-v1"';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

/** Synthetic host data seeded before pairing, never user data. */
function fixtures() {
  const entries = Array.from({ length: 400 }, (_, index) => ({
    id: `entry-${String(index)}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `${TRANSCRIPT_MARKER}-${String(index)} ${'The build finished and the notes were saved. '.repeat(8)}`,
  }));
  const artifact = Buffer.alloc(ARTIFACT_BYTES);
  let state = 0x1234_5678;
  for (let index = 0; index < artifact.length; index += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    artifact[index] = state & 0xff;
  }
  artifact.write(ARTIFACT_MARKER, 0, 'utf8');
  return {
    entries,
    artifact,
    transcript: {
      entries,
      startCursor: 'entry-0',
      endCursor: 'entry-399',
      olderCursor: null,
      newerCursor: null,
      generation: 1,
      revision: 1,
      context: [],
    },
  };
}

function range(request: Request, artifact: Buffer): Response {
  const match = /^bytes=(\d+)-(\d+)$/u.exec(request.headers.get('range') ?? '');
  const ifMatch = request.headers.get('if-match');
  if (ifMatch !== null && ifMatch !== ETAG) return new Response(null, { status: 412 });
  if (!match) return new Response(artifact, { status: 200, headers: { 'content-type': 'video/mp4', etag: ETAG } });
  const start = Number(match[1]);
  const end = Math.min(Number(match[2]), artifact.length - 1);
  return new Response(artifact.subarray(start, end + 1), {
    status: 206,
    headers: {
      'content-type': 'video/mp4',
      'accept-ranges': 'bytes',
      'content-range': `bytes ${String(start)}-${String(end)}/${String(artifact.length)}`,
      etag: ETAG,
    },
  });
}

function frame(id: number, bytes: Buffer): Buffer {
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(id);
  return Buffer.concat([prefix, bytes]);
}

function bufferOf(data: unknown): Buffer {
  return Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
}

/** The hosted broker's behaviour in miniature: it verifies who the host is, matches a capability, and moves bytes. */
async function broker(signerKey: string) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1', maxPayload: 256 * 1024 });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;
  const state = {
    host: undefined as { socket: ServerSocket; capabilityHash: string } | undefined,
    clients: new Map<number, ServerSocket>(),
    nextId: 1,
    seen: [] as Buffer[],
    hostAdmissions: 0,
    refusedHosts: 0,
    refusedClients: 0,
  };
  const quiet = new WeakSet<ServerSocket>();

  server.on('connection', (socket, request) => {
    const url = new URL(request.url ?? '', 'http://broker.invalid');
    const role = url.searchParams.get('role');
    if (url.pathname !== ROUTE) return socket.close(1008);
    if (role === 'host') return admitHost(socket);
    if (role === 'client') return admitClient(socket);
    return socket.close(1008);
  });

  function admitHost(socket: ServerSocket) {
    const nonce = randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + 20_000;
    let proven = false;
    socket.send(JSON.stringify({ type: 'challenge', nonce, expiresAt }));
    socket.on('message', (data, isBinary) => {
      const bytes = bufferOf(data);
      state.seen.push(bytes);
      if (!proven) {
        const message = isBinary ? undefined : (JSON.parse(bytes.toString('utf8')) as Record<string, unknown>);
        const { capabilityHash, signature } = message ?? {};
        if (
          message?.type !== 'hostProof' ||
          typeof capabilityHash !== 'string' ||
          typeof signature !== 'string' ||
          !verifyDeviceSignature(
            signerKey,
            HOST_TAG,
            [ORIGIN, ORG, HOST, nonce, String(expiresAt), capabilityHash],
            signature,
            nodeWebSecurityCrypto,
          )
        ) {
          state.refusedHosts += 1;
          return socket.close(1008);
        }
        proven = true;
        state.host = { socket, capabilityHash };
        state.hostAdmissions += 1;
        return socket.send(JSON.stringify({ type: 'ready' }));
      }
      if (isBinary) return state.clients.get(bytes.readUInt32BE(0))?.send(bytes.subarray(4), { binary: true });
      const message = JSON.parse(bytes.toString('utf8')) as { type?: unknown; id?: unknown };
      const client = typeof message.id === 'number' ? state.clients.get(message.id) : undefined;
      if (message.type === 'close' && client) {
        quiet.add(client);
        state.clients.delete(message.id as number);
        client.close(1000);
      }
    });
    socket.on('close', () => {
      if (state.host?.socket !== socket) return;
      state.host = undefined;
      for (const client of state.clients.values()) client.close(1001);
      state.clients.clear();
    });
  }

  function admitClient(socket: ServerSocket) {
    let id: number | undefined;
    socket.on('message', (data, isBinary) => {
      const bytes = bufferOf(data);
      state.seen.push(bytes);
      if (id === undefined) {
        const message = isBinary ? undefined : (JSON.parse(bytes.toString('utf8')) as Record<string, unknown>);
        const host = state.host;
        if (
          message?.type !== 'join' ||
          !host ||
          typeof message.capability !== 'string' ||
          createHash('sha256').update(message.capability).digest('base64url') !== host.capabilityHash
        ) {
          state.refusedClients += 1;
          return socket.close(1008);
        }
        id = state.nextId++;
        state.clients.set(id, socket);
        host.socket.send(JSON.stringify({ type: 'client', id }));
        return socket.send(JSON.stringify({ type: 'ready' }));
      }
      if (isBinary) state.host?.socket.send(frame(id, bytes), { binary: true });
      else socket.close(1008);
    });
    socket.on('close', () => {
      if (id === undefined || quiet.has(socket)) return;
      state.clients.delete(id);
      state.host?.socket.send(JSON.stringify({ type: 'close', id }));
    });
  }

  return { port, state };
}

/** A client socket that dials the loopback facade while still reporting the wss URL the client expects. */
function clientSocket(address: string): typeof WebSocket {
  const Base = globalThis.WebSocket;
  return class extends Base {
    constructor(url: string | URL) {
      const original = new URL(String(url));
      super(`${address}${original.pathname}${original.search}`);
      Object.defineProperty(this, 'url', { value: original.href });
    }
  } as typeof WebSocket;
}

async function host(options: { signer?: BundleSigner; workerd?: boolean } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-relay-vertical-'));
  cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  const signer = options.signer ?? createBundleSigner(path.join(directory, 'signing'));
  let fixture:
    | {
        origin: string;
        address: string;
        caPem: string;
        enroll(org: string, host: string, key: { publicKey: string; generation: number }): Promise<void>;
        hibernate(org: string, host: string): Promise<void>;
        close(): Promise<void>;
      }
    | undefined;
  if (options.workerd) {
    // The optional workerd test runner belongs to po-cloudflare, not the Po CLI's package or TypeScript build.
    const fixtureFile = new URL('../../../po-cloudflare/tests/privateRelay/fixture.ts', import.meta.url).pathname;
    const fixtureModule = (await import(fixtureFile)) as {
      startPrivateRelayFixture(): Promise<NonNullable<typeof fixture>>;
    };
    fixture = await fixtureModule.startPrivateRelayFixture();
    const roots = tls.getCACertificates('default');
    tls.setDefaultCACertificates([...roots, fixture.caPem]);
    cleanup.push(() => tls.setDefaultCACertificates(roots));
    cleanup.push(() => fixture!.close());
    await fixture.enroll(ORG, HOST, { publicKey: signer.publicKey(), generation: 1 });
  }
  const facade = fixture ? undefined : await broker(signer.publicKey());
  const origin = fixture?.origin ?? ORIGIN;
  const address = fixture?.address ?? `ws://127.0.0.1:${String(facade!.port)}`;
  const data = fixtures();
  const forwarded: Array<{ target: string; locality: string | null; device: string | null }> = [];
  let control: RemoteRuntime | undefined;
  control = createRemoteRuntime({
    path: createNodePlatform().path,
    asyncContext: Effect.runSync(Effect.provide(AsyncContext, NodePlatformLive)),
    hostCrypto: Effect.runSync(Effect.provide(HostCrypto, NodePlatformLive)),
    webSecurityCrypto: nodeWebSecurityCrypto,
    ...(await remoteStores(directory)),
    homeDirectory: directory,
    registrationToken: 'isolated-registration-token',
    bundleTrust: () => ({ publicKey: signer.publicKey(), revision: 1 }),
    attestHost: (fields) => signer.attest('po/host-channel-key/v1', fields),
    onNotice: () => undefined,
    acceptProtocol: (_path, link) => {
      link.onMessage((message) => link.send(message));
      return true;
    },
    forward: async (request) => {
      const url = new URL(request.url);
      forwarded.push({
        target: url.pathname + url.search,
        locality: request.headers.get('x-po-api-caller-locality'),
        device: request.headers.get('x-po-api-caller-device-id'),
      });
      if (url.pathname === '/api/workspaces/w1/sessions/s1/transcript') return Response.json(data.transcript);
      if (url.pathname === '/api/workspaces/w1/sessions/s1/artifacts/content') return range(request, data.artifact);
      if (url.pathname === '/api/workspaces/w1/sessions/s1/attachments' && request.method === 'POST') {
        const bytes = await request.arrayBuffer();
        if (bytes.byteLength > 8 * 1024 * 1024) return new Response(null, { status: 413 });
        return Response.json(
          { digest: createHash('sha256').update(new Uint8Array(bytes)).digest('hex') },
          { status: 201 },
        );
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    },
    privateRelay: createPrivateRelayOptions({
      configuration: { origin, org: ORG, host: HOST, capability: randomBytes(32).toString('base64url') },
      enrolled: async () => ({ networkId: ORG, hostId: HOST }),
      attest: (tag, fields) => signer.attest(tag, fields),
      fetch: (request) => control!.fetchPrivateRelay(request),
      onNotice: () => undefined,
      connect: (ports) =>
        connectPrivateRelayHost({
          ...ports,
          socket: (url) => openPrivateRelaySocket(new URL(`${address}${url.pathname}${url.search}`)),
        }),
    }),
  });
  cleanup.push(() => control!.close());
  const enabled = await control.remote.enable();
  expect(enabled).toEqual({ ok: true });
  return { control, signer, ...facade, data, forwarded, address, fixture, origin };
}

/** What a phone reads out of the QR it scanned. */
function scanned(control: RemoteRuntime) {
  const minted = control.remote.mintPairing()!;
  const url = new URL(minted.pairUrl);
  const fragment = new URLSearchParams(url.hash.slice(1));
  return {
    origin: url.origin,
    code: minted.code,
    route: fragment.get('relay')!,
    capability: fragment.get('cap')!,
    signer: fragment.get('s')!,
  };
}

function json(body: unknown): string {
  return JSON.stringify(body);
}

async function join(
  port: number | string,
  qr: ReturnType<typeof scanned>,
  overrides: { signer?: string; capability?: string } = {},
) {
  const client = await connectPrivateRelay({
    origin: qr.origin,
    route: qr.route,
    capability: overrides.capability ?? qr.capability,
    signer: overrides.signer ?? qr.signer,
    Socket: clientSocket(typeof port === 'string' ? port : `ws://127.0.0.1:${String(port)}`),
  });
  cleanup.push(() => client.close());
  return client;
}

/** The phone's side of pairing and of the sealed gateway, over the relay's request and reply. */
async function pairThrough(client: PrivateRelayClient, control: RemoteRuntime, qr: ReturnType<typeof scanned>) {
  const call = (route: string, init: { method?: string; body?: unknown; cookie?: string } = {}) =>
    client.fetch(route, {
      method: init.method ?? 'GET',
      headers: {
        ...(init.cookie ? { cookie: init.cookie } : {}),
        ...(init.method === 'POST' ? { 'content-type': 'application/json', origin: qr.origin } : {}),
      },
      ...(init.body === undefined ? {} : { body: json(init.body) }),
    });
  const claimed = await call('/api/remote/pair', { method: 'POST', body: { code: qr.code } });
  expect(claimed.status).toBe(202);
  const { requestId } = (await claimed.json()) as { requestId: string };
  expect(control.remote.approve(requestId)).toBe('approved');
  const redeemed = await call(`/api/remote/pair/status?request=${requestId}`);
  const approval = (await redeemed.json()) as { status: string; hostPublicKey: string };
  expect(approval.status).toBe('approved');
  const cookie = redeemed.headers.get('set-cookie')!.split(';')[0]!;
  const handshake = createClientHandshake(nodeWebSecurityCrypto);
  const channel = handshake.accept(approval.hostPublicKey)!;
  const opened = await call('/api/remote/channel', {
    method: 'POST',
    cookie,
    body: { scope: 'http', clientPublicKey: handshake.publicKey },
  });
  expect(opened.status).toBe(200);
  return { cookie, channel, call, hostPublicKey: approval.hostPublicKey };
}

function sealedCaller(
  client: PrivateRelayClient,
  session: { cookie: string; channel: SealedChannel },
  origin = ORIGIN,
) {
  return async (method: string, target: string, headers: [string, string][] = []) => {
    const sealed = session.channel.seal(Buffer.from(json({ v: 1, method, target, headers })));
    if (!sealed.ok) throw new Error('Could not seal the request.');
    const response = await client.fetch('/api/remote/request', {
      method: 'POST',
      headers: { cookie: session.cookie, 'content-type': 'application/json', origin },
      body: json(sealed.envelope),
    });
    expect(response.status).toBe(200);
    const answer = session.channel.open(await response.json());
    if (!answer.ok) throw new Error(`Could not open the response: ${answer.failure}.`);
    const inner = JSON.parse(Buffer.from(answer.plaintext).toString('utf8')) as {
      status: number;
      headers: [string, string][];
      body: string;
    };
    return { status: inner.status, headers: new Headers(inner.headers), bytes: Buffer.from(inner.body, 'base64') };
  };
}

describe('private relay, from phone to host with no listener', () => {
  it('serves saved transcript and artifact ranges through the real workerd relay over verified WSS', async () => {
    const { control, fixture, address, data, forwarded, origin } = await host({ workerd: true });
    expect(control.remote.tunnelPort()).toBeUndefined();
    expect(control.remote.publicOrigin()).toBeUndefined();
    const qr = scanned(control);
    const client = await join(address, qr);
    const unpaired = await client.fetch('/api/remote/request', { method: 'POST', headers: { origin }, body: '{}' });
    expect(unpaired.status).toBe(401);
    await unpaired.body?.cancel();
    const paired = await pairThrough(client, control, qr);
    const call = sealedCaller(client, paired, origin);
    const transcript = await call('GET', '/api/workspaces/w1/sessions/s1/transcript');
    expect(JSON.parse(transcript.bytes.toString('utf8'))).toEqual(data.transcript);
    await fixture!.hibernate(ORG, HOST);
    const target = '/api/workspaces/w1/sessions/s1/artifacts/content?path=clip.mp4';
    const stream = (
      method: string,
      target: string,
      headers: [string, string][] = [],
      body?: Uint8Array<ArrayBuffer>,
    ) => {
      const proof = paired.channel.seal(Buffer.from(json({ v: 1, method, target, headers })));
      if (!proof.ok) throw new Error('Could not seal relay metadata.');
      return client.fetch('/api/remote/request', {
        method: 'POST',
        headers: { origin, cookie: paired.cookie, 'x-po-relay-request': json(proof.envelope) },
        body,
      });
    };
    const artifact = await stream('GET', target, [
      ['range', 'bytes=0-1048575'],
      ['if-match', ETAG],
    ]);
    expect(artifact.status).toBe(206);
    expect(artifact.headers.get('x-po-relay-response')).toBe('1');
    expect(artifact.headers.get('content-range')).toBe(`bytes 0-1048575/${ARTIFACT_BYTES}`);
    expect(
      createHash('sha256')
        .update(new Uint8Array(await artifact.arrayBuffer()))
        .digest('hex'),
    ).toBe(createHash('sha256').update(data.artifact.subarray(0, 1048576)).digest('hex'));
    const upload = new Uint8Array(8 * 1024 * 1024).fill(201);
    const uploaded = await stream('POST', '/api/workspaces/w1/sessions/s1/attachments?name=fixture.bin', [], upload);
    expect(uploaded.status).toBe(201);
    expect(await uploaded.json()).toEqual({ digest: createHash('sha256').update(upload).digest('hex') });
    const oversized = await stream(
      'POST',
      '/api/workspaces/w1/sessions/s1/attachments?name=fixture.bin',
      [],
      new Uint8Array(upload.byteLength + 1),
    );
    expect(oversized.status).toBe(413);
    expect(forwarded.map(({ locality }) => locality)).toEqual(['remote', 'remote', 'remote', 'remote']);

    const hello = createClientHandshake(nodeWebSecurityCrypto);
    const protocol = hello.accept(paired.hostPublicKey)!;
    const bound = await paired.call('/api/remote/channel', {
      method: 'POST',
      cookie: paired.cookie,
      body: { scope: 'protocol', clientPublicKey: hello.publicKey },
    });
    expect(bound.status).toBe(200);
    await bound.arrayBuffer();
    const abort = new AbortController();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const duplex = new ReadableStream<Uint8Array>({
      start(sink) {
        source = sink;
      },
    });
    const live = await client.fetch('/api/remote/protocol', {
      method: 'POST',
      headers: { origin, cookie: paired.cookie, 'x-po-relay-protocol': '/api/ws' },
      body: duplex,
      signal: abort.signal,
    });
    try {
      expect(live.status).toBe(200);
      expect(live.headers.get('x-po-relay-protocol')).toBe('1');
      const marker = json({ fixture: 'live chat' });
      const envelope = protocol.seal(Buffer.from(marker));
      if (!envelope.ok) throw new Error(envelope.failure);
      const bytes = Buffer.from(json(envelope.envelope));
      const prefixed = Buffer.alloc(bytes.byteLength + 4);
      prefixed.writeUInt32BE(bytes.byteLength);
      bytes.copy(prefixed, 4);
      source.enqueue(prefixed);
      const incoming = live.body!.getReader();
      const received = Buffer.from((await incoming.read()).value!);
      expect(received.readUInt32BE()).toBe(received.byteLength - 4);
      const opened = protocol.open(JSON.parse(received.subarray(4).toString()));
      expect(opened.ok && Buffer.from(opened.plaintext).toString()).toBe(marker);
      await incoming.cancel();
    } finally {
      abort.abort();
    }
    await expect(join(address, qr, { capability: randomBytes(32).toString('base64url') })).rejects.toMatchObject({
      code: 'ERR_PO_RELAY_TRUST',
    });
  }, 60_000);
  it('opens an existing chat and downloads full and ranged video bytes through the relay, and the broker sees only ciphertext', async () => {
    const { control, state: facade, data, forwarded, address: port } = await host();
    const state = facade!;
    expect(control.remote.tunnelPort()).toBeUndefined();
    expect(control.remote.publicOrigin()).toBeUndefined();
    // The broker admitted this computer only after it proved the key the phone will pin.
    expect(state.hostAdmissions).toBe(1);
    expect(state.refusedHosts).toBe(0);

    const qr = scanned(control);
    expect(qr.route).toBe(ROUTE);
    const client = await join(port, qr);
    const session = await pairThrough(client, control, qr);
    const sealed = sealedCaller(client, session);

    const transcript = await sealed('GET', '/api/workspaces/w1/sessions/s1/transcript');
    expect(transcript.status).toBe(200);
    expect(JSON.parse(transcript.bytes.toString('utf8'))).toEqual(data.transcript);
    expect(transcript.bytes.byteLength).toBeGreaterThan(128 * 1024);

    // A client reads a video in bounded, version-checked ranges, never the whole file in one reply.
    const probe = await sealed('GET', '/api/workspaces/w1/sessions/s1/artifacts/content?path=clip.mp4', [
      ['range', 'bytes=0-0'],
    ]);
    expect(probe.status).toBe(206);
    expect(probe.headers.get('content-range')).toBe(`bytes 0-0/${String(ARTIFACT_BYTES)}`);
    const chunks: Buffer[] = [];
    for (let start = 0; start < ARTIFACT_BYTES; start += 1024 * 1024) {
      const end = Math.min(start + 1024 * 1024, ARTIFACT_BYTES) - 1;
      const part = await sealed('GET', '/api/workspaces/w1/sessions/s1/artifacts/content?path=clip.mp4', [
        ['range', `bytes=${String(start)}-${String(end)}`],
        ['if-match', ETAG],
      ]);
      expect(part.status).toBe(206);
      chunks.push(part.bytes);
    }
    expect(createHash('sha256').update(Buffer.concat(chunks)).digest('hex')).toBe(
      createHash('sha256').update(data.artifact).digest('hex'),
    );
    // A file that changed under the player is refused rather than mixed.
    expect(
      (
        await sealed('GET', '/api/workspaces/w1/sessions/s1/artifacts/content?path=clip.mp4', [
          ['range', 'bytes=0-9'],
          ['if-match', '"other"'],
        ])
      ).status,
    ).toBe(412);

    // The host saw each call as remote, with a device id it chose, never one the phone wrote.
    expect(forwarded.length).toBeGreaterThanOrEqual(6);
    for (const call of forwarded) {
      expect(call.locality).toBe('remote');
      expect(call.device).toMatch(/\S/u);
    }

    const everything = Buffer.concat(state.seen);
    for (const secret of [
      TRANSCRIPT_MARKER,
      ARTIFACT_MARKER,
      session.cookie.split('=')[1]!,
      'transcript',
      'artifacts/content',
      'video/mp4',
    ])
      expect(everything.includes(Buffer.from(secret)), `the broker saw "${secret}"`).toBe(false);
    expect(everything.byteLength).toBeGreaterThan(ARTIFACT_BYTES);
    // The scan can see what is in the clear: the join capability is the one secret the broker is meant to read.
    expect(everything.includes(Buffer.from(qr.capability))).toBe(true);
  }, 60_000);

  it('keeps the paired phone and its sealed channel across a dropped relay, with no second pairing', async () => {
    const { control, state: facade, data, address: port } = await host();
    const state = facade!;
    const qr = scanned(control);
    const first = await join(port, qr);
    const session = await pairThrough(first, control, qr);
    const firstCall = sealedCaller(first, session);
    expect((await firstCall('GET', '/api/workspaces/w1/sessions/s1/transcript')).status).toBe(200);
    const devices = control.remote.state(undefined, true).devices.length;

    // The broker's link to the host drops. The phone's stream ends and says it may not know a write's outcome.
    state.host!.socket.terminate();
    await expect(firstCall('GET', '/api/workspaces/w1/sessions/s1/transcript')).rejects.toThrow(
      /unavailable|disconnected|failed/u,
    );

    await waitFor(() => state.hostAdmissions === 2 && state.host !== undefined, 8_000);
    const second = await join(port, qr);
    // The same sealed channel carries on, so nothing was replayed and nothing was paired again.
    const resumed = await sealedCaller(second, session)('GET', '/api/workspaces/w1/sessions/s1/transcript');
    expect(resumed.status).toBe(200);
    expect(JSON.parse(resumed.bytes.toString('utf8'))).toEqual(data.transcript);
    expect(control.remote.state(undefined, true).devices).toHaveLength(devices);
  }, 60_000);

  it('gives nothing to someone the broker admitted but the host never paired', async () => {
    const { control, forwarded, address: port } = await host();
    const qr = scanned(control);
    const stranger = await join(port, qr);
    const call = (route: string, init: { method?: string; body?: string; cookie?: string } = {}) =>
      stranger.fetch(route, {
        ...(init.method === undefined ? {} : { method: init.method }),
        ...(init.body === undefined ? {} : { body: init.body }),
        headers: {
          'content-type': 'application/json',
          origin: ORIGIN,
          ...(init.cookie === undefined ? {} : { cookie: init.cookie }),
        },
      });
    expect((await call('/api/remote/request', { method: 'POST', body: '{}' })).status).toBe(401);
    expect(
      (
        await call('/api/remote/request', {
          method: 'POST',
          body: '{}',
          cookie: '__Host-po_device=forged',
        })
      ).status,
    ).toBe(401);
    for (const route of ['/api/workspaces', '/api/remote', '/api/workspaces/w1/sessions/s1/transcript'])
      expect((await call(route)).status, route).toBe(404);
    expect(forwarded).toEqual([]);
  }, 30_000);

  it('refuses a client with the wrong capability, and one pinned to a different host key', async () => {
    const { control, state: facade, address: port } = await host();
    const state = facade!;
    const qr = scanned(control);
    const other = createBundleSigner(fs.mkdtempSync(path.join(os.tmpdir(), 'po-relay-other-')));
    await expect(join(port, qr, { capability: randomBytes(32).toString('base64url') })).rejects.toMatchObject({
      code: 'ERR_PO_RELAY_TRUST',
    });
    expect(state.refusedClients).toBe(1);
    // Cloud would admit this client, but the host cannot prove itself under a key the phone never paired with.
    await expect(join(port, qr, { signer: other.publicKey() })).rejects.toMatchObject({
      code: 'ERR_PO_RELAY_TRUST',
    });
  }, 30_000);

  it('turns relay off with remote access, so the paired phone is out and nothing dials again', async () => {
    const { control, state: facade, address: port } = await host();
    const state = facade!;
    const qr = scanned(control);
    const client = await join(port, qr);
    const session = await pairThrough(client, control, qr);
    await control.remote.disable();
    await expect(sealedCaller(client, session)('GET', '/api/workspaces/w1/sessions/s1/transcript')).rejects.toThrow();
    await waitFor(() => state.host === undefined, 5_000);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(state.hostAdmissions).toBe(1);
    expect(state.host).toBeUndefined();
  }, 30_000);
});

async function waitFor(condition: () => boolean, timeout: number): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the relay.');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
