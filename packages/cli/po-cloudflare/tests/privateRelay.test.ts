import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { resolve } from 'node:path';

import { nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import { attestationBytes } from '@agimon-ai/po-web-security';
import { servePrivateRelayPeer } from '@agimon-ai/po-web-security/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, experimental_readRawConfig, type TestHarness } from 'wrangler';

import { VIRTUAL_WORKER_ALIASES } from '../edgeBuild';

// Real workerd and Durable Object hibernation sockets. The relay is exercised through the same broker
// PoNetworkObject delegates to, with the hosted sign-in object replaced by a fixture that holds enrollments.
const ISSUER = 'https://cloud.test';
const TAG = 'po/private-relay-host/v1';
const MAX_FRAME = 128 * 1024;
const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
const token = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
const unique = () => crypto.randomUUID().slice(0, 8);

type Socket = NonNullable<Awaited<ReturnType<TestHarness['fetch']>>['webSocket']>;
let server: TestHarness;

const hostKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const spki = (key: KeyObject) => key.export({ type: 'spki', format: 'der' }).toString('base64url');

/** Frames and the close code of one socket, read in order. */
class Wire {
  readonly #frames: (string | Uint8Array)[] = [];
  readonly #waiters: (() => void)[] = [];
  code: number | undefined;

  constructor(readonly socket: Socket) {
    socket.addEventListener('message', (event) => {
      const data = event.data as string | ArrayBuffer;
      this.#frames.push(typeof data === 'string' ? data : new Uint8Array(data));
      this.#wake();
    });
    socket.addEventListener('close', (event) => {
      this.code = event.code;
      this.#wake();
    });
    socket.accept();
  }

  #wake() {
    for (const waiter of this.#waiters.splice(0)) waiter();
  }

  async #until<T>(ready: () => T | undefined, ms: number): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = ready();
      if (value !== undefined) return value;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('Timed out waiting for the relay.');
      await new Promise<void>((done) => {
        this.#waiters.push(done);
        setTimeout(done, left);
      });
    }
  }

  async text(ms = 5000): Promise<Record<string, unknown>> {
    const frame = await this.#until(() => (typeof this.#frames[0] === 'string' ? this.#frames.shift() : undefined), ms);
    return JSON.parse(frame as string) as Record<string, unknown>;
  }

  async binary(ms = 5000): Promise<Uint8Array> {
    return (await this.#until(
      () => (this.#frames[0] instanceof Uint8Array ? this.#frames.shift() : undefined),
      ms,
    )) as Uint8Array;
  }

  async closed(ms = 8000): Promise<number> {
    return await this.#until(() => this.code, ms);
  }

  send(data: string | Uint8Array<ArrayBuffer>) {
    this.socket.send(data);
  }
}

const url = (org: string, host: string, role: string, extra = '') =>
  `${ISSUER}/api/private-relay/${org}/${host}?role=${role}${extra}`;

async function upgrade(address: string, headers: Record<string, string> = {}) {
  return await server.fetch(address, { headers: { upgrade: 'websocket', ...headers } });
}

async function open(address: string, headers: Record<string, string> = {}): Promise<Wire> {
  const response = await upgrade(address, headers);
  expect(response.status).toBe(101);
  return new Wire(response.webSocket!);
}

async function enroll(
  org: string,
  host: string,
  enrollment: { publicKey: string; generation: number } | null,
  member = false,
) {
  const response = await server.fetch(`${ISSUER}/__enroll`, {
    method: 'POST',
    body: JSON.stringify({ org, host, enrollment, member }),
  });
  expect(response.status).toBe(200);
}

function proof(
  challenge: Record<string, unknown>,
  org: string,
  host: string,
  capability: string,
  key: KeyObject = hostKey.privateKey,
) {
  const capabilityHash = digest(capability);
  const fields = [ISSUER, org, host, String(challenge.nonce), String(challenge.expiresAt), capabilityHash];
  const signature = sign('sha256', attestationBytes(TAG, fields), { key, dsaEncoding: 'ieee-p1363' }).toString(
    'base64url',
  );
  return JSON.stringify({ type: 'hostProof', signature, capabilityHash });
}

/** An enrolled host that has completed the challenge. */
async function admitHost(org: string, host: string, capability = token(), member = false) {
  await enroll(org, host, { publicKey: spki(hostKey.publicKey), generation: 1 }, member);
  const wire = await open(url(org, host, 'host'));
  const challenge = await wire.text();
  expect(challenge).toMatchObject({ type: 'challenge' });
  wire.send(proof(challenge, org, host, capability));
  expect(await wire.text()).toEqual({
    type: 'ready',
    ...(member ? { protocolVersion: 1, enrollmentGeneration: '1' } : {}),
  });
  if (member)
    wire.socket.send(
      JSON.stringify({
        type: 'scope',
        protocolVersion: 1,
        linkBinding: 'binding',
        grantEpoch: '1',
        authorizedCount: 1,
      }),
    );
  return { wire, capability };
}

async function joinClient(org: string, host: string, capability: string) {
  const wire = await open(url(org, host, 'client'));
  wire.send(JSON.stringify({ type: 'join', capability }));
  return wire;
}

const bytes = (...values: number[]) => Uint8Array.from(values);
const same = (actual: Uint8Array, expected: Uint8Array) => expect([...actual]).toEqual([...expected]);

beforeAll(async () => {
  const fixtureRoot = resolve(import.meta.dirname, 'privateRelay');
  const { env: _env, ...rawConfig } = experimental_readRawConfig({
    config: resolve(fixtureRoot, 'wrangler.jsonc'),
  }).rawConfig;
  server = createTestHarness({
    root: fixtureRoot,
    workers: [
      {
        config: {
          ...rawConfig,
          alias: {
            ...rawConfig.alias,
            ...VIRTUAL_WORKER_ALIASES,
          },
        },
      },
    ],
  });
  await server.listen();
});

afterAll(async () => {
  await server?.close();
});

describe('private relay broker', () => {
  it('streams over an internal Cloud admission without a pairing capability', async () => {
    const org = `org-${unique()}`;
    const host = `host-${unique()}`;
    const { wire } = await admitHost(org, host, token(), true);
    const route = `/api/private-relay/${org}/${host}`;
    const request = crypto.randomUUID();
    const probe = `${ISSUER}/__cloud-fetch?${new URLSearchParams({ org, host, request })}`;
    expect((await upgrade(url(org, host, 'cloud'))).status).not.toBe(101);
    expect((await server.fetch(`${probe}&generation=2`)).status).toBe(503);

    let responseBody: ReadableStreamDefaultController<Uint8Array> | undefined;
    let cancelBody: (() => void) | undefined;
    const cancelled = new Promise<void>((resolve) => {
      cancelBody = resolve;
    });
    let peer: ReturnType<typeof servePrivateRelayPeer> | undefined;
    wire.socket.addEventListener('close', () => peer?.dispose(), { once: true });
    wire.socket.addEventListener('message', ({ data }) => {
      if (typeof data !== 'string') {
        peer?.receive(new Uint8Array(data as ArrayBuffer).subarray(4));
        return;
      }
      const message = JSON.parse(data) as { type: string; id: number; source?: string };
      if (message.type === 'close') peer?.dispose();
      if (message.type !== 'client' || message.source !== 'cloud') return;
      peer = servePrivateRelayPeer({
        crypto: nodeWebSecurityCrypto,
        origin: ISSUER,
        route,
        attest: (tag, fields) =>
          sign('sha256', attestationBytes(tag, fields), {
            key: hostKey.privateKey,
            dsaEncoding: 'ieee-p1363',
          }).toString('base64url'),
        send(bytes) {
          const frame = new Uint8Array(4 + bytes.byteLength);
          new DataView(frame.buffer).setUint32(0, message.id);
          frame.set(bytes, 4);
          wire.send(frame);
        },
        close: () => wire.send(JSON.stringify({ type: 'close', id: message.id })),
        async fetch(request) {
          const body = await request.text();
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(body));
                responseBody = controller;
              },
              cancel: () => cancelBody?.(),
            }),
            {
              headers: {
                'content-type': 'application/octet-stream',
                'cache-control': 'no-transform',
                'x-po-relay-protocol': '1',
              },
            },
          );
        },
      });
    });

    try {
      const response = await server.fetch(probe, {
        method: 'POST',
        headers: { 'x-po-relay-protocol': '/api/ws', 'accept-encoding': 'identity' },
        body: 'first',
      });
      expect(response.status, response.ok ? undefined : await response.text()).toBe(200);
      const reader = response.body!.getReader();
      const text = new TextDecoder();
      expect(text.decode((await reader.read()).value)).toBe('first');
      // Exercise a live stream past the production pending-socket deadline.
      const [next] = await Promise.all([
        reader.read(),
        new Promise<void>((done) => setTimeout(done, 15_100)).then(() => {
          responseBody!.enqueue(new TextEncoder().encode('second'));
        }),
      ]);
      expect(text.decode(next.value)).toBe('second');
      expect((await server.fetch(probe, { method: 'DELETE' })).status).toBe(204);
      await cancelled;
      // Explicit broker cancellation can already have errored the HTTP stream.
      // The peer's cancellation above is the assertion; release the local reader.
      reader.releaseLock();
      expect(wire.code).toBeUndefined();
      await enroll(org, host, null, true);
      expect((await server.fetch(probe)).status).toBe(503);
      expect(await wire.closed()).toBe(1008);
    } finally {
      peer?.dispose();
      wire.socket.close(1000);
    }
  }, 25_000);
  it('carries opaque frames between an admitted host and a client that holds its capability', async () => {
    const org = `org-${unique()}`;
    const host = `host-${unique()}`;
    const { wire: hostWire, capability } = await admitHost(org, host);
    const client = await joinClient(org, host, capability);
    expect(await client.text()).toEqual({ type: 'ready' });
    const joined = await hostWire.text();
    expect(joined).toMatchObject({ type: 'client', id: 1 });
    const id = joined.id as number;

    client.send(bytes(1, 2, 3, 250));
    same(await hostWire.binary(), bytes(0, 0, 0, id, 1, 2, 3, 250));
    hostWire.send(bytes(0, 0, 0, id, 9, 8, 7));
    same(await client.binary(), bytes(9, 8, 7));

    // A full frame passes; the broker neither inspects nor reshapes it.
    const large = new Uint8Array(MAX_FRAME).fill(7);
    client.send(large);
    const forwarded = await hostWire.binary();
    expect(forwarded.length).toBe(MAX_FRAME + 4);
    expect(forwarded[4]).toBe(7);

    // The host can end one client; the client sees an ordinary close.
    hostWire.send(JSON.stringify({ type: 'close', id }));
    expect(await client.closed()).toBe(1000);
  });

  it('keeps an admitted client past its pending deadline', async () => {
    const org = `org-${unique()}`;
    const host = `host-${unique()}`;
    const { wire: hostWire, capability } = await admitHost(org, host);
    const client = await joinClient(org, host, capability);
    expect(await client.text()).toEqual({ type: 'ready' });
    const { id } = (await hostWire.text()) as { id: number };

    // Past RELAY_PENDING_MS, with the revalidate alarm having run in between.
    await new Promise((done) => setTimeout(done, 3_000));
    client.send(bytes(4, 5));
    same(await hostWire.binary(), bytes(0, 0, 0, id, 4, 5));
    hostWire.send(bytes(0, 0, 0, id, 6));
    same(await client.binary(), bytes(6));
  });

  it('refuses a bad proof, an unenrolled host, a rotated key, and a replayed challenge', async () => {
    const org = `org-${unique()}`;
    const host = `host-${unique()}`;
    const capability = token();
    const intruder = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

    // The challenge goes to anyone who asks, enrolled or not.
    const unenrolled = await open(url(org, host, 'host'));
    const challenge = await unenrolled.text();
    expect(challenge).toMatchObject({ type: 'challenge' });
    unenrolled.send(proof(challenge, org, host, capability));
    expect(await unenrolled.closed()).toBe(1008);

    await enroll(org, host, { publicKey: spki(hostKey.publicKey), generation: 1 });
    const wrongKey = await open(url(org, host, 'host'));
    wrongKey.send(proof(await wrongKey.text(), org, host, capability, intruder.privateKey));
    expect(await wrongKey.closed()).toBe(1008);

    // The key was rotated after the challenge: the proof is checked against the key enrolled now.
    const rotated = await open(url(org, host, 'host'));
    const pending = await rotated.text();
    await enroll(org, host, { publicKey: spki(intruder.publicKey), generation: 2 });
    rotated.send(proof(pending, org, host, capability));
    expect(await rotated.closed()).toBe(1008);

    // A proof signed for one challenge never admits another connection.
    await enroll(org, host, { publicKey: spki(hostKey.publicKey), generation: 3 });
    const first = await open(url(org, host, 'host'));
    const message = proof(await first.text(), org, host, capability);
    first.send(message);
    expect(await first.text()).toEqual({ type: 'ready' });
    const replay = await open(url(org, host, 'host'));
    await replay.text();
    replay.send(message);
    expect(await replay.closed()).toBe(1008);

    // The nonce is single use on its own connection too.
    const twice = await open(url(org, host, 'host'));
    const again = await twice.text();
    twice.send('{not json');
    expect(await twice.closed()).toBe(1008);
    expect(again).toMatchObject({ type: 'challenge' });
  });

  it('admits a client only to an admitted host with the right capability', async () => {
    const org = `org-${unique()}`;
    const host = `host-${unique()}`;

    const early = await joinClient(org, host, token());
    expect(await early.closed()).toBe(1008);

    const { wire: hostWire, capability } = await admitHost(org, host);
    for (const bad of [token(), 'short', `${capability}x`]) {
      const wrong = await joinClient(org, host, bad);
      expect(await wrong.closed()).toBe(1008);
    }
    // Data before joining, and a second join, are protocol faults.
    const eager = await open(url(org, host, 'client'));
    eager.send(bytes(1));
    expect(await eager.closed()).toBe(1008);
    const doubled = await joinClient(org, host, capability);
    expect(await doubled.text()).toEqual({ type: 'ready' });
    doubled.send(JSON.stringify({ type: 'join', capability }));
    expect(await doubled.closed()).toBe(1008);
    // The failed attempts left the host connected and unaware of them.
    expect(await hostWire.text()).toMatchObject({ type: 'client' });
    expect(await hostWire.text()).toMatchObject({ type: 'close' });
  });

  it('closes a connection that breaks the framing', async () => {
    const org = `org-${unique()}`;
    const host = `host-${unique()}`;
    const { wire: hostWire, capability } = await admitHost(org, host);
    const client = await joinClient(org, host, capability);
    await client.text();
    await hostWire.text();

    client.send(new Uint8Array(MAX_FRAME + 1));
    expect(await client.closed()).toBe(1008);
    expect(await hostWire.text()).toMatchObject({ type: 'close' });

    const second = await joinClient(org, host, capability);
    await second.text();
    await hostWire.text();
    second.send('text after joining');
    expect(await second.closed()).toBe(1008);
    await hostWire.text();

    // Too short to name a client, then too large.
    hostWire.send(bytes(0, 0, 0, 1));
    expect(await hostWire.closed()).toBe(1008);
  });

  it('replaces an old host together with its clients and its capability', async () => {
    const org = `org-${unique()}`;
    const host = `host-${unique()}`;
    const { wire: oldHost, capability: oldCapability } = await admitHost(org, host);
    const oldClient = await joinClient(org, host, oldCapability);
    await oldClient.text();
    await oldHost.text();

    const { wire: newHost, capability } = await admitHost(org, host);
    expect(await oldHost.closed()).toBe(1000);
    expect(await oldClient.closed()).toBe(1001);

    const stale = await joinClient(org, host, oldCapability);
    expect(await stale.closed()).toBe(1008);
    const fresh = await joinClient(org, host, capability);
    expect(await fresh.text()).toEqual({ type: 'ready' });
    expect(await newHost.text()).toMatchObject({ type: 'client' });
  });

  it('tells the host when a client leaves and ends clients when the host leaves', async () => {
    const org = `org-${unique()}`;
    const host = `host-${unique()}`;
    const { wire: hostWire, capability } = await admitHost(org, host);
    const leaving = await joinClient(org, host, capability);
    await leaving.text();
    const { id } = await hostWire.text();
    leaving.socket.close(1000, 'bye');
    expect(await hostWire.text()).toEqual({ type: 'close', id });

    const staying = await joinClient(org, host, capability);
    await staying.text();
    await hostWire.text();
    hostWire.socket.close(1000, 'bye');
    expect(await staying.closed()).toBe(1001);
    const afterwards = await joinClient(org, host, capability);
    expect(await afterwards.closed()).toBe(1008);
  });

  it('follows enrollment: a revoked or re-enrolled host loses its clients and cannot take new ones', async () => {
    const org = `org-${unique()}`;
    const host = `host-${unique()}`;
    const { wire: hostWire, capability } = await admitHost(org, host);
    const client = await joinClient(org, host, capability);
    await client.text();
    await hostWire.text();

    await enroll(org, host, null);
    const late = await joinClient(org, host, capability);
    expect(await late.closed()).toBe(1008);
    expect(await hostWire.closed()).toBe(1008);
    expect(await client.closed()).toBe(1008);

    const other = `host-${unique()}`;
    const { wire: reenrolled, capability: next } = await admitHost(org, other);
    const joined = await joinClient(org, other, next);
    await joined.text();
    await reenrolled.text();
    await enroll(org, other, { publicKey: spki(hostKey.publicKey), generation: 2 });
    const refused = await joinClient(org, other, next);
    expect(await refused.closed()).toBe(1008);
    expect(await reenrolled.closed()).toBe(1008);
  });

  it.each(['revocation', 'legacy replacement'])('closes member-bound sockets on %s', async (outcome) => {
    const org = `org-${unique()}`;
    const publicKey = spki(hostKey.publicKey);
    const host = `relay-${digest(publicKey)}`;
    const enrollment = { publicKey, generation: 1 };
    const capability = token();
    await enroll(org, host, enrollment, true);
    const carrier = await open(url(org, host, 'host'));
    carrier.send(proof(await carrier.text(), org, host, capability));
    expect(await carrier.text()).toEqual({ type: 'ready', protocolVersion: 1, enrollmentGeneration: '1' });
    const client = await joinClient(org, host, capability);
    expect(await client.text()).toEqual({ type: 'ready' });
    expect(await carrier.text()).toMatchObject({ type: 'client' });

    if (outcome === 'revocation') await enroll(org, host, null, true);
    else await enroll(org, host, enrollment);
    expect(await (await joinClient(org, host, capability)).closed()).toBe(1008);
    expect(await carrier.closed()).toBe(1008);
    expect(await client.closed()).toBe(1008);
  });
  it.each(['client', 'host'] as const)('expires a pending %s on its alarm', async (role) => {
    const org = `org-${unique()}`;
    const host = `host-${unique()}`;
    // Each socket has its own deadline. Isolate each role so an earlier alarm cannot sample the other role.
    // A client that never writes cannot observe the close in the local harness, so check broker state.
    const name = encodeURIComponent(`private-relay:${org}:${host}`);
    const alarmOutcome = async () => {
      const deadline = Date.now() + 10_000;
      for (;;) {
        const log = (await (await server.fetch(`${ISSUER}/__alarm?name=${name}`)).json()) as {
          before: number[];
          after: number[];
        } | null;
        if (log) return log;
        if (Date.now() > deadline) throw new Error('The alarm never ran.');
        await new Promise((done) => setTimeout(done, 200));
      }
    };
    const pending = await open(url(org, host, role));
    if (role === 'host') await pending.text();
    const log = await alarmOutcome();
    expect(log.before).toHaveLength(1);
    expect(log.after.every((state) => state >= 2)).toBe(true);
    pending.socket.close(1000);
  });

  it('rechecks an idle host on its alarm without a client joining', async () => {
    const org = `org-${unique()}`;
    const host = `host-${unique()}`;
    // Admission sent one frame, so the local harness can observe this socket close.
    const { wire: hostWire } = await admitHost(org, host);
    await enroll(org, host, null);
    expect(await hostWire.closed(15_000)).toBe(1008);
  });

  it('refuses requests that are not exactly a same-origin relay upgrade', async () => {
    const org = `org-${unique()}`;
    const host = `host-${unique()}`;
    const refused = async (address: string, headers: Record<string, string> = {}, upgraded = true) => {
      const response = await server.fetch(address, {
        headers: upgraded ? { upgrade: 'websocket', ...headers } : headers,
      });
      return response.status;
    };
    expect(await refused(url(org, host, 'host'), { origin: 'https://evil.example' })).toBe(403);
    expect(await refused(url(org, host, 'host'), { origin: 'null' })).toBe(403);
    expect(await refused(url(org, host, 'host'), { authorization: 'Bearer x' })).toBe(403);
    expect(await refused(url(org, host, 'host'), { 'sec-websocket-protocol': 'chat' })).toBe(403);
    expect(await refused(url(org, host, 'host'), {}, false)).toBe(403);
    expect(await refused(url(org, host, 'host', '&token=secret'))).toBe(403);
    expect(await refused(url(org, host, 'admin'))).toBe(403);
    expect(await refused(`${ISSUER}/api/private-relay/${org}/${host}`)).toBe(403);
    expect(await refused(`${ISSUER}/api/private-relay/${org}/bad%20host?role=host`)).toBe(403);
    expect(await refused(`${ISSUER}/api/elsewhere`)).toBe(404);
    // The browser's own origin is the same one the page was served from.
    const allowed = await upgrade(url(org, host, 'host'), { origin: ISSUER });
    expect(allowed.status).toBe(101);
    allowed.webSocket?.accept();
    allowed.webSocket?.close(1000);
  });

  it('never serves the relay through the org-wide object', async () => {
    const org = `org-${unique()}`;
    const host = `host-${unique()}`;
    const viaOrg = await server.fetch(
      `${ISSUER}/__org-object?org=${org}&target=${encodeURIComponent(url(org, host, 'host'))}`,
      { headers: { upgrade: 'websocket' } },
    );
    expect(viaOrg.status).toBe(403);
  });

  it('bounds pending sockets per role', async () => {
    const org = `org-${unique()}`;
    const host = `host-${unique()}`;
    const hosts = [await upgrade(url(org, host, 'host')), await upgrade(url(org, host, 'host'))];
    expect(hosts.map((response) => response.status)).toEqual([101, 101]);
    expect((await upgrade(url(org, host, 'host'))).status).toBe(429);
    const clients = [];
    for (let index = 0; index < 8; index += 1) clients.push(await upgrade(url(org, host, 'client')));
    expect(clients.every((response) => response.status === 101)).toBe(true);
    expect((await upgrade(url(org, host, 'client'))).status).toBe(429);
    for (const response of [...hosts, ...clients]) {
      response.webSocket?.accept();
      response.webSocket?.close(1000);
    }
  });
});
