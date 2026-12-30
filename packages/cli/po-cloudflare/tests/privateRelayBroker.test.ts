import { createHash, generateKeyPairSync, sign } from 'node:crypto';

import { attestationBytes } from '@agimon-ai/po-web-security';
import { afterEach, expect, it, vi } from 'vitest';

import { PrivateRelayBroker, type PrivateRelayEnv } from '../src/composition/privateRelay';

// The broker against sockets that keep reporting OPEN after close(), as a dead edge connection can until its
// transport times out. Real workerd cleans up a local socket at once, so this case needs stand-ins.
const ISSUER = 'https://cloud.test';
const TAG = 'po/private-relay-host/v1';
const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const publicKey = key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
const token = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');

class StuckSocket {
  readonly readyState = 1;
  readonly sent: string[] = [];
  closed: number | undefined;
  #attachment: unknown;
  constructor(
    readonly tags: string[],
    attachment: unknown,
  ) {
    this.#attachment = attachment;
  }
  deserializeAttachment() {
    return structuredClone(this.#attachment);
  }
  serializeAttachment(value: unknown) {
    this.#attachment = structuredClone(value);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code: number) {
    this.closed = code;
  }
}

afterEach(() => {
  vi.useRealTimers();
});

function setup(source: 'legacy' | 'member' = 'legacy', preview?: ConstructorParameters<typeof PrivateRelayBroker>[3]) {
  const sockets: StuckSocket[] = [];
  const stored = new Map<string, unknown>();
  const state: { alarm?: number } = {};
  const ctx = {
    id: 'private-relay:org:host',
    getWebSockets: (tag?: string) => sockets.filter((socket) => tag === undefined || socket.tags.includes(tag)),
    storage: {
      async transaction<T>(run: (tx: unknown) => Promise<T>): Promise<T> {
        return run(this);
      },
      setAlarm: async (at: number) => {
        state.alarm = at;
      },
      deleteAlarm: async () => {
        state.alarm = undefined;
      },
      getAlarm: async () => state.alarm ?? null,
      get: async (name: string) => structuredClone(stored.get(name)),
      put: async (name: string, value: unknown) => void stored.set(name, structuredClone(value)),
      delete: async (name: string) => stored.delete(name),
    },
  };
  const enrollment = { publicKey, generation: 1 };
  const env = {
    PO_IDENTITY_ISSUER: ISSUER,
    PO_AUTH: {
      idFromName: () => 'identity',
      get: () => ({
        calendarHostEnrollment: async () => (source === 'legacy' ? enrollment : undefined),
        privateRelayHostEnrollment: async () => (source === 'member' ? enrollment : undefined),
      }),
    },
    PO_NETWORKS: { idFromName: (name: string) => name },
  } as unknown as PrivateRelayEnv;
  const broker = new PrivateRelayBroker(
    ctx as unknown as ConstructorParameters<typeof PrivateRelayBroker>[0],
    env,
    {},
    preview,
  );
  const connectHost = async (capability: string) => {
    const nonce = token();
    const expiresAt = Date.now() + 15_000;
    const socket = new StuckSocket(['host'], {
      privateRelay: 1,
      role: 'host',
      org: 'org',
      hostId: 'host',
      state: 'challenged',
      nonce,
      expiresAt,
    });
    sockets.push(socket);
    const fields = [ISSUER, 'org', 'host', nonce, String(expiresAt), digest(capability)];
    const signature = sign('sha256', attestationBytes(TAG, fields), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
    await broker.message(
      socket as unknown as WebSocket,
      JSON.stringify({
        type: 'hostProof',
        signature: signature.toString('base64url'),
        capabilityHash: digest(capability),
      }),
    );
    expect(socket.sent).toContain(
      JSON.stringify({
        type: 'ready',
        ...(source === 'member' ? { protocolVersion: 1, enrollmentGeneration: '1' } : {}),
      }),
    );
    if (source === 'member')
      await broker.message(
        socket as unknown as WebSocket,
        JSON.stringify({
          type: 'scope',
          protocolVersion: 1,
          grantEpoch: '1',
          linkBinding: 'binding',
          authorizedCount: 21,
        }),
      );
    return socket;
  };
  return { sockets, state, broker, connectHost };
}

it('stops using a replaced host whose socket still reports open, and keeps its alarm calm', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { sockets, state, broker, connectHost } = setup();

  const replaced = await connectHost(token());
  const capability = token();
  const live = await connectHost(capability);
  expect(replaced.closed).toBe(1000);

  // A client holding the live host's capability reaches the live host, not the replaced one.
  const client = new StuckSocket(['client'], {
    privateRelay: 1,
    role: 'client',
    org: 'org',
    hostId: 'host',
    state: 'pending',
    expiresAt: Date.now() + 15_000,
  });
  sockets.push(client);
  await broker.message(client as unknown as WebSocket, JSON.stringify({ type: 'join', capability }));
  expect(client.closed).toBeUndefined();
  expect(live.sent.some((frame) => frame.includes('"type":"client"'))).toBe(true);
  expect(replaced.sent.some((frame) => frame.includes('"type":"client"'))).toBe(false);

  // A pending client that never joins, and whose transport never finishes closing once refused.
  const stale = new StuckSocket(['client'], {
    privateRelay: 1,
    role: 'client',
    org: 'org',
    hostId: 'host',
    state: 'pending',
    expiresAt: Date.now() + 15_000,
  });
  sockets.push(stale);

  // Past revalidation and the stale deadline: the alarm refuses the stale socket once, rechecks the live host, and
  // next fires a full interval later. A refused socket that still reports open must not pull it back to now.
  vi.setSystemTime(Date.now() + 31_000);
  await broker.alarm();
  expect(stale.closed).toBe(1008);
  expect(state.alarm! - Date.now()).toBeGreaterThanOrEqual(29_000);
});

it("keeps the host's own word that it closed at its time limit, for that link only, until it is back", async () => {
  const { broker, connectHost } = setup('member');
  const host = await connectHost(token());
  // Online: there is nothing to explain.
  expect(await broker.cloudClosedAtLimit('org', 'host', 1)).toBeUndefined();

  await broker.message(host as unknown as WebSocket, JSON.stringify({ type: 'closing', reason: 'time-limit' }));
  expect(host.closed).toBeUndefined();
  await broker.close(host as unknown as WebSocket, 1008);
  expect(broker.cloudOnline('org', 'host', 1)).toBe(false);
  expect(await broker.cloudClosedAtLimit('org', 'host', 1)).toMatch(/^\d{4}-\d\d-\d\dT/u);
  // A relinked computer is a new generation; the old reason does not describe it.
  expect(await broker.cloudClosedAtLimit('org', 'host', 2)).toBeUndefined();

  // Admitted again: the reason goes with the outage it explained.
  const back = await connectHost(token());
  await broker.close(back as unknown as WebSocket, 1006);
  expect(await broker.cloudClosedAtLimit('org', 'host', 1)).toBeUndefined();

  // Any other reason is a protocol fault, and nothing is recorded.
  const other = await connectHost(token());
  await broker.message(other as unknown as WebSocket, JSON.stringify({ type: 'closing', reason: 'crashed' }));
  expect(other.closed).toBe(1008);
  expect(await broker.cloudClosedAtLimit('org', 'host', 1)).toBeUndefined();
});

it('charges multiplexed frames to the host before forwarding and recovers next window', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { sockets, broker, connectHost } = setup();
  const capability = token();
  const host = await connectHost(capability);
  const join = async () => {
    const socket = new StuckSocket(['client'], {
      privateRelay: 1,
      role: 'client',
      org: 'org',
      hostId: 'host',
      state: 'pending',
      expiresAt: Date.now() + 15_000,
    });
    sockets.push(socket);
    await broker.message(socket as unknown as WebSocket, JSON.stringify({ type: 'join', capability }));
    return socket;
  };
  const first = await join();
  const second = await join();
  const frame = new ArrayBuffer(128 * 1024);
  const sent = host.sent.length;
  for (let i = 0; i < 191; i++) await broker.message(first as unknown as WebSocket, frame);
  expect(host.sent.length).toBe(sent + 191);
  // The multiplexing header on each frame puts the next one over 24 MiB.
  await broker.message(second as unknown as WebSocket, frame);
  expect(second.closed).toBe(1008);
  expect(host.sent.filter((item) => typeof item !== 'string')).toHaveLength(191);
  vi.setSystemTime(Date.now() + 1001);
  await broker.message(first as unknown as WebSocket, frame);
  expect(host.sent.filter((item) => typeof item !== 'string')).toHaveLength(192);
});

it('never falls through to the relay on absent, cross-tenant or cancelled preview grants', async () => {
  const request = () =>
    new Request(ISSUER + '/devproxy/app/', {
      headers: {
        'x-po-cloud-caller': JSON.stringify({
          issuer: ISSUER,
          subject: 'user',
          org: 'org',
          hostId: 'host',
          protocolVersion: 1,
          deviceAdmissionId: token(),
          enrollmentGeneration: '1',
          grantEpoch: '1',
          linkBinding: 'binding',
        }),
      },
    });
  const id = crypto.randomUUID();
  const off = setup('member');
  await off.connectHost(token());
  expect((await off.broker.cloudFetch('org', 'host', 1, id, request())).status).toBe(501);
  const scope = {
    authority: ISSUER,
    actor: 'user',
    orgId: 'org',
    workspaceId: 'ws',
    sessionId: 's',
    workspaceRevision: 'r',
    incarnation: 1,
  };
  const transport = vi.fn(async () => new Response('private'));
  const { broker, connectHost } = setup('member', (requestId) =>
    requestId !== id
      ? undefined
      : {
          scope,
          source: { kind: 'relay', orgId: 'org', hostId: 'host', generation: 1 },
          targets: { find: () => ({ name: 'app', port: 5173, createdAt: 1 }) },
          reservedPorts: () => [],
          transport,
          grant: () => ({
            ...scope,
            name: 'app',
            port: 5173,
            path: '/devproxy/app/',
            method: 'GET',
            approvedOperation: 'remote.preview',
            trustClass: 'trusted-session',
            expiresAt: Date.now() + 1000,
          }),
        },
  );
  await connectHost(token());
  expect((await broker.cloudFetch('org', 'host', 1, crypto.randomUUID(), request())).status).toBe(403);
  expect((await broker.cloudFetch('other', 'host', 1, id, request())).status).toBe(403);
  expect(transport).not.toHaveBeenCalled();
  expect(await (await broker.cloudFetch('org', 'host', 1, id, request())).text()).toBe('private');
  transport.mockImplementationOnce(async () => {
    await broker.cancelCloudFetch(id);
    return new Response('private');
  });
  expect((await broker.cloudFetch('org', 'host', 1, id, request())).status).toBe(403);
});

it('revokes one authenticated admission, then stops all Cloud exchanges without closing paired clients', async () => {
  const { broker, sockets, connectHost } = setup('member');
  const host = await connectHost(token());
  const { epoch } = host.deserializeAttachment() as { epoch: string };
  const first = token();
  const clients = [first, token(), undefined].map(
    (deviceAdmissionId, id) =>
      new StuckSocket(['client'], { role: 'client', privateRelay: 1, state: 'admitted', id, epoch, deviceAdmissionId }),
  );
  sockets.push(...clients);
  const status = () => broker.cloudStatus('org', 'host', 1);
  expect(await status()).toMatchObject({ state: 'online', authorizedCount: 21, protocolVersion: 1 });
  const closing = (reason: string) =>
    broker.message(host as unknown as WebSocket, JSON.stringify({ type: 'closing', reason, deviceAdmissionId: first }));
  await closing('device_disconnected');
  expect(clients.map((c) => c.closed)).toEqual([1008, undefined, undefined]);
  await closing('host_stopped');
  expect(clients.map((c) => c.closed)).toEqual([1008, 1008, undefined]);
  expect(await status()).toMatchObject({ state: 'host_stopped', terminal: 'host_stopped' });
  expect(await broker.cloudStatus('org', 'host', 2)).toMatchObject({ state: 'linked_off' });
});

it('rejects a pre-switch admission arriving late but allows fresh verification after switching back', async () => {
  const { broker, connectHost } = setup('member');
  await connectHost(token());
  const deviceAdmissionId = token();
  await broker.invalidateAdmission(1, deviceAdmissionId, 100);
  const read = (at: number) =>
    broker.cloudFetch(
      'org',
      'host',
      1,
      crypto.randomUUID(),
      new Request(ISSUER + '/devproxy/app/', {
        headers: {
          'x-po-relay-admitted-at': String(at),
          'x-po-cloud-caller': JSON.stringify({
            issuer: ISSUER,
            subject: 'user',
            org: 'org',
            hostId: 'host',
            protocolVersion: 1,
            deviceAdmissionId,
            enrollmentGeneration: '1',
            grantEpoch: '1',
            linkBinding: 'binding',
          }),
        },
      }),
    );
  expect((await read(99)).status).toBe(403);
  // The preview route is disabled, but admission now succeeds.
  expect((await read(101)).status).toBe(501);
});

it('acknowledges signed offline stops without admitting a carrier, replacing paired streams or rolling back a fresh review', async () => {
  const { broker, sockets, connectHost } = setup('member');
  const host = await connectHost(token());
  const { epoch } = host.deserializeAttachment() as { epoch: string };
  const paired = new StuckSocket(['client'], { role: 'client', privateRelay: 1, state: 'admitted', id: 1, epoch });
  sockets.push(paired);
  const deliver = async (generation = '1', binding = 'binding', grantEpoch = '1', tamper = false) => {
    const nonce = token();
    const expiresAt = Date.now() + 15000;
    const socket = new StuckSocket(['host'], {
      privateRelay: 1,
      role: 'host',
      org: 'org',
      hostId: 'host',
      state: 'challenged',
      nonce,
      expiresAt,
    });
    sockets.push(socket);
    const fields = [
      ISSUER,
      'org',
      'host',
      nonce,
      String(expiresAt),
      'terminal',
      'notice',
      'host_stopped',
      binding,
      grantEpoch,
      generation,
      '',
    ];
    const signature = sign('sha256', attestationBytes(TAG, fields), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
    await broker.message(
      socket as unknown as WebSocket,
      JSON.stringify({
        type: 'terminalProof',
        notificationId: 'notice',
        reason: tamper ? 'grant_revoked' : 'host_stopped',
        signature: signature.toString('base64url'),
        enrollmentGeneration: generation,
        linkBinding: binding,
        grantEpoch,
      }),
    );
    return socket.sent;
  };
  const ack = [JSON.stringify({ type: 'terminalAck', notificationId: 'notice' })];
  const status = () => broker.cloudStatus('org', 'host', 1);
  expect(await deliver('2')).toEqual([]);
  expect(await deliver('1', 'different')).toEqual([]);
  expect(await deliver('1', 'binding', '1', true)).toEqual([]);
  expect(await status()).toMatchObject({ state: 'online' });
  expect(await deliver()).toEqual(ack);
  expect(await deliver()).toEqual(ack);
  expect(host.closed).toBeUndefined();
  expect(paired.closed).toBeUndefined();
  expect(await status()).toMatchObject({ state: 'host_stopped' });
  await broker.message(
    host as unknown as WebSocket,
    JSON.stringify({ type: 'scope', protocolVersion: 1, linkBinding: 'binding', grantEpoch: '2', authorizedCount: 1 }),
  );
  expect(await deliver()).toEqual(ack);
  expect(await status()).toMatchObject({ state: 'online', grantEpoch: '2' });
  await broker.close(host as unknown as WebSocket, 1000);
  expect(await status()).toMatchObject({ state: 'offline' });
  expect(await deliver('1', 'binding', '2')).toEqual(ack);
  expect(await status()).toMatchObject({ state: 'host_stopped' });
  expect(broker.cloudOnline('org', 'host', 1)).toBe(false);
});

it('refuses a host proof with a non-canonical 43-char base64url capability hash', async () => {
  const { broker, sockets } = setup();
  const nonce = token();
  const expiresAt = Date.now() + 15000;
  const socket = new StuckSocket(['host'], {
    privateRelay: 1,
    role: 'host',
    org: 'org',
    hostId: 'host',
    state: 'challenged',
    nonce,
    expiresAt,
  });
  sockets.push(socket);
  const nonCanonicalHash = 'A'.repeat(42) + 'B';
  const signature = sign(
    'sha256',
    attestationBytes(TAG, [ISSUER, 'org', 'host', nonce, String(expiresAt), nonCanonicalHash]),
    { key: key.privateKey, dsaEncoding: 'ieee-p1363' },
  ).toString('base64url');
  await broker.message(
    socket as unknown as WebSocket,
    JSON.stringify({ type: 'hostProof', capabilityHash: nonCanonicalHash, signature }),
  );
  expect(socket.closed).toBe(1008);
  expect(socket.sent).toEqual([]);
});
