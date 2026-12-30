import { createHash, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { attestationBytes } from '@agimon-ai/po-web-security/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';

import {
  connectPrivateRelayHost,
  deliverRelayTerminal,
  openPrivateRelaySocket,
  PRIVATE_RELAY_HOST_TAG,
  privateRelayCapabilityHash,
  privateRelayUrl,
  type PrivateRelayCarrier,
  type PrivateRelayCarrierDiagnosticEvent,
  type PrivateRelayClient,
  type PrivateRelayPeer,
  type PrivateRelaySocket,
} from '../../src/builders/server/privateRelayCarrier';
import { createPrivateRelayGrant, type RelayGrantAccess } from '../../src/builders/server/privateRelayGrant';

const ORIGIN = 'https://cloud.example.com';
const { publicKey, privateKey } = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
});
const stop: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of stop.splice(0).reverse()) await close();
});

function text(value: object): string {
  return JSON.stringify(value);
}

function frame(id: number, bytes: number[] | Buffer): Buffer {
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(id);
  return Buffer.concat([prefix, Buffer.from(bytes)]);
}

/** A stand-in broker: real sockets, real framing, no TLS. */
async function broker() {
  const server = new WebSocketServer({
    port: 0,
    host: '127.0.0.1',
    maxPayload: 1024 * 1024,
  });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  stop.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;
  const connections: Array<{
    socket: WebSocket;
    url: string;
    texts: Array<Record<string, unknown>>;
    binaries: Buffer[];
    closed: Promise<number>;
  }> = [];
  server.on('connection', (socket, request) => {
    const entry = {
      socket,
      url: request.url ?? '',
      texts: [] as Array<Record<string, unknown>>,
      binaries: [] as Buffer[],
      closed: new Promise<number>((resolve) => socket.once('close', (code) => resolve(code))),
    };
    socket.on('message', (data, isBinary) => {
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (isBinary) entry.binaries.push(bytes);
      else entry.texts.push(JSON.parse(bytes.toString('utf8')) as Record<string, unknown>);
    });
    connections.push(entry);
  });
  return { port, connections };
}

function carrier(
  port: number,
  overrides: {
    grant?: RelayGrantAccess;
    onNotice?: (message: string) => void;
    onDiagnostic?: (event: PrivateRelayCarrierDiagnosticEvent) => void | Promise<void>;
    build?: string;
    serve?: (client: PrivateRelayClient) => PrivateRelayPeer;
    attest?: (tag: string, fields: readonly string[]) => string | undefined;
  } = {},
): {
  carrier: PrivateRelayCarrier;
  capability: string;
  hostSocket: PrivateRelaySocket;
  peers: Map<number, { received: Buffer[]; disposed: number; client: PrivateRelayClient }>;
} {
  const capability = randomBytes(32).toString('base64url');
  const peers = new Map<number, { received: Buffer[]; disposed: number; client: PrivateRelayClient }>();
  let hostSocket!: PrivateRelaySocket;
  const value = connectPrivateRelayHost({
    ...(overrides.grant && { grant: overrides.grant }),
    ...(overrides.onNotice && { onNotice: overrides.onNotice }),
    ...(overrides.onDiagnostic ? { onDiagnostic: overrides.onDiagnostic } : {}),
    ...(overrides.build ? { build: overrides.build } : {}),
    origin: ORIGIN,
    org: 'org-1',
    host: 'host-1',
    capability,
    attest:
      overrides.attest ??
      ((tag, fields) =>
        sign('sha256', attestationBytes(tag, fields), {
          key: privateKey,
          dsaEncoding: 'ieee-p1363',
        }).toString('base64url')),
    serve:
      overrides.serve ??
      ((client) => {
        const record = { received: [] as Buffer[], disposed: 0, client };
        peers.set(client.id, record);
        return {
          receive: (bytes) => void record.received.push(Buffer.from(bytes)),
          dispose: () => void (record.disposed += 1),
        };
      }),
    socket: (url) => {
      hostSocket = openPrivateRelaySocket(new URL(`ws://127.0.0.1:${String(port)}${url.pathname}${url.search}`));
      return hostSocket;
    },
  });
  stop.push(() => value.close());
  return { carrier: value, capability, peers, hostSocket };
}

async function admitted(
  port: number,
  connections: Awaited<ReturnType<typeof broker>>['connections'],
  options?: Parameters<typeof carrier>[1],
) {
  const made = carrier(port, options);
  await vi.waitFor(() => expect(connections).toHaveLength(1));
  const nonce = randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + 20_000;
  expect(made.carrier.ready()).toBe(false);
  connections[0]!.socket.send(text({ type: 'challenge', nonce, expiresAt }));
  await vi.waitFor(() => expect(connections[0]!.texts).toHaveLength(1));
  connections[0]!.socket.send(
    text({ type: 'ready', ...(options?.grant ? { protocolVersion: 1, enrollmentGeneration: '3' } : {}) }),
  );
  await vi.waitFor(() => expect(made.carrier.ready()).toBe(true));
  return { ...made, nonce, expiresAt, connection: connections[0]! };
}

describe('private relay carrier', () => {
  it('rejects legacy ready on an account link without sending a scope', async () => {
    const { port, connections } = await broker();
    const grant = await createPrivateRelayGrant(
      {},
      () => undefined,
      () => undefined,
    );
    const attach = vi.spyOn(grant, 'attach');
    const onNotice = vi.fn();
    const made = carrier(port, { grant, onNotice });
    await vi.waitFor(() => expect(connections).toHaveLength(1));
    const connection = connections[0]!;
    connection.socket.send(
      text({ type: 'challenge', nonce: randomBytes(32).toString('base64url'), expiresAt: Date.now() + 20000 }),
    );
    await vi.waitFor(() => expect(connection.texts).toHaveLength(1));
    connection.socket.send(text({ type: 'ready' }));
    expect(await connection.closed).toBe(1008);
    expect(made.carrier.ready()).toBe(false);
    expect(attach).not.toHaveBeenCalled();
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('Upgrade'));
  });
  it('pins the generation before advertising only the reviewed count and signals explicit stop', async () => {
    const { port, connections } = await broker();
    const link = 'a'.repeat(64);
    const saveGrant = vi.fn(async (_record: object) => {});
    const grant = await createPrivateRelayGrant(
      { now: () => 1, saveGrant },
      () => link,
      () => ({ origin: ORIGIN, org: 'org-1', host: 'host-1', subject: 'owner' }),
    );
    await grant.confirm(link, '0', {
      view: true,
      start: false,
      send: false,
      reviewApprovals: false,
      workspaces: [{ workspaceId: 'w', sessionIds: ['secret'] }],
    });
    const { connection } = await admitted(port, connections, { grant });
    expect(saveGrant).toHaveBeenLastCalledWith(expect.objectContaining({ enrollmentGeneration: '3' }));
    await grant.stop();
    await vi.waitFor(() =>
      expect(connection.texts.slice(1)).toEqual([
        { type: 'scope', protocolVersion: 1, linkBinding: link, grantEpoch: '1', authorizedCount: 1 },
        {
          type: 'closing',
          reason: 'host_stopped',
          notificationId: expect.any(String),
          enrollmentGeneration: '3',
          linkBinding: link,
          grantEpoch: '1',
        },
      ]),
    );
    const notificationId = connection.texts[2]!.notificationId;
    connection.socket.send(text({ type: 'terminalAck', notificationId }));
    await vi.waitFor(() =>
      expect(saveGrant).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false, pending: [] })),
    );
  });
  it.each([true, false])('proves only the terminal notice and requires matching ack (%s)', async (matching) => {
    const { port, connections } = await broker();
    const notice = {
      origin: ORIGIN,
      org: 'org-1',
      host: 'host-1',
      linkBinding: 'a'.repeat(64),
      enrollmentGeneration: '3',
      grantEpoch: '1',
      notificationId: 'unique',
      reason: 'host_stopped' as const,
    };
    const attest = vi.fn(() => 'signed');
    const result = deliverRelayTerminal(notice, attest, () =>
      openPrivateRelaySocket(new URL('ws://127.0.0.1:' + String(port))),
    );
    await vi.waitFor(() => expect(connections).toHaveLength(1));
    const connection = connections[0]!;
    const nonce = randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + 20000;
    connection.socket.send(text({ type: 'challenge', nonce, expiresAt }));
    await vi.waitFor(() => expect(connection.texts).toHaveLength(1));
    expect(connection.texts[0]).toMatchObject({ type: 'terminalProof', signature: 'signed', notificationId: 'unique' });
    expect(attest).toHaveBeenCalledWith([
      ORIGIN,
      'org-1',
      'host-1',
      nonce,
      String(expiresAt),
      'terminal',
      'unique',
      'host_stopped',
      notice.linkBinding,
      '1',
      '3',
      '',
    ]);
    connection.socket.send(text({ type: 'terminalAck', notificationId: matching ? 'unique' : 'wrong' }));
    expect(await result).toBe(matching);
  });
  it('reports only redacted state changes, never proof material or traffic', async () => {
    const { port, connections } = await broker();
    const events: PrivateRelayCarrierDiagnosticEvent[] = [];
    const made = await admitted(port, connections, {
      build: '1.2.3-alpha.4',
      onDiagnostic: (event) => void events.push(event),
    });
    made.connection.socket.ping('secret-body');
    made.carrier.close('time-limit');
    made.carrier.close('time-limit');
    expect(events.map(({ phase, alive, ready, reason }) => [phase, alive, ready, reason])).toEqual([
      ['connecting', true, false, 'attempt_started'],
      ['admitted', true, true, 'broker_ready'],
      ['closed', false, false, 'time_limit'],
    ]);
    expect(new Set(events.map((event) => event.attemptId)).size).toBe(1);
    expect(events[2]!.elapsedMs).toBeGreaterThanOrEqual(events[1]!.elapsedMs);
    expect(events[0]!.build).toBe('1.2.3-alpha.4');
    for (const secret of [ORIGIN, made.capability, made.nonce, 'secret-body', 'org-1', 'host-1']) {
      expect(JSON.stringify(events)).not.toContain(secret);
    }
  });

  it('continues reconnecting after a throwing or rejecting sink', async () => {
    const { port, connections } = await broker();
    const events: PrivateRelayCarrierDiagnosticEvent[] = [];
    const made = await admitted(port, connections, {
      build: 'https://secret.invalid',
      onDiagnostic(event) {
        events.push(event);
        if (event.ready) throw new Error('secret-header');
        return Promise.reject(new Error('secret-token'));
      },
    });
    made.connection.socket.close();
    await vi.waitFor(() => expect(connections).toHaveLength(2), { timeout: 4000 });
    expect(events.map((event) => event.phase)).toEqual(['connecting', 'admitted', 'disconnected', 'connecting']);
    expect(events[0]!.attemptId).not.toBe(events[3]!.attemptId);
    expect(JSON.stringify(events)).not.toContain('secret');
  });

  it('proves this computer with the signed bytes the broker verifies, and the capability hash only', async () => {
    const { port, connections } = await broker();
    const { capability, nonce, expiresAt, connection } = await admitted(port, connections);
    const proof = connection.texts[0]!;
    const capabilityHash = createHash('sha256').update(capability).digest('base64url');
    expect(connection.url).toBe('/api/private-relay/org-1/host-1?role=host');
    expect(proof).toEqual({
      type: 'hostProof',
      signature: expect.any(String),
      capabilityHash,
    });
    expect(JSON.stringify(proof)).not.toContain(capability);
    expect(
      verify(
        'sha256',
        attestationBytes(PRIVATE_RELAY_HOST_TAG, [ORIGIN, 'org-1', 'host-1', nonce, String(expiresAt), capabilityHash]),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(proof.signature as string, 'base64url'),
      ),
    ).toBe(true);
  });

  it('keeps the broker-assigned source on the stream, and refuses any other value', async () => {
    const { port, connections } = await broker();
    const { peers, connection, carrier: held } = await admitted(port, connections);
    connection.socket.send(text({ type: 'client', id: 1, source: 'cloud' }));
    connection.socket.send(text({ type: 'client', id: 2 }));
    await vi.waitFor(() => expect(peers.size).toBe(2));
    expect(peers.get(1)!.client.source).toBe('cloud');
    expect(peers.get(2)!.client.source).toBeUndefined();
    connection.socket.send(text({ type: 'client', id: 3, source: 'device' }));
    await vi.waitFor(() => expect(held.ready()).toBe(false));
  });

  it('routes each stream by its id, and ends only that stream when asked', async () => {
    const { port, connections } = await broker();
    const { peers, connection } = await admitted(port, connections);
    connection.socket.send(text({ type: 'client', id: 7 }));
    connection.socket.send(text({ type: 'client', id: 0xffff_ffff }));
    await vi.waitFor(() => expect(peers.size).toBe(2));

    connection.socket.send(frame(7, [1, 2, 3]), { binary: true });
    connection.socket.send(frame(0xffff_ffff, [9]), { binary: true });
    await vi.waitFor(() => expect(peers.get(7)!.received).toHaveLength(1));
    await vi.waitFor(() => expect(peers.get(0xffff_ffff)!.received).toHaveLength(1));
    expect([...peers.get(7)!.received[0]!]).toEqual([1, 2, 3]);
    expect([...peers.get(0xffff_ffff)!.received[0]!]).toEqual([9]);

    peers.get(7)!.client.send(Uint8Array.of(4, 5));
    await vi.waitFor(() => expect(connection.binaries).toHaveLength(1));
    expect([...connection.binaries[0]!]).toEqual([0, 0, 0, 7, 4, 5]);

    peers.get(7)!.client.close();
    await vi.waitFor(() => expect(connection.texts).toContainEqual({ type: 'close', id: 7 }));
    expect(peers.get(7)!.disposed).toBe(1);
    expect(() => peers.get(7)!.client.send(Uint8Array.of(1))).toThrow('closed');
    // The other stream is untouched, and a frame for the ended one is dropped, not delivered anywhere else.
    connection.socket.send(frame(7, [8]), { binary: true });
    connection.socket.send(frame(0xffff_ffff, [10]), { binary: true });
    await vi.waitFor(() => expect(peers.get(0xffff_ffff)!.received).toHaveLength(2));
    expect(peers.get(7)!.received).toHaveLength(1);

    connection.socket.send(text({ type: 'close', id: 0xffff_ffff }));
    await vi.waitFor(() => expect(peers.get(0xffff_ffff)!.disposed).toBe(1));
    expect(connection.texts.filter((message) => message.type === 'close')).toHaveLength(1);
  });

  it('refuses a stream whose owner throws, a duplicate id, and streams past the cap', async () => {
    const { port, connections } = await broker();
    const served: number[] = [];
    const onNotice = vi.fn();
    const { carrier: made, peers } = await admitted(port, connections, {
      onNotice,
      serve: (client) => {
        served.push(client.id);
        if (client.id === 1) throw new Error('refused');
        peers.set(client.id, { received: [], disposed: 0, client });
        return { receive: () => undefined, dispose: () => undefined };
      },
    }).then((value) => value);
    const connection = connections[0]!;
    connection.socket.send(text({ type: 'client', id: 1 }));
    await vi.waitFor(() => expect(connection.texts).toContainEqual({ type: 'close', id: 1 }));
    expect(onNotice).toHaveBeenCalledWith('Private relay stream admission failed.');
    expect(made.ready()).toBe(true);

    for (let id = 100; id < 116; id += 1) connection.socket.send(text({ type: 'client', id }));
    await vi.waitFor(() => expect(served.filter((id) => id >= 100)).toHaveLength(16));
    connection.socket.send(text({ type: 'client', id: 200 }));
    await vi.waitFor(() => expect(connection.texts).toContainEqual({ type: 'close', id: 200 }));
    expect(served).not.toContain(200);

    connection.socket.send(text({ type: 'client', id: 100 }));
    expect(await connection.closed).toBe(1008);
  });

  it('bounds what a stream may send', async () => {
    const { port, connections } = await broker();
    const { peers, connection } = await admitted(port, connections);
    connection.socket.send(text({ type: 'client', id: 3 }));
    await vi.waitFor(() => expect(peers.size).toBe(1));
    const { client } = peers.get(3)!;
    expect(() => client.send(new Uint8Array(0))).toThrow('size');
    expect(() => client.send(new Uint8Array(128 * 1024))).toThrow('size');
    client.send(new Uint8Array(128 * 1024 - 4));
    await vi.waitFor(() => expect(connection.binaries).toHaveLength(1));
  });

  it('bounds aggregate framed bytes across stalled streams and resumes after drain', async () => {
    const { port, connections } = await broker();
    const { peers, connection, hostSocket } = await admitted(port, connections);
    for (const id of [1, 2]) connection.socket.send(text({ type: 'client', id }));
    await vi.waitFor(() => expect(peers.size).toBe(2));
    const clients = [...peers.values()].map(({ client }) => client);
    const payload = Buffer.alloc(128 * 1024 - 4);
    const sent: number[] = [];
    let peak = 0;
    connection.socket.pause();
    try {
      for (let index = 0; index < 256; index++) {
        const client = clients[index % 2]!;
        payload.writeUInt32BE(index);
        if (hostSocket.bufferedAmount + payload.length + 4 > 1024 * 1024) {
          expect(() => client.send(payload)).toThrow('backed up');
        } else {
          client.send(payload);
          sent.push(client.id);
        }
        peak = Math.max(peak, hostSocket.bufferedAmount);
      }
    } finally {
      connection.socket.resume();
    }
    expect(sent.length).toBeLessThan(256);
    expect(peak).toBeGreaterThan(896 * 1024);
    expect(peak).toBeLessThanOrEqual(1024 * 1024);
    await vi.waitFor(() => expect(hostSocket.bufferedAmount).toBe(0));
    clients[0]!.send(Buffer.from([42]));
    await vi.waitFor(() => expect(connection.binaries).toHaveLength(sent.length + 1));
    expect(connection.binaries.at(-1)).toEqual(frame(1, [42]));
    expect(connection.binaries.slice(0, -1).map((data) => [data.readUInt32BE(), data.readUInt32BE(4)])).toEqual(
      sent.map((id, index) => [id, index]),
    );
  });

  it.each([
    [
      'a binary frame before the broker admits it',
      (socket: WebSocket) => socket.send(frame(1, [1]), { binary: true }),
      false,
    ],
    [
      'a stream before the broker admits it',
      (socket: WebSocket) => socket.send(text({ type: 'client', id: 1 })),
      false,
    ],
    ['ready before any challenge', (socket: WebSocket) => socket.send(text({ type: 'ready' })), false],
    [
      'a challenge that never expires soon',
      (socket: WebSocket) =>
        socket.send(
          text({
            type: 'challenge',
            nonce: randomBytes(32).toString('base64url'),
            expiresAt: Date.now() + 120_000,
          }),
        ),
      false,
    ],
    [
      'a challenge already expired',
      (socket: WebSocket) =>
        socket.send(
          text({
            type: 'challenge',
            nonce: randomBytes(32).toString('base64url'),
            expiresAt: Date.now() - 1,
          }),
        ),
      false,
    ],
    [
      'a short nonce',
      (socket: WebSocket) =>
        socket.send(
          text({
            type: 'challenge',
            nonce: 'short',
            expiresAt: Date.now() + 10_000,
          }),
        ),
      false,
    ],
    ['text that is not JSON', (socket: WebSocket) => socket.send('not json'), false],
    ['an unknown message type once admitted', (socket: WebSocket) => socket.send(text({ type: 'surprise' })), true],
    ['a second ready', (socket: WebSocket) => socket.send(text({ type: 'ready' })), true],
    [
      'a second challenge',
      (socket: WebSocket) =>
        socket.send(
          text({
            type: 'challenge',
            nonce: randomBytes(32).toString('base64url'),
            expiresAt: Date.now() + 10_000,
          }),
        ),
      true,
    ],
    ['a stream id that is not a uint32', (socket: WebSocket) => socket.send(text({ type: 'client', id: -1 })), true],
    ['a binary frame with no payload', (socket: WebSocket) => socket.send(Buffer.alloc(4), { binary: true }), true],
  ])('ends the connection on %s', async (_name, violate, afterAdmission) => {
    const { port, connections } = await broker();
    const made = carrier(port);
    await vi.waitFor(() => expect(connections).toHaveLength(1));
    const connection = connections[0]!;
    if (afterAdmission) {
      connection.socket.send(
        text({
          type: 'challenge',
          nonce: randomBytes(32).toString('base64url'),
          expiresAt: Date.now() + 10_000,
        }),
      );
      await vi.waitFor(() => expect(connection.texts).toHaveLength(1));
      connection.socket.send(text({ type: 'ready' }));
      await vi.waitFor(() => expect(made.carrier.ready()).toBe(true));
    }
    violate(connection.socket);
    expect(await connection.closed).toBe(1008);
    expect(made.carrier.ready()).toBe(false);
  });

  it('ends the connection when the signer cannot sign yet', async () => {
    const { port, connections } = await broker();
    carrier(port, { attest: () => undefined });
    await vi.waitFor(() => expect(connections).toHaveLength(1));
    connections[0]!.socket.send(
      text({
        type: 'challenge',
        nonce: randomBytes(32).toString('base64url'),
        expiresAt: Date.now() + 10_000,
      }),
    );
    expect(await connections[0]!.closed).toBe(1008);
    expect(connections[0]!.texts).toEqual([]);
  });

  it('ends every stream when the connection drops and starts the next one empty', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const { port, connections } = await broker();
    const { peers, connection } = await admitted(port, connections);
    connection.socket.send(text({ type: 'client', id: 1 }));
    connection.socket.send(text({ type: 'client', id: 2 }));
    await vi.waitFor(() => expect(peers.size).toBe(2));
    const first = [...peers.values()];
    connection.socket.terminate();
    await vi.waitFor(() => expect(first.map((peer) => peer.disposed)).toEqual([1, 1]));
    expect(() => first[0]!.client.send(Uint8Array.of(1))).toThrow('closed');

    // A fresh connection must be admitted again before it carries anything.
    await vi.waitFor(() => expect(connections).toHaveLength(2), {
      timeout: 4_000,
    });
    const next = connections[1]!;
    next.socket.send(frame(1, [1]), { binary: true });
    expect(await next.closed).toBe(1008);
    expect(first.map((peer) => peer.received.length)).toEqual([0, 0]);
    expect(first.map((peer) => peer.disposed)).toEqual([1, 1]);
  });

  it('stops for good and ends streams when closed', async () => {
    const { port, connections } = await broker();
    const { carrier: made, peers, connection } = await admitted(port, connections);
    connection.socket.send(text({ type: 'client', id: 1 }));
    await vi.waitFor(() => expect(peers.size).toBe(1));
    made.close();
    expect(peers.get(1)!.disposed).toBe(1);
    expect(made.alive()).toBe(false);
    await connection.closed;
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(connections).toHaveLength(1);
  });

  it('tells the broker it closed at its time limit before the close frame, and says nothing on a plain close', async () => {
    const { port, connections } = await broker();
    const { carrier: made, connection } = await admitted(port, connections);
    made.close('time-limit');
    await connection.closed;
    expect(connection.texts.at(-1)).toEqual({ type: 'closing', reason: 'time-limit' });

    const next = await broker();
    const plain = await admitted(next.port, next.connections);
    plain.carrier.close();
    await plain.connection.closed;
    expect(plain.connection.texts.some((message) => message.type === 'closing')).toBe(false);
  });

  it('drops a connection that sends more than one message may carry', async () => {
    const { port, connections } = await broker();
    const { peers, connection } = await admitted(port, connections);
    connection.socket.send(text({ type: 'client', id: 1 }));
    await vi.waitFor(() => expect(peers.size).toBe(1));
    connection.socket.send(frame(1, Buffer.alloc(128 * 1024)), {
      binary: true,
    });
    expect(await connection.closed).toBe(1009);
    expect(peers.get(1)!.received).toHaveLength(0);
    expect(peers.get(1)!.disposed).toBe(1);
  });

  it('refuses to follow a redirect, so the proof never reaches another place', async () => {
    const seen: string[] = [];
    const target: Server = createServer((request, response) => {
      seen.push(request.url ?? '');
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    stop.push(() => new Promise<void>((resolve) => target.close(() => resolve())));
    const redirect: Server = createServer((_request, response) => {
      response
        .writeHead(302, {
          location: `http://127.0.0.1:${String((target.address() as AddressInfo).port)}/elsewhere`,
        })
        .end();
    });
    await new Promise<void>((resolve) => redirect.listen(0, '127.0.0.1', resolve));
    stop.push(() => new Promise<void>((resolve) => redirect.close(() => resolve())));
    const socket = openPrivateRelaySocket(
      new URL(`ws://127.0.0.1:${String((redirect.address() as AddressInfo).port)}/x`),
    );
    const outcome = await new Promise<string>((resolve) => {
      socket.on('unexpected-response', () => resolve('unexpected-response'));
      socket.on('error', () => resolve('error'));
    });
    expect(['unexpected-response', 'error']).toContain(outcome);
    socket.terminate();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(seen).toEqual([]);
  });

  it('accepts only a bare https origin and a well formed capability', () => {
    expect(privateRelayUrl(ORIGIN, 'org-1', 'host:1.local').toString()).toBe(
      'wss://cloud.example.com/api/private-relay/org-1/host:1.local?role=host',
    );
    for (const [org, host] of [
      ['org/1', 'h'],
      ['o.g', 'h'],
      ['', 'h'],
      ['o', ''],
      ['o', '.'],
      ['o', '..'],
      ['o', 'a/b'],
      ['o', 'a b'],
      ['o', 'a%2e'],
      ['o', 'a?x'],
      ['o', 'a#x'],
      ['o', 'h'.repeat(129)],
    ] as const)
      expect(() => privateRelayUrl(ORIGIN, org, host), `${org} ${host}`).toThrow();
    for (const origin of [
      'http://cloud.example.com',
      'ws://cloud.example.com',
      'https://user:pass@cloud.example.com',
      'https://cloud.example.com/path',
      'https://cloud.example.com/?x=1',
      'https://cloud.example.com/#x',
    ])
      expect(() => privateRelayUrl(origin, 'org', 'host')).toThrow();
    expect(() => privateRelayCapabilityHash('short')).toThrow();
    expect(() => privateRelayCapabilityHash(`${'a'.repeat(42)}+`)).toThrow();
    expect(privateRelayCapabilityHash('a'.repeat(43))).toBe(
      createHash('sha256').update('a'.repeat(43)).digest('base64url'),
    );
  });
});
