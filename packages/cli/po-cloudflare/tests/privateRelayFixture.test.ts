import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import tls from 'node:tls';

import { attestationBytes } from '@agimon-ai/po-web-security';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { startPrivateRelayFixture, type PrivateRelayFixture } from './privateRelay/fixture';

// The broker as a remote peer sees it: real workerd, a TLS socket, a certificate trusted by name, no test seams
// between the client and the Durable Object. Also the proof that hibernation does not lose admission state.
const TAG = 'po/private-relay-host/v1';
const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
let fixture: PrivateRelayFixture;
let defaultAuthorities: string[];

class Peer {
  readonly #queue: (string | Uint8Array)[] = [];
  readonly #waiters: (() => void)[] = [];
  closeCode: number | undefined;
  readonly socket: WebSocket;

  private constructor(address: string) {
    this.socket = new WebSocket(address);
    this.socket.binaryType = 'arraybuffer';
    this.socket.addEventListener('message', (event) => {
      const data = event.data as string | ArrayBuffer;
      this.#queue.push(typeof data === 'string' ? data : new Uint8Array(data));
      this.#wake();
    });
    this.socket.addEventListener('close', (event) => {
      this.closeCode = event.code;
      this.#wake();
    });
  }

  static async open(address: string): Promise<Peer> {
    const peer = new Peer(address);
    await new Promise<void>((done, fail) => {
      peer.socket.addEventListener('open', () => done(), { once: true });
      peer.socket.addEventListener('error', () => fail(new Error('The relay socket did not open.')), { once: true });
    });
    return peer;
  }

  #wake() {
    for (const waiter of this.#waiters.splice(0)) waiter();
  }

  async #next(accept: (frame: string | Uint8Array) => boolean): Promise<string | Uint8Array> {
    const deadline = Date.now() + 8000;
    for (;;) {
      if (this.#queue.length > 0 && accept(this.#queue[0]!)) return this.#queue.shift()!;
      if (this.closeCode !== undefined) throw new Error(`The relay closed the socket (${String(this.closeCode)}).`);
      if (Date.now() > deadline) throw new Error('Timed out waiting for the relay.');
      await new Promise<void>((done) => {
        this.#waiters.push(done);
        setTimeout(done, 200);
      });
    }
  }

  async json(): Promise<Record<string, unknown>> {
    return JSON.parse((await this.#next((frame) => typeof frame === 'string')) as string) as Record<string, unknown>;
  }

  async bytes(): Promise<number[]> {
    return [...((await this.#next((frame) => typeof frame !== 'string')) as Uint8Array)];
  }

  send(data: string | Uint8Array) {
    this.socket.send(data);
  }
}

async function admit(org: string, hostId: string, capability: string) {
  await fixture.enroll(org, hostId, {
    publicKey: key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    generation: 1,
  });
  const host = await Peer.open(fixture.url(org, hostId, 'host'));
  const challenge = await host.json();
  const capabilityHash = createHash('sha256').update(capability).digest('base64url');
  const signature = sign(
    'sha256',
    attestationBytes(TAG, [
      fixture.origin,
      org,
      hostId,
      String(challenge.nonce),
      String(challenge.expiresAt),
      capabilityHash,
    ]),
    { key: key.privateKey, dsaEncoding: 'ieee-p1363' },
  ).toString('base64url');
  host.send(JSON.stringify({ type: 'hostProof', signature, capabilityHash }));
  expect(await host.json()).toEqual({ type: 'ready' });
  return host;
}

beforeAll(async () => {
  fixture = await startPrivateRelayFixture();
  // Explicit trust for the scratch certificate, added to the system roots. Verification stays on.
  defaultAuthorities = tls.getCACertificates('default');
  tls.setDefaultCACertificates([...defaultAuthorities, fixture.caPem]);
});

afterAll(async () => {
  tls.setDefaultCACertificates(defaultAuthorities);
  await fixture?.close();
});

it('relays a paired exchange over TLS and keeps admission across a Durable Object hibernation', async () => {
  const org = `org-${crypto.randomUUID().slice(0, 8)}`;
  const hostId = `host-${crypto.randomUUID().slice(0, 8)}`;
  const capability = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const host = await admit(org, hostId, capability);
  const client = await Peer.open(fixture.url(org, hostId, 'client'));
  client.send(JSON.stringify({ type: 'join', capability }));
  expect(await client.json()).toEqual({ type: 'ready' });
  const joined = await host.json();
  const id = joined.id as number;
  expect(joined.type).toBe('client');

  client.send(Uint8Array.of(1, 2, 3));
  expect(await host.bytes()).toEqual([0, 0, 0, id, 1, 2, 3]);
  host.send(Uint8Array.of(0, 0, 0, id, 4, 5));
  expect(await client.bytes()).toEqual([4, 5]);

  // Memory is gone and the sockets remain: epoch, client ids and the capability come back from attachments.
  await fixture.hibernate(org, hostId);
  client.send(Uint8Array.of(6));
  expect(await host.bytes()).toEqual([0, 0, 0, id, 6]);
  host.send(Uint8Array.of(0, 0, 0, id, 7));
  expect(await client.bytes()).toEqual([7]);

  const second = await Peer.open(fixture.url(org, hostId, 'client'));
  second.send(JSON.stringify({ type: 'join', capability }));
  expect(await second.json()).toEqual({ type: 'ready' });
  expect(await host.json()).toMatchObject({ type: 'client', id: id + 1 });

  host.socket.close(1000);
  for (const peer of [client, second]) {
    while (peer.closeCode === undefined) await new Promise((done) => setTimeout(done, 50));
    expect(peer.closeCode).toBe(1001);
  }
});

it('is only reachable by a client that trusts the fixture certificate', async () => {
  tls.setDefaultCACertificates(defaultAuthorities);
  try {
    await expect(Peer.open(fixture.url('org-untrusted', 'host-untrusted', 'client'))).rejects.toThrow('did not open');
  } finally {
    tls.setDefaultCACertificates([...defaultAuthorities, fixture.caPem]);
  }
});
