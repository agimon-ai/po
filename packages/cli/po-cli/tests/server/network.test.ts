import { generateKeyPairSync, sign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FederationRoster } from '@agimon-ai/po-core';
import type { HeadlessHubSession } from '@agimon-ai/po-core/headlessHub';
import type { PoApiSocket } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { poProtocol } from '@agimon-ai/po-core/protocolTransport';
import { createNodePlatform, nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import {
  decodeRelayRpc,
  forwardRelayTraffic,
  NETWORK_ELECTION_TIMING,
  voteFields,
  voterChangeFields,
  initialState,
  serializeElectionState,
  type Vote,
  type ChangeCertificate,
} from '@agimon-ai/po-mesh';
import { createRosterPeerLink, type RosterPeerChannel, type RosterPeerLinks } from '@agimon-ai/po-mesh/rosterPeerLink';
import { attestationBytes } from '@agimon-ai/po-web-security';
import { federationDigest, signEnvelope, verifyEnvelope } from '@agimon-ai/po-web-security/deviceProof';
import { createHostHandshake, createClientHandshake } from '@agimon-ai/po-web-security/nodeSealedChannel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';

import { cliFederationPlatform, rosterPollNotice } from '../../src/builders/server/federation';
import { createNodeNetwork, type NodeNetworkPorts } from '../../src/builders/server/network';
import { ownerDirectorySessions } from '../../src/builders/server/networkDirectory';
import { createNetworkGateway } from '../../src/builders/server/networkGateway';

describe('authenticated gateway host requests', () => {
  it('binds exact method, path and body, consumes durable nonces and refuses stale or removed hosts', async () => {
    const f = await fixture(2, true);
    let clock = now;
    const open = () => createNodeNetwork({ ...f.ports(), now: () => clock });
    let service = await open();
    await service.sync();
    const request = (overrides: Record<string, unknown> = {}, body = '{}', path = '/api/plugins/gateway/calls') => {
      const payload = {
        networkId: 'n',
        hostId: 'h2',
        destination: 'h1',
        method: 'POST',
        path,
        bodyHash: federationDigest('{}', nodeWebSecurityCrypto),
        nonce: crypto.randomUUID(),
        issuedAt: now,
        expiresAt: now + 60_000,
        ...overrides,
      };
      return new Request(`https://hub${path}`, {
        method: 'POST',
        body,
        headers: {
          'x-po-host-proof': JSON.stringify(
            signEnvelope(f.hosts[1].privateKey, 'po/host-request/v1', payload, nodeWebSecurityCrypto),
          ),
        },
      });
    };
    const verify = (value: Request) => service.hostRequests.verify(value, '/api/plugins/gateway');
    expect(service.hostRequests.hosts()).toEqual([{ hostId: 'h2', https: true }]);
    for (const overrides of [
      { method: 'GET' },
      { path: '/api/plugins/gateway/catalog' },
      { destination: 'h2' },
      { expiresAt: now + 60_001 },
      { issuedAt: now + 120_000, expiresAt: now + 180_000 },
    ])
      expect(await verify(request(overrides))).toBeUndefined();
    expect(await verify(request({}, 'altered'))).toBeUndefined();
    expect(await verify(request({}, 'x'.repeat(8 * 1024 * 1024 + 1)))).toBeUndefined();
    expect(await service.hostRequests.verify(request(), '/api/plugins')).toBeUndefined();
    // The lender passes its mount with a trailing slash.
    expect(await service.hostRequests.verify(request(), '/api/plugins/gateway/')).toEqual({ hostId: 'h2' });
    const control = '/api/plugins/session-peer/control';
    expect(await verify(request({}, '{}', control))).toBeUndefined();
    expect(await service.hostRequests.verify(request({}, '{}', control), '/api/plugins/session-peer')).toEqual({
      hostId: 'h2',
    });
    const good = request();
    expect(await verify(good.clone())).toEqual({ hostId: 'h2' });
    await service.close();
    service = await open();
    cleanups.push(() => service.close());
    expect(await verify(good)).toBeUndefined();
    clock += 600_000;
    expect(service.hostRequests.hosts()).toEqual([]);
    expect(await verify(request({ issuedAt: clock, expiresAt: clock + 60_000 }))).toBeUndefined();
    clock = now;
    await service.apply(
      signEnvelope(
        f.issuer.privateKey,
        'po/roster/v1',
        {
          ...f.signedRoster.payload,
          epoch: 2,
          members: [],
          hosts: [],
        },
        nodeWebSecurityCrypto,
      ),
    );
    expect(await verify(request())).toBeUndefined();
  });
  it('signs only gateway requests to fresh same-owner HTTPS hosts with manual redirects', async () => {
    const f = await fixture(2, true);
    const fetcher = vi.fn(async () => new Response(null, { status: 307 }));
    const service = await createNodeNetwork({
      ...f.ports(),
      fetch: fetcher,
      signHost: (fields) =>
        sign('sha256', attestationBytes('po/host-request/v1', fields), {
          key: f.hosts[0].privateKey,
          dsaEncoding: 'ieee-p1363',
        }).toString('base64url'),
    });
    cleanups.push(() => service.close());
    await service.sync();
    const call = { method: 'GET', path: '/api/plugins/gateway/catalog' };
    expect((await service.hostRequests.fetch('h2', call))?.status).toBe(307);
    expect(fetcher).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ redirect: 'manual', method: 'GET' }),
    );
    expect(await service.hostRequests.fetch('h2', { ...call, path: '/api/network/roster.read' })).toBeUndefined();
    expect(await service.hostRequests.fetch('h2', { ...call, path: call.path + '?x=1' })).toBeUndefined();
    expect(await service.hostRequests.fetch('h1', call)).toBeUndefined();
    const foreign = await createNodeNetwork({
      ...f.ports(1),
      fetch: fetcher,
      trust: { ...f.ports(1).trust, pinnedDevice: () => f.device.spki },
      fetchRoster: async () =>
        signEnvelope(
          f.issuer.privateKey,
          'po/roster/v1',
          {
            ...f.signedRoster.payload,
            members: [
              ...f.signedRoster.payload.members,
              { principal: { ...f.person, subject: 'other' }, role: 'member' },
            ],
            hosts: f.signedRoster.payload.hosts.map((host, index) =>
              index
                ? signEnvelope(
                    f.device.privateKey,
                    'po/roster/v1',
                    {
                      ...host.payload,
                      owner: { ...f.person, subject: 'other' },
                    },
                    nodeWebSecurityCrypto,
                  )
                : host,
            ),
          },
          nodeWebSecurityCrypto,
        ),
    });
    cleanups.push(() => foreign.close());
    await foreign.sync();
    expect(foreign.hostRequests.hosts()).toEqual([]);
    expect(await foreign.hostRequests.fetch('h1', call)).toBeUndefined();
  });
});

const now = 100_000;
function key() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { ...pair, spki: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') };
}
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function fixture(count = 1, gateway = false, nonVoter = false) {
  const directory = mkdtempSync(join(tmpdir(), 'po-node-network-'));
  cleanups.push(async () => rmSync(directory, { recursive: true, force: true }));
  const issuer = key(),
    device = key(),
    hosts = Array.from({ length: Math.max(2, count) }, key);
  const person = { issuer: 'https://issuer.example', subject: 'owner' };
  const roster: FederationRoster = {
    networkId: 'n',
    epoch: 1,
    issuedAt: now,
    expiresAt: now + 3600_000,
    members: [{ principal: person, role: 'owner' }],
    changes: [],
    hosts: hosts.slice(0, count).map((host, index) =>
      signEnvelope(
        device.privateKey,
        'po/roster/v1',
        {
          hostId: `h${index + 1}`,
          networkId: 'n',
          owner: person,
          publicKey: host.spki,
          endpoints: gateway && index > 0 ? [`https://gateway${index}.example`] : [],
          voter: !(nonVoter && index === 1),
          deviceKeyId: 'device',
          issuedAt: now,
          expiresAt: now + 3600_000,
        },
        nodeWebSecurityCrypto,
      ),
    ),
  };
  const signedRoster = signEnvelope(issuer.privateKey, 'po/roster/v1', roster, nodeWebSecurityCrypto);
  const ports = (index = 0): NodeNetworkPorts => ({
    sqlite: createNodePlatform().sqlite,
    databaseFile: join(directory, `h${index + 1}.sqlite`),
    networkId: 'n',
    hostId: `h${index + 1}`,
    now: () => now,
    trust: {
      issuerPublicKey: issuer.spki,
      pinnedDevice: (_host, owner, id) =>
        owner.issuer === person.issuer && owner.subject === person.subject && id === 'device' ? device.spki : undefined,
    },
    timing: { maxLeaseMs: 60_000, maxClockSkewMs: 1_000 },
    signVote: (fields) =>
      sign('sha256', attestationBytes('po/vote/v1', fields.map(String)), {
        key: hosts[index].privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url'),
    verify: async (request) => {
      const proof = JSON.parse(request.headers.get('x-po-federation-envelope') ?? 'null');
      return (
        proof &&
        proof.payload.destination === `h${index + 1}` &&
        proof.payload.bodyHash === federationDigest(await request.text(), nodeWebSecurityCrypto) &&
        verifyEnvelope(device.spki, 'po/request/v1', proof, now, nodeWebSecurityCrypto)
      );
    },
    peer: {
      sign: (payload) => signEnvelope(hosts[index].privateKey, 'po/host-request/v1', payload, nodeWebSecurityCrypto),
      authorize: async (token, hostId, networkId) => {
        const proof = JSON.parse(token);
        const caller = hostId === 'h1' ? hosts[0] : hosts[1];
        return (
          networkId === 'n' &&
          proof.payload.destination === `h${index + 1}` &&
          proof.payload.hostId === hostId &&
          verifyEnvelope(caller.spki, 'po/host-request/v1', proof, now, nodeWebSecurityCrypto)
        );
      },
      verifyRequest: async (plaintext) => {
        try {
          return verifyEnvelope(
            device.spki,
            'po/request/v1',
            JSON.parse(new TextDecoder().decode(plaintext)),
            now,
            nodeWebSecurityCrypto,
          );
        } catch {
          return false;
        }
      },
    },
    fetchRoster: async () => signedRoster,
    mutations: new Map([
      [
        'directory.put',
        {
          validate: (value) => typeof value === 'string',
          apply: async (transaction, value) => {
            await transaction.exec('CREATE TABLE IF NOT EXISTS directory (value TEXT)');
            await transaction.run('INSERT INTO directory VALUES (?)', value as string);
          },
        },
      ],
    ]),
  });
  const open = async (index = 0) => {
    const service = await createNodeNetwork(ports(index));
    cleanups.push(() => service.close());
    return service;
  };
  function request(operation: string, input: unknown) {
    const body = JSON.stringify(input);
    const proof = signEnvelope(
      device.privateKey,
      'po/request/v1',
      {
        destination: 'h1',
        bodyHash: federationDigest(body, nodeWebSecurityCrypto),
        issuedAt: now,
        expiresAt: now + 60_000,
      },
      nodeWebSecurityCrypto,
    );
    return new Request(`https://hub/api/network/${operation}`, {
      method: 'POST',
      body,
      headers: { 'x-po-federation-envelope': JSON.stringify(proof) },
    });
  }
  return { open, ports, request, hosts, device, signedRoster, issuer, person };
}

class RelaySocket implements PoApiSocket {
  isOpen = true;
  sent: unknown[] = [];
  message?: (bytes: string | Uint8Array) => void;
  ended?: (code: number, reason: string) => void;
  send(bytes: string | Uint8Array) {
    this.sent.push(JSON.parse(typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes)));
  }
  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.ended?.(1000, 'closed');
  }
  onMessage(listener: (data: string | Uint8Array) => void) {
    this.message = listener;
  }
  onClose(listener: (code: number, reason: string) => void) {
    this.ended = listener;
  }
  receive(value: unknown) {
    this.message?.(JSON.stringify(value));
  }
}

describe('Node network composition', () => {
  it('dials public roster proofs over outbound sockets on simultaneous calls and never leaks application data', async () => {
    const f = await fixture(3, true);
    const wire: string[] = [];
    const committed: string[] = [];
    let loseReply = false;
    const sockets = new Map<string, Socket>();
    class Socket extends EventEmitter {
      readyState = 1;
      constructor(readonly hostId: string) {
        super();
        sockets.set(hostId, this);
      }
      receive(value: unknown) {
        this.emit('message', Buffer.from(JSON.stringify(value)));
      }
      send(json: string) {
        wire.push(json);
        const value = JSON.parse(json);
        if (value.payload?.method === 'RELAY') return this.receive({ admitted: true, hostId: this.hostId });
        expect(
          forwardRelayTraffic(value, 'n', this.hostId, (target, frame) => {
            if (loseReply && target === 'h1' && 'sealed' in frame) sockets.get(target)!.close();
            else sockets.get(target)!.receive(frame);
            return true;
          }),
        ).toBe(true);
      }
      close() {
        this.readyState = 3;
        this.emit('close');
      }
    }
    async function open(index: number) {
      const ports = f.ports(index);
      const socket = new Socket(ports.hostId);
      const node = await createNodeNetwork({
        ...ports,
        peer: {
          ...ports.peer,
          verifyRequest: async (bytes, hostId) => {
            const message = decodeRelayRpc(bytes);
            if (message?.kind === 'response')
              return verifyEnvelope(
                f.hosts[hostId === 'h1' ? 0 : 1].spki,
                'po/host-request/v1',
                message.response,
                now,
                nodeWebSecurityCrypto,
              );
            return (
              message?.kind === 'request' && !!(await ports.verify(new Request(message.request.url, message.request)))
            );
          },
        },
        relay: {
          publicOrigin: () => undefined,
          socket: () => socket as unknown as WebSocket,
          sign: (payload) =>
            signEnvelope(f.hosts[index].privateKey, 'po/host-request/v1', payload, nodeWebSecurityCrypto),
          signReply: (payload) =>
            signEnvelope(f.hosts[index].privateKey, 'po/host-request/v1', payload, nodeWebSecurityCrypto),
          deliver: async (bytes) => {
            const message = decodeRelayRpc(bytes);
            if (message?.kind !== 'request') throw new Error('Bad request');
            committed.push(message.request.body!);
            return new Response(ports.hostId + message.request.body);
          },
        },
      });
      cleanups.push(() => node.close());
      await node.sync();
      socket.receive({ challenge: 'a'.repeat(64), expiresAt: now + 30_000 });
      await vi.waitFor(() => expect(node.relayRetryState().admitted).toBe(true));
      return node;
    }
    const [a, b] = await Promise.all([open(0), open(1)]);
    async function call(source: typeof a, destination: string, body: string) {
      const proof = signEnvelope(
        f.device.privateKey,
        'po/request/v1',
        {
          destination,
          bodyHash: federationDigest(body, nodeWebSecurityCrypto),
          issuedAt: now,
          expiresAt: now + 60_000,
        },
        nodeWebSecurityCrypto,
      );
      const response = await source.requestRelay(
        destination,
        {
          url: 'https://hub/test',
          method: 'POST',
          body,
          headers: [['x-po-federation-envelope', JSON.stringify(proof)]],
        },
        AbortSignal.timeout(2000),
      );
      return response.text();
    }
    expect(
      await Promise.all([call(a, 'h2', 'secret-one'), call(b, 'h1', 'secret-two'), call(a, 'h2', 'secret-three')]),
    ).toEqual(['h2secret-one', 'h1secret-two', 'h2secret-three']);
    loseReply = true;
    await expect(call(a, 'h2', 'secret-lost')).rejects.toThrow('uncertain');
    expect(committed.filter((body) => body === 'secret-lost')).toHaveLength(1);
    await expect(call(a, 'h2', 'secret-never-sent')).rejects.toThrow('Relay unavailable');
    expect(committed).not.toContain('secret-never-sent');
    expect(wire.filter((json) => JSON.parse(json).kind === 'link')).toHaveLength(4);
    expect(wire.join('')).not.toMatch(/secret-|x-po-federation-envelope/);
  });
  it('a Node gateway requires its durable lease, challenges every socket and forwards sealed frames only to their named host', async () => {
    const f = await fixture(2);
    const node = await f.open();
    await node.sync();
    const path = '/api/networks/n/relay';
    const url = new URL(`https://hub${path}`);
    const refused = new RelaySocket();
    await node.acceptRelay(refused, url);
    expect(refused.isOpen).toBe(false);
    const proposal = {
      network: 'n',
      epoch: 1,
      term: 1,
      candidate: 'h1',
      priority: 0,
      issuedAt: now,
      expiresAt: now + 60_000,
    };
    const lease = {
      ...proposal,
      votes: f.hosts.map((host, index) => {
        const vote = { ...proposal, voter: `h${index + 1}` };
        return {
          ...vote,
          signature: sign('sha256', attestationBytes('po/vote/v1', voteFields(vote).map(String)), {
            key: host.privateKey,
            dsaEncoding: 'ieee-p1363',
          }).toString('base64url'),
        };
      }),
    };
    expect(await (await node.request(f.request('coordinator.lease', lease)))!.json()).toBe(true);
    const unauthenticated = new RelaySocket();
    await node.acceptRelay(unauthenticated, url);
    unauthenticated.receive({ destinationHostId: 'h2' });
    await vi.waitFor(() => expect(unauthenticated.isOpen).toBe(false));
    async function admit(index: number) {
      const socket = new RelaySocket();
      await node.acceptRelay(socket, url);
      const challenge = socket.sent[0] as { challenge: string };
      socket.receive(
        signEnvelope(
          f.hosts[index].privateKey,
          'po/host-request/v1',
          {
            networkId: 'n',
            hostId: `h${index + 1}`,
            destination: 'h1',
            method: 'RELAY',
            path,
            nonce: challenge.challenge,
            issuedAt: now,
            expiresAt: now + 60_000,
          },
          nodeWebSecurityCrypto,
        ),
      );
      await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
      return socket;
    }
    const sender = await admit(0),
      replaced = await admit(1),
      target = await admit(1);
    expect(replaced.isOpen).toBe(false);
    const host = createHostHandshake(nodeWebSecurityCrypto),
      client = createClientHandshake(nodeWebSecurityCrypto);
    const channel = client.accept(host.publicKey);
    if (!channel) throw new Error('Handshake refused');
    const sealed = channel.seal(new TextEncoder().encode('ciphertext only'));
    if (!sealed.ok) throw new Error('Seal failed');
    const frame = { destinationHostId: 'h2', sealed: sealed.envelope };
    sender.receive(frame);
    await vi.waitFor(() => expect(target.sent).toHaveLength(3));
    expect(target.sent[2]).toEqual(frame);
    expect(sender.sent).toHaveLength(2);
    let clock = now;
    const delayed = createNetworkGateway({
      networkId: 'n',
      hostId: 'h1',
      roster: node.snapshot,
      coordinator: () => node.coordinator(),
      now: () => clock,
    });
    const late = new RelaySocket();
    await delayed.accept(late, url);
    clock += 31_000;
    late.receive(
      signEnvelope(
        f.hosts[1].privateKey,
        'po/host-request/v1',
        {
          networkId: 'n',
          hostId: 'h2',
          destination: 'h1',
          method: 'RELAY',
          path,
          nonce: (late.sent[0] as { challenge: string }).challenge,
          issuedAt: clock,
          expiresAt: clock + 60_000,
        },
        nodeWebSecurityCrypto,
      ),
    );
    await vi.waitFor(() => expect(late.isOpen).toBe(false));
    clock = lease.expiresAt;
    const expired = new RelaySocket();
    await delayed.accept(expired, url);
    expect(expired.isOpen).toBe(false);
    delayed.close();
    await node.apply(
      signEnvelope(
        f.issuer.privateKey,
        'po/roster/v1',
        {
          ...f.signedRoster.payload,
          epoch: 2,
          members: [],
          hosts: [],
        },
        nodeWebSecurityCrypto,
      ),
    );
    expect(sender.isOpen).toBe(false);
    expect(target.isOpen).toBe(false);
  });
  it('the CLI runtime composition opens a relay without public origin and answers its challenge with real host crypto', async () => {
    const f = await fixture(2, true);
    class Gateway extends EventEmitter {
      readyState = 1;
      sent: unknown[] = [];
      send(value: string) {
        this.sent.push(JSON.parse(value));
      }
      close() {
        this.readyState = 3;
        this.emit('close');
      }
    }
    const socket = new Gateway();
    const opened = vi.fn(() => socket as unknown as WebSocket);
    const now = Date.now();
    // Give the issuer snapshot current wall-clock validity, as the actual CLI does.
    const roster = {
      ...f.signedRoster.payload,
      issuedAt: now,
      expiresAt: now + 3600_000,
      hosts: f.signedRoster.payload.hosts.map((entry) =>
        signEnvelope(
          f.device.privateKey,
          'po/roster/v1',
          {
            ...entry.payload,
            issuedAt: now,
            expiresAt: now + 3600_000,
          },
          nodeWebSecurityCrypto,
        ),
      ),
    };
    const signed = signEnvelope(f.issuer.privateKey, 'po/roster/v1', roster, nodeWebSecurityCrypto);
    const forwarded = vi.fn<(request: Request) => Promise<Response>>(
      async () => new Response('reply-canary', { status: 201 }),
    );
    const platform = cliFederationPlatform({
      forwardNetwork: forwarded,
      sqlite: f.ports().sqlite,
      fetch: vi.fn(async () => Response.json(signed)),
      hub: { workspaces: () => [], session: () => undefined },
      publicKey: () => f.hosts[0].spki,
      attest: (tag, fields) =>
        sign('sha256', attestationBytes(tag, fields), {
          key: f.hosts[0].privateKey,
          dsaEncoding: 'ieee-p1363',
        }).toString('base64url'),
      sealedRelayRpc: true,
      relaySocket: opened,
    });
    const service = await platform.network!({
      unlink: async () => undefined,
      hostId: 'h1',
      databaseFile: f.ports().databaseFile,
      state: () => ({
        hostId: 'h1',
        publicKey: f.hosts[0].spki,
        owner: f.person,
        ownerNetworkId: 'n',
        issuers: [{ issuer: f.person.issuer, jwks: { keys: [] }, rosterPublicKey: f.issuer.spki }],
        pins: [{ person: f.person, deviceKeyId: 'device', publicKey: f.device.spki, revocationEpoch: 0, source: 'qr' }],
        usedProofs: [],
      }),
      verify: async (request) => {
        const envelope = JSON.parse(request.headers.get('x-po-federation-envelope') ?? 'null');
        return envelope?.payload?.destination === 'h1' &&
          envelope.payload.bodyHash === federationDigest(await request.text(), nodeWebSecurityCrypto) &&
          verifyEnvelope(f.device.spki, 'po/request/v1', envelope, Date.now(), nodeWebSecurityCrypto)
          ? { principal: f.person, org: 'n', device: { keyId: 'device' } }
          : undefined;
      },
    });
    cleanups.push(() => service.close());
    await vi.waitFor(() => expect(service.hostKey('h2')).toBe(f.hosts[1].spki));
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    const proposal = {
      network: 'n',
      epoch: 1,
      term: 1,
      candidate: 'h2',
      priority: 0,
      issuedAt: now,
      expiresAt: now + NETWORK_ELECTION_TIMING.maxLeaseMs,
    };
    const lease = {
      ...proposal,
      votes: f.hosts.map((host, index) => {
        const vote = { ...proposal, voter: `h${index + 1}` };
        return {
          ...vote,
          signature: sign('sha256', attestationBytes('po/vote/v1', voteFields(vote).map(String)), {
            key: host.privateKey,
            dsaEncoding: 'ieee-p1363',
          }).toString('base64url'),
        };
      }),
    };
    const body = JSON.stringify(lease);
    const proofOfLease = signEnvelope(
      f.hosts[1].privateKey,
      'po/host-request/v1',
      {
        networkId: 'n',
        hostId: 'h2',
        destination: 'h1',
        method: 'POST',
        path: '/api/network/coordinator.lease',
        bodyHash: federationDigest(body, nodeWebSecurityCrypto),
        nonce: crypto.randomUUID(),
        issuedAt: now,
        expiresAt: now + 60_000,
      },
      nodeWebSecurityCrypto,
    );
    const accepted = await service.request(
      new Request('https://hub/api/network/coordinator.lease', {
        method: 'POST',
        body,
        headers: { 'x-po-host-proof': JSON.stringify(proofOfLease) },
      }),
    );
    expect(await accepted!.json()).toBe(true);
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    socket.emit('message', Buffer.from(JSON.stringify({ challenge: 'a'.repeat(64), expiresAt: Date.now() + 30_000 })));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    const proof = socket.sent[0] as ReturnType<typeof signEnvelope>;
    expect(verifyEnvelope(f.hosts[0].spki, 'po/host-request/v1', proof, Date.now(), nodeWebSecurityCrypto)).toBe(true);
    expect(proof.payload).toMatchObject({
      hostId: 'h1',
      destination: 'h2',
      method: 'RELAY',
      path: '/api/networks/n/relay',
      nonce: 'a'.repeat(64),
    });
    socket.emit('message', Buffer.from(JSON.stringify({ admitted: true, hostId: 'h1', lease })));
    await vi.waitFor(() =>
      expect((service as Awaited<ReturnType<typeof createNodeNetwork>>).relayRetryState().admitted).toBe(true),
    );
    const remote = createRosterPeerLink({
      crypto: nodeWebSecurityCrypto,
      hostId: 'h2',
      now: Date.now,
      roster: () => ({ networkId: 'n', epoch: 1, hosts: roster.hosts.map((entry) => entry.payload) }),
      sign: (payload) => signEnvelope(f.hosts[1].privateKey, 'po/host-request/v1', payload, nodeWebSecurityCrypto),
      authorize: async (token) =>
        verifyEnvelope(f.hosts[0].spki, 'po/host-request/v1', JSON.parse(token), Date.now(), nodeWebSecurityCrypto),
      verifyRequest: async (bytes) => {
        const message = decodeRelayRpc(bytes);
        if (message?.kind === 'response')
          return verifyEnvelope(
            f.hosts[0].spki,
            'po/host-request/v1',
            message.response,
            Date.now(),
            nodeWebSecurityCrypto,
          );
        return verifyEnvelope(
          f.device.spki,
          'po/request/v1',
          JSON.parse(new TextDecoder().decode(bytes)),
          Date.now(),
          nodeWebSecurityCrypto,
        );
      },
    });
    const token = JSON.stringify(
      signEnvelope(
        f.hosts[1].privateKey,
        'po/host-request/v1',
        {
          networkId: 'n',
          hostId: 'h2',
          destination: 'h1',
          method: 'LINK',
          path: '/api/network-link',
          nonce: crypto.randomUUID(),
          issuedAt: now,
          expiresAt: now + 60_000,
        },
        nodeWebSecurityCrypto,
      ),
    );
    let destination!: RosterPeerChannel;
    const sender = await remote.connect('h1', token, async (proof, token) => {
      const accepted = await (service.peer as RosterPeerLinks).accept(proof, token);
      destination = accepted.channel;
      return accepted.proof;
    });
    for (const value of [
      null,
      {},
      { url: 'https://hub' },
      { url: 'https://hub', method: 'POST' },
      { url: 'https://hub', method: 'POST', headers: [] },
    ]) {
      const sealed = await sender.seal(new TextEncoder().encode(JSON.stringify(value)));
      if (!sealed.ok) throw new Error('Seal refused');
      expect(await destination.open(sealed.envelope)).toBeUndefined();
    }
    const requestBody = 'verified payload';
    const requestProof = signEnvelope(
      f.device.privateKey,
      'po/request/v1',
      {
        destination: 'h1',
        bodyHash: federationDigest(requestBody, nodeWebSecurityCrypto),
        issuedAt: now,
        expiresAt: now + 60_000,
      },
      nodeWebSecurityCrypto,
    );
    const inner = {
      url: 'https://hub/api/workspaces/w/plugins/work',
      method: 'POST',
      body: requestBody,
      headers: [
        ['x-po-federation-envelope', JSON.stringify(requestProof)],
        ['x-po-api-caller-federation', 'forged'],
        ['x-po-token', 'forged'],
      ],
    };
    const requestId = crypto.randomUUID();
    const future = await sender.seal(
      new TextEncoder().encode(JSON.stringify({ ...inner, v: 2, kind: 'request', requestId, request: inner })),
    );
    if (!future.ok) throw new Error('Seal refused');
    expect(await destination.open(future.envelope)).toBeUndefined();
    const sealed = await sender.seal(
      new TextEncoder().encode(JSON.stringify({ v: 1, kind: 'request', requestId, request: inner })),
    );
    if (!sealed.ok) throw new Error('Seal refused');
    socket.emit('message', Buffer.from(JSON.stringify({ destinationHostId: 'h1', sealed: sealed.envelope })));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
    expect(JSON.stringify(socket.sent)).not.toContain('reply-canary');
    const frame = socket.sent[1] as { destinationHostId: string; sealed: unknown };
    expect(frame.destinationHostId).toBe('h2');
    const reply = decodeRelayRpc((await sender.open(frame.sealed))!);
    expect(reply).toMatchObject({
      v: 1,
      kind: 'response',
      requestId,
      response: {
        payload: {
          networkId: 'n',
          hostId: 'h1',
          generation: sender.generation,
          requestId,
          requestDigest: federationDigest(
            JSON.stringify({ v: 1, kind: 'request', requestId, request: inner }),
            nodeWebSecurityCrypto,
          ),
          status: 201,
          body: 'reply-canary',
        },
      },
    });
    expect(forwarded).toHaveBeenCalledOnce();
    const forwardedRequest = forwarded.mock.calls[0][0];
    expect(forwardedRequest.headers.get('x-po-token')).toBeNull();
    expect(forwardedRequest.headers.get('x-po-federation-envelope')).toBeNull();
    expect(JSON.parse(forwardedRequest.headers.get('x-po-api-caller-federation')!)).toMatchObject({
      principal: f.person,
    });
    expect(await forwardedRequest.text()).toBe(requestBody);
    // A replayed challenge is not an application frame and closes the socket.
    socket.emit('message', Buffer.from(JSON.stringify({ challenge: 'a'.repeat(64), expiresAt: Date.now() + 30_000 })));
    await vi.waitFor(() => expect(socket.readyState).toBe(3));
  });
  it('one voter self elects and fenced coordinator SQL mutations survive restart', async () => {
    const f = await fixture();
    const node = await f.open();
    await node.sync();
    const lease = await node.coordinator();
    expect(lease?.candidate).toBe('h1');
    const mutation = { lease, operation: 'directory.put', input: 'persisted' };
    expect(await (await node.request(f.request('coordinator.mutate', mutation)))!.json()).toBe(true);
    await cleanups.pop()!();
    const restarted = await f.open();
    expect(await restarted.coordinator()).toEqual(lease);
    const database = await f.ports().sqlite.open(f.ports().databaseFile, BACKGROUND_CONTEXT);
    expect(await database.get('SELECT value FROM directory')).toEqual({ value: 'persisted' });
    await database.close();
    expect(
      (await restarted.request(
        new Request('https://hub/api/network/roster.read', { method: 'POST', body: '{"networkId":"n"}' }),
      ))!.status,
    ).toBe(401);
    expect((await restarted.request(f.request('constructor', {})))!.status).toBe(403);
  });
  it('two voters with one down have no coordinator, but verified direct requests survive and replay refuses', async () => {
    const f = await fixture(2);
    const left = await f.open(),
      right = await f.open(1);
    await left.sync();
    await right.sync();
    expect(await left.elect()).toBeUndefined();
    expect(await left.coordinator()).toBeUndefined();
    const token = JSON.stringify(
      signEnvelope(
        f.hosts[0].privateKey,
        'po/host-request/v1',
        {
          hostId: 'h1',
          destination: 'h2',
          issuedAt: now,
          expiresAt: now + 60_000,
        },
        nodeWebSecurityCrypto,
      ),
    );
    let receiver!: RosterPeerChannel;
    const sender = await left.network.connect('h2', token, async (proof, token) => {
      const accepted = await right.network.accept(proof, token);
      receiver = accepted.channel;
      return accepted.proof;
    });
    const request = signEnvelope(
      f.device.privateKey,
      'po/request/v1',
      {
        issuedAt: now,
        expiresAt: now + 60_000,
        nonce: 'verified-request',
      },
      nodeWebSecurityCrypto,
    );
    const bytes = new TextEncoder().encode(JSON.stringify(request));
    const sealed = await sender.seal(bytes);
    if (!sealed.ok) throw new Error('Seal refused');
    // A dropped frame has no effect. A later delivery opens exactly once.
    expect(await receiver.open(sealed.envelope)).toEqual(bytes);
    expect(await receiver.open(sealed.envelope)).toBeUndefined();
    const unsigned = await sender.seal(new TextEncoder().encode('{}'));
    if (!unsigned.ok) throw new Error('Seal refused');
    expect(await receiver.open(unsigned.envelope)).toBeUndefined();
  });
  it('an unadmitted no-lease candidate closes, discovery rotates with bounded backoff, and nothing is sent before ack', async () => {
    const f = await fixture(3, true);
    let clock = now;
    class Candidate extends EventEmitter {
      readyState = 1;
      sent: unknown[] = [];
      send(text: string) {
        this.sent.push(JSON.parse(text));
      }
      close() {
        this.readyState = 3;
        this.emit('close');
      }
    }
    const sockets: Candidate[] = [];
    const ports = f.ports();
    const node = await createNodeNetwork({
      ...ports,
      now: () => clock,
      campaign: () => false,
      fetchRoster: async () =>
        signEnvelope(
          f.issuer.privateKey,
          'po/roster/v1',
          {
            ...f.signedRoster.payload,
            issuedAt: clock,
            expiresAt: clock + 3600_000,
          },
          nodeWebSecurityCrypto,
        ),
      relay: {
        publicOrigin: () => undefined,
        sign: (payload) => signEnvelope(f.hosts[0].privateKey, 'po/host-request/v1', payload, nodeWebSecurityCrypto),
        deliver: async () => {
          throw new Error('No unverified delivery');
        },
        socket: () => {
          const socket = new Candidate();
          sockets.push(socket);
          return socket as unknown as WebSocket;
        },
      },
    });
    cleanups.push(() => node.close());
    await node.sync();
    expect(sockets).toHaveLength(1);
    const noLease = createNetworkGateway({
      networkId: 'n',
      hostId: 'h2',
      now: () => clock,
      roster: () => node.snapshot(),
      coordinator: () => node.coordinator(),
    });
    const refused = new RelaySocket();
    refused.onClose(() => sockets[0].close());
    await noLease.accept(refused, new URL('https://gateway1.example/api/networks/n/relay'));
    noLease.close();
    expect(sockets[0].readyState).toBe(3);
    await node.sync();
    expect(sockets).toHaveLength(1);
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const retry = node.relayRetryState();
      expect(retry.retryAt - clock).toBeGreaterThanOrEqual(1_000);
      expect(retry.retryAt - clock).toBeLessThanOrEqual(300_000);
      clock = retry.retryAt + 1;
      await node.sync();
      const socket = sockets.at(-1)!;
      const candidate = attempt % 2 === 0 ? 'h3' : 'h2';
      socket.emit('message', Buffer.from(JSON.stringify({ challenge: 'a'.repeat(64), expiresAt: clock + 30_000 })));
      await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
      expect((socket.sent[0] as { payload: unknown }).payload).toMatchObject({
        destination: candidate,
        method: 'RELAY',
      });
      const handshake = createClientHandshake(nodeWebSecurityCrypto).accept(
        createHostHandshake(nodeWebSecurityCrypto).publicKey,
      )!;
      const sealed = handshake.seal(new Uint8Array([1]));
      if (!sealed.ok) throw new Error('Seal failed');
      const frame = { destinationHostId: candidate, sealed: sealed.envelope };
      expect(node.sendRelay(frame)).toBe(false);
      expect(socket.sent).toHaveLength(1);
      if (attempt === 11) {
        socket.emit('message', Buffer.from(JSON.stringify({ admitted: true, hostId: 'h1' })));
        await vi.waitFor(() => expect(node.sendRelay(frame)).toBe(true));
        expect(socket.sent.at(-1)).toEqual(frame);
      } else socket.close();
    }
    const rotated = key();
    await node.apply(
      signEnvelope(
        f.issuer.privateKey,
        'po/roster/v1',
        {
          ...f.signedRoster.payload,
          issuedAt: clock,
          expiresAt: clock + 3600_000,
          epoch: 2,
          hosts: f.signedRoster.payload.hosts.map((entry) =>
            entry.payload.hostId === 'h2'
              ? signEnvelope(
                  f.device.privateKey,
                  'po/roster/v1',
                  { ...entry.payload, publicKey: rotated.spki },
                  nodeWebSecurityCrypto,
                )
              : entry,
          ),
        },
        nodeWebSecurityCrypto,
      ),
    );
    expect(sockets.at(-1)!.readyState).toBe(3);
    expect(node.hostKey('h2')).toBe(rotated.spki);
  });
  it('a valid non-voter host proof cannot request a coordinator vote', async () => {
    const f = await fixture(2, false, true);
    const node = await f.open();
    await node.sync();
    const body = JSON.stringify({
      network: 'n',
      epoch: 1,
      term: 2,
      candidate: 'h2',
      priority: 0,
      issuedAt: now,
      expiresAt: now + 60_000,
    });
    const path = '/api/network/coordinator.vote';
    const proof = signEnvelope(
      f.hosts[1].privateKey,
      'po/host-request/v1',
      {
        networkId: 'n',
        hostId: 'h2',
        destination: 'h1',
        method: 'POST',
        path,
        bodyHash: federationDigest(body, nodeWebSecurityCrypto),
        nonce: crypto.randomUUID(),
        issuedAt: now,
        expiresAt: now + 60_000,
      },
      nodeWebSecurityCrypto,
    );
    expect(
      (await node.request(
        new Request(`https://hub${path}`, {
          method: 'POST',
          body,
          headers: { 'x-po-host-proof': JSON.stringify(proof) },
        }),
      ))!.status,
    ).toBe(401);
  });
  it('binds host operation proofs to body, voter and the network-only allowlist', async () => {
    const f = await fixture(2);
    const node = await f.open();
    await node.sync();
    function hostRequest(operation: string, body: string, hash = federationDigest(body, nodeWebSecurityCrypto)) {
      const path = `/api/network/${operation}`;
      const proof = signEnvelope(
        f.hosts[1].privateKey,
        'po/host-request/v1',
        {
          networkId: 'n',
          hostId: 'h2',
          destination: 'h1',
          method: 'POST',
          path,
          bodyHash: hash,
          nonce: crypto.randomUUID(),
          issuedAt: now,
          expiresAt: now + 60_000,
        },
        nodeWebSecurityCrypto,
      );
      return new Request(`https://hub${path}`, {
        method: 'POST',
        body,
        headers: { 'x-po-host-proof': JSON.stringify(proof) },
      });
    }
    expect((await node.request(hostRequest('roster.read', '{"networkId":"n"}', 'wrong')))!.status).toBe(401);
    expect((await node.request(hostRequest('workspace.write', '{}')))!.status).toBe(401);
    const good = hostRequest('roster.read', '{"networkId":"n"}');
    expect((await node.request(good.clone()))!.status).toBe(200);
    expect((await node.request(good))!.status).toBe(401);
  });
});

// Two independent SQLite network adapters, real host signatures, and the public compositions HTTP route.
describe('Node capability negotiation', () => {
  it.each([false, true])('lists own providers or requires consent for a foreign host (%s)', async (foreign) => {
    const f = await fixture(2, true);
    let clock = now;
    const owner = f.person;
    const other = { ...owner, subject: 'other-owner' };
    const snapshot = structuredClone(f.signedRoster.payload);
    if (foreign) {
      snapshot.members.push({ principal: other, role: 'member' });
      snapshot.hosts[1] = signEnvelope(
        f.device.privateKey,
        'po/roster/v1',
        {
          ...snapshot.hosts[1].payload,
          owner: other,
        },
        nodeWebSecurityCrypto,
      );
    }
    // Long enough for the test to move beyond the 24-hour manifest deadline.
    snapshot.expiresAt = now + 3 * 86400_000;
    const roster = signEnvelope(f.issuer.privateKey, 'po/roster/v1', snapshot, nodeWebSecurityCrypto);
    const services: Awaited<ReturnType<typeof createNodeNetwork>>[] = [];
    let online = true;
    for (let index = 0; index < 2; index++) {
      const base = f.ports(index);
      const service = await createNodeNetwork({
        ...base,
        now: () => clock,
        campaign: () => false,
        trust: { ...base.trust, pinnedDevice: () => f.device.spki },
        fetchRoster: async () => roster,
        capabilities: async () => ({
          packages:
            index === 0
              ? []
              : [
                  {
                    name: 'calendar',
                    version: '1',
                    contractFingerprint: 'a'.repeat(64),
                    operations: [{ scope: 'workspace', names: ['list', 'create'] }],
                  },
                ],
          templates: [],
        }),
        signCapabilities: (payload) =>
          signEnvelope(f.hosts[index].privateKey, 'po/capabilities/v1', payload, nodeWebSecurityCrypto),
        signHost: (fields) =>
          sign('sha256', attestationBytes('po/host-request/v1', fields), {
            key: f.hosts[index].privateKey,
            dsaEncoding: 'ieee-p1363',
          }).toString('base64url'),
        fetch: async (input, init) => {
          if (!online) throw new Error('Peer offline');
          const request = new Request(input, init);
          const target = request.url.includes('gateway1') ? services[1] : services[0];
          return (await target?.request(request)) ?? new Response(null, { status: 503 });
        },
      });
      services.push(service);
      cleanups.push(() => service.close());
      await service.sync();
    }
    // Make h2 a one-host certificate's gateway only through the normal two-voter quorum.
    const proposal = {
      network: 'n',
      epoch: 1,
      term: 1,
      candidate: 'h2',
      priority: 0,
      issuedAt: clock,
      expiresAt: clock + 60_000,
    };
    const votes = [0, 1].map((index) => ({
      ...proposal,
      voter: `h${index + 1}`,
      signature: sign(
        'sha256',
        attestationBytes('po/vote/v1', voteFields({ ...proposal, voter: `h${index + 1}` }).map(String)),
        { key: f.hosts[index].privateKey, dsaEncoding: 'ieee-p1363' },
      ).toString('base64url'),
    }));
    for (const service of services) {
      // The existing owner-authenticated lease route admits the real certificate.
      const body = JSON.stringify({ ...proposal, votes });
      const destination = service === services[0] ? 'h1' : 'h2';
      const path = '/api/network/coordinator.lease';
      const proof = signEnvelope(
        f.hosts[0].privateKey,
        'po/host-request/v1',
        {
          networkId: 'n',
          hostId: 'h1',
          destination,
          method: 'POST',
          path,
          bodyHash: federationDigest(body, nodeWebSecurityCrypto),
          nonce: crypto.randomUUID(),
          issuedAt: clock,
          expiresAt: clock + 60_000,
        },
        nodeWebSecurityCrypto,
      );
      const response = await service.request(
        new Request(`https://hub${path}`, {
          method: 'POST',
          body,
          headers: { 'x-po-host-proof': JSON.stringify(proof) },
        }),
      );
      expect(response?.status).toBe(200);
    }
    await services[1].providers('w', foreign ? other : owner, []);
    await services[0].providers('w', owner, []);
    const { createHeadlessHub } = await import('@agimon-ai/po-core/headlessHub');
    const { serveHeadlessServer } = await import('../../src/builders/server/headlessServer');
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never });
    let consents: import('@agimon-ai/po-core').FederationProviderConsent[] = [];
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      requestNetwork: (request) => services[0].request(request),
      compositions: async () => ({
        workspaces: [{ id: 'w', root: '/w', providers: await services[0].providers('w', owner, consents) }],
      }),
    });
    cleanups.push(async () => {
      await server.close();
      await hub.close();
    });
    expect((await fetch(`${server.url}/api/networks/wrong/network/capabilities`)).status).toBe(404);
    expect((await fetch(`${server.url}/api/networks/n/network/capabilities`)).status).toBe(401);
    const read = async () =>
      (
        (await (await fetch(`${server.url}/api/compositions`)).json()) as {
          workspaces: { providers: import('@agimon-ai/po-core').FederationProvider[] }[];
        }
      ).workspaces[0].providers;
    if (foreign) {
      expect(await read()).toEqual([]);
      consents = [
        {
          workspaceId: 'w',
          providerHostId: 'h2',
          packageName: 'calendar',
          owner,
          grants: [],
          createdAt: clock,
          expiresAt: clock + 120_000,
        },
      ];
      expect(await read()).toContainEqual(
        expect.objectContaining({ packageName: 'calendar', provenance: 'consented', status: 'available' }),
      );
      clock += 120_001;
      expect(await read()).toContainEqual(
        expect.objectContaining({ reason: 'consent-expired', status: 'unavailable' }),
      );
    } else {
      expect(await read()).toContainEqual(
        expect.objectContaining({ packageName: 'calendar', provenance: 'own', status: 'available' }),
      );
      online = false;
      clock += 86400_001;
      expect(await read()).toContainEqual(expect.objectContaining({ reason: 'roster-stale', status: 'unavailable' }));
    }
  });
});

it('admits directory host proofs from non-voters, binds publication identity and nested network paths', async () => {
  const f = await fixture(2, true, true);
  const gateway = await createNodeNetwork({
    ...f.ports(),
    capabilities: async () => ({ packages: [], templates: [] }),
    signCapabilities: (payload) =>
      signEnvelope(f.hosts[0].privateKey, 'po/capabilities/v1', payload, nodeWebSecurityCrypto),
  });
  cleanups.push(() => gateway.close());
  const follower = await f.open(1);
  await gateway.sync();
  await follower.sync();
  const manifest = (index: number) =>
    signEnvelope(
      f.hosts[index].privateKey,
      'po/capabilities/v1',
      {
        hostId: `h${index + 1}`,
        networkId: 'n',
        packages: [],
        templates: [],
        issuedAt: now,
        expiresAt: now + 86400_000,
      },
      nodeWebSecurityCrypto,
    );
  const request = (operation: string, input: unknown, destination = 'h1', networkId = 'n') => {
    const method = operation === 'capabilities' ? 'GET' : 'POST';
    const body = method === 'GET' ? undefined : JSON.stringify(input);
    const path = `/api/networks/${networkId}/network/${operation}`;
    const proof = signEnvelope(
      f.hosts[1].privateKey,
      'po/host-request/v1',
      {
        networkId: 'n',
        hostId: 'h2',
        destination,
        method,
        path,
        bodyHash: federationDigest(body ?? '', nodeWebSecurityCrypto),
        nonce: crypto.randomUUID(),
        issuedAt: now,
        expiresAt: now + 60_000,
      },
      nodeWebSecurityCrypto,
    );
    return new Request(`https://hub${path}`, { method, body, headers: { 'x-po-host-proof': JSON.stringify(proof) } });
  };
  expect((await gateway.request(request('directory.read', { networkId: 'wrong' }, 'h1', 'wrong')))?.status).toBe(404);
  const published = manifest(1);
  const publish = request('directory.publish', published);
  expect(await (await gateway.request(publish.clone()))?.json()).toBe(true);
  expect((await gateway.request(publish))?.status).toBe(401);
  const read = await gateway.request(request('directory.read', { networkId: 'n' }));
  expect(read?.status).toBe(200);
  expect(await read?.json()).toEqual(expect.arrayContaining([published]));
  expect((await gateway.request(request('directory.publish', manifest(0))))?.status).toBe(403);
  expect((await follower.request(request('directory.read', { networkId: 'n' }, 'h2')))?.status).toBe(409);
  expect((await gateway.request(request('capabilities', undefined)))?.status).toBe(200);
  const unknownPath = '/api/networks/n/network/capabilities';
  const unknown = signEnvelope(
    f.hosts[1].privateKey,
    'po/host-request/v1',
    {
      networkId: 'n',
      hostId: 'not-rostered',
      destination: 'h1',
      method: 'GET',
      path: unknownPath,
      bodyHash: federationDigest('', nodeWebSecurityCrypto),
      nonce: crypto.randomUUID(),
      issuedAt: now,
      expiresAt: now + 60_000,
    },
    nodeWebSecurityCrypto,
  );
  expect(
    (
      await gateway.request(
        new Request(`https://hub${unknownPath}`, { headers: { 'x-po-host-proof': JSON.stringify(unknown) } }),
      )
    )?.status,
  ).toBe(401);
  const altered = request('directory.publish', manifest(1));
  expect(
    (await gateway.request(new Request(altered.url, { method: 'POST', headers: altered.headers, body: '{}' })))?.status,
  ).toBe(401);
});

it('issues at boot and composition changes, checks renewal at most every ten minutes, and works without a gateway', async () => {
  const f = await fixture(2, true);
  let clock = now;
  let revision = 0;
  const capabilities = vi.fn(async () => ({
    packages: [],
    templates: [{ id: `template-${revision}`, fingerprint: 'a'.repeat(64) }],
  }));
  const signCapabilities = vi.fn((payload: import('@agimon-ai/po-core').FederationCapabilities) =>
    signEnvelope(f.hosts[0].privateKey, 'po/capabilities/v1', payload, nodeWebSecurityCrypto),
  );
  const remote = await createNodeNetwork({
    ...f.ports(1),
    campaign: () => false,
    capabilities: async () => ({
      packages: [{ name: 'calendar', version: '1', contractFingerprint: 'a'.repeat(64), operations: [] }],
      templates: [],
    }),
    signCapabilities: (payload) =>
      signEnvelope(f.hosts[1].privateKey, 'po/capabilities/v1', payload, nodeWebSecurityCrypto),
  });
  cleanups.push(() => remote.close());
  await remote.sync();
  const local = await createNodeNetwork({
    ...f.ports(),
    campaign: () => false,
    now: () => clock,
    capabilities,
    capabilityRevision: () => revision,
    signCapabilities,
    signHost: (fields) =>
      sign('sha256', attestationBytes('po/host-request/v1', fields), {
        key: f.hosts[0].privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url'),
    fetch: async (input, init) => (await remote.request(new Request(input, init)))!,
  });
  cleanups.push(() => local.close());
  await local.sync();
  expect(await local.coordinator()).toBeUndefined();
  expect(await local.providers('w', f.person, [])).toContainEqual(
    expect.objectContaining({ packageName: 'calendar', provenance: 'own', status: 'available' }),
  );
  expect(capabilities).toHaveBeenCalledTimes(1);
  clock += 599_999;
  await local.providers('w', f.person, []);
  expect(capabilities).toHaveBeenCalledTimes(1);
  clock += 1;
  await local.providers('w', f.person, []);
  expect(capabilities).toHaveBeenCalledTimes(2);
  expect(signCapabilities).toHaveBeenCalledTimes(1);
  revision++;
  await local.providers('w', f.person, []);
  expect(signCapabilities).toHaveBeenCalledTimes(2);
  clock += 23 * 3600_000 + 1;
  await local.providers('w', f.person, []);
  expect(signCapabilities).toHaveBeenCalledTimes(3);
});

describe('Node committed configuration adapter', () => {
  async function configurationFixture(lateJoiner = false) {
    const f = await fixture(2, true, true);
    let clock = now;
    let snapshot = signEnvelope(
      f.issuer.privateKey,
      'po/roster/v1',
      {
        ...f.signedRoster.payload,
        hosts: f.signedRoster.payload.hosts.map((entry, index) =>
          signEnvelope(
            f.device.privateKey,
            'po/roster/v1',
            {
              ...entry.payload,
              endpoints: [`https://h${index + 1}.example`],
            },
            nodeWebSecurityCrypto,
          ),
        ),
      },
      nodeWebSecurityCrypto,
    );
    const latest = lateJoiner
      ? signEnvelope(f.issuer.privateKey, 'po/roster/v1', { ...snapshot.payload, epoch: 5 }, nodeWebSecurityCrypto)
      : snapshot;
    if (lateJoiner)
      snapshot = signEnvelope(
        f.issuer.privateKey,
        'po/roster/v1',
        {
          ...snapshot.payload,
          epoch: 4,
          genesis: { hostId: 'h1', publicKey: f.hosts[0].spki, enrollmentGeneration: 1, epoch: 4 },
          hosts: snapshot.payload.hosts.slice(0, 1),
        },
        nodeWebSecurityCrypto,
      );
    const services: Awaited<ReturnType<typeof createNodeNetwork>>[] = [];
    let online = true;
    for (let index = 0; index < 2; index++) {
      if (lateJoiner && index === 1) {
        snapshot = latest;
        await services[0].sync();
        online = false;
      }
      const base = f.ports(index);
      const service = await createNodeNetwork({
        ...base,
        now: () => clock,
        campaign: () => false,
        fetchRoster: async () => snapshot,
        verifyOwnerRequest: async (request) => !!(await base.verify(request)),
        verifyOwner: async (change, authorization) => {
          const { verifyDeviceSignature } = await import('@agimon-ai/po-web-security/deviceProof');
          return (
            change.network === 'n' &&
            verifyDeviceSignature(
              f.device.spki,
              'po/roster/v1',
              voterChangeFields(change).map(String),
              authorization,
              nodeWebSecurityCrypto,
            )
          );
        },
        signConfiguration: async (tag, fields) =>
          sign('sha256', attestationBytes(tag, fields), {
            key: f.hosts[index].privateKey,
            dsaEncoding: 'ieee-p1363',
          }).toString('base64url'),
        signHost: (fields) =>
          sign('sha256', attestationBytes('po/host-request/v1', fields), {
            key: f.hosts[index].privateKey,
            dsaEncoding: 'ieee-p1363',
          }).toString('base64url'),
        requestVote: async (hostId, proposal) => {
          const response = await services[Number(hostId.slice(1)) - 1]?.request(
            hostRequest(index, hostId, 'coordinator.vote', proposal),
          );
          return response?.ok ? (response.json() as Promise<Vote | null>) : null;
        },
        fetch: async (input, init) => {
          if (!online) throw new Error('Partition');
          const request = new Request(input, init);
          const hostId = new URL(request.url).hostname.split('.')[0];
          return (await services[Number(hostId.slice(1)) - 1]?.request(request)) ?? new Response(null, { status: 503 });
        },
      });
      services.push(service);
      cleanups.push(() => service.close());
      await service.sync();
    }
    function hostRequest(index: number, destination: string, operation: string, input: unknown) {
      const path = `/api/networks/n/network/${operation}`;
      const body = JSON.stringify(input);
      const proof = signEnvelope(
        f.hosts[index].privateKey,
        'po/host-request/v1',
        {
          networkId: 'n',
          hostId: `h${index + 1}`,
          destination,
          method: 'POST',
          path,
          bodyHash: federationDigest(body, nodeWebSecurityCrypto),
          nonce: crypto.randomUUID(),
          issuedAt: clock,
          expiresAt: clock + 60_000,
        },
        nodeWebSecurityCrypto,
      );
      return new Request(`https://${destination}.example${path}`, {
        method: 'POST',
        body,
        headers: { 'x-po-host-proof': JSON.stringify(proof) },
      });
    }
    const addedKey = JSON.stringify(f.hosts[1].publicKey.export({ format: 'jwk' }));
    const change = {
      network: 'n',
      epoch: lateJoiner ? 5 : 2,
      kind: 'add' as const,
      added: 'h2',
      addedKey,
      signature: '',
    };
    change.signature = sign('sha256', attestationBytes('po/roster/v1', voterChangeFields(change).map(String)), {
      key: f.device.privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    return {
      ...f,
      services,
      change,
      hostRequest,
      advance: (deadline: number) => {
        clock = deadline + 1_001;
      },
      partition: (value: boolean) => {
        online = !value;
      },
      updateFlags: async () => {
        snapshot = signEnvelope(
          f.issuer.privateKey,
          'po/roster/v1',
          {
            ...snapshot.payload,
            epoch: 2,
            changes: [
              signEnvelope(
                f.device.privateKey,
                'po/roster/v1',
                {
                  networkId: 'n',
                  epoch: 2,
                  hostId: 'h2',
                  signerKeyId: 'device',
                  change: { kind: 'voter' as const, voter: true },
                  issuedAt: now,
                  expiresAt: now + 3600_000,
                },
                nodeWebSecurityCrypto,
              ),
            ],
            hosts: snapshot.payload.hosts.map((entry) =>
              signEnvelope(
                f.device.privateKey,
                'po/roster/v1',
                { ...entry.payload, voter: true },
                nodeWebSecurityCrypto,
              ),
            ),
          },
          nodeWebSecurityCrypto,
        );
        for (const service of services) await service.sync();
      },
    };
  }

  it('owner add commits with the old majority, catches up a partitioned non-voter, and the added voter campaigns only after activation', async () => {
    const f = await configurationFixture();
    const [left, right] = f.services;
    const oldLease = await left.elect();
    expect(oldLease?.epoch).toBe(1);
    expect(await right.elect()).toBeUndefined();
    await f.updateFlags();
    expect(await right.elect()).toBeUndefined();
    expect(
      (
        await left.request(
          f.hostRequest(1, 'h1', 'configuration.promise', {
            network: 'n',
            epoch: 2,
            ballot: { term: 1, proposer: 'h2' },
          }),
        )
      )?.status,
    ).toBe(401);
    expect((await left.request(f.hostRequest(1, 'h1', 'configuration.accept', {})))?.status).toBe(401);
    const proposed = await left.request(f.request('voters', { change: f.change, authorization: f.change.signature }));
    expect(proposed?.status).toBe(200);
    const certificate = (await proposed!.json()) as ChangeCertificate;
    expect(certificate.votes.map((vote: { voter: string }) => vote.voter)).toEqual(['h1']);
    expect(await right.elect()).toBeUndefined();
    f.partition(true);
    f.advance(certificate.activateAt);
    await left.configuration.tick();
    expect(await left.coordinator()).toBeUndefined();
    f.partition(false);
    expect(await right.configuration.catchUp('h1')).toBe(true);
    await right.elect(); // A fresh voter may first discover a term already used by an old voter.
    expect((await right.elect())?.epoch).toBe(2);
    expect(await (await left.request(f.request('coordinator.lease', oldLease)))!.json()).toBe(false);
  });

  it('the runtime owner boundary requires full issuer and subject, a pinned owner device, and direct C3 authority', async () => {
    const f = await fixture(2, true, true);
    const clock = Date.now();
    const roster = signEnvelope(
      f.issuer.privateKey,
      'po/roster/v1',
      {
        ...f.signedRoster.payload,
        issuedAt: clock,
        expiresAt: clock + 3600_000,
        hosts: f.signedRoster.payload.hosts.map((entry) =>
          signEnvelope(
            f.device.privateKey,
            'po/roster/v1',
            {
              ...entry.payload,
              issuedAt: clock,
              expiresAt: clock + 3600_000,
            },
            nodeWebSecurityCrypto,
          ),
        ),
      },
      nodeWebSecurityCrypto,
    );
    let caller: import('@agimon-ai/po-web-security/deviceProof').FederationCaller | undefined;
    const platform = cliFederationPlatform({
      sqlite: f.ports().sqlite,
      fetch: async () => Response.json(roster),
      hub: { workspaces: () => [], session: () => undefined },
      publicKey: () => f.hosts[0].spki,
      publicOrigin: () => 'https://h1.example',
      attest: (tag, fields) =>
        sign('sha256', attestationBytes(tag, fields), {
          key: f.hosts[0].privateKey,
          dsaEncoding: 'ieee-p1363',
        }).toString('base64url'),
    });
    const service = await platform.network!({
      unlink: async () => undefined,
      hostId: 'h1',
      databaseFile: f.ports().databaseFile,
      state: () => ({
        hostId: 'h1',
        owner: f.person,
        ownerNetworkId: 'n',
        publicKey: f.hosts[0].spki,
        issuers: [{ issuer: f.person.issuer, jwks: { keys: [] }, rosterPublicKey: f.issuer.spki }],
        pins: [{ person: f.person, deviceKeyId: 'device', publicKey: f.device.spki, revocationEpoch: 0, source: 'qr' }],
        usedProofs: [],
      }),
      verify: async () => caller,
    });
    cleanups.push(() => service.close());
    await vi.waitFor(() => expect(service.hostKey('h2')).toBe(f.hosts[1].spki));
    const change = {
      network: 'n',
      epoch: 2,
      kind: 'add' as const,
      added: 'h2',
      addedKey: JSON.stringify(f.hosts[1].publicKey.export({ format: 'jwk' })),
      signature: '',
    };
    change.signature = sign('sha256', attestationBytes('po/roster/v1', voterChangeFields(change).map(String)), {
      key: f.device.privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    const owner = { principal: f.person, org: 'n', device: { keyId: 'device' } };
    for (const refused of [
      { ...owner, principal: { ...f.person, issuer: 'https://foreign.example' } },
      { ...owner, principal: { ...f.person, subject: 'other' } },
      { ...owner, device: { keyId: 'unpinned' } },
      { ...owner, org: 'foreign' },
      { ...owner, via: { callingHostId: 'gateway', grantId: 'delegated' } },
    ]) {
      caller = refused;
      expect((await service.request(f.request('voters', { change, authorization: change.signature })))?.status).toBe(
        403,
      );
    }
    caller = owner;
    expect((await service.request(f.request('voters', { change, authorization: change.signature })))?.status).toBe(200);
  });

  it('a real late joiner fetches issuer genesis, replays the committed addition, and campaigns', async () => {
    const f = await configurationFixture(true);
    const [left, right] = f.services;
    expect(await right.elect()).toBeUndefined();
    const added = await left.configuration.propose(f.change);
    expect(added?.votes.map((vote) => vote.voter)).toEqual(['h1']);
    f.advance(added!.activateAt);
    await left.configuration.tick();
    f.partition(false);
    await right.sync();
    expect((await right.elect())?.epoch).toBe(5);
  });

  it.each(['forged', 'enlarged'])('refuses a served %s genesis without creating C9 authority', async (kind) => {
    const f = await fixture(2, true, true);
    const current = signEnvelope(
      f.issuer.privateKey,
      'po/roster/v1',
      { ...f.signedRoster.payload, epoch: 4 },
      nodeWebSecurityCrypto,
    );
    const served =
      kind === 'forged'
        ? signEnvelope(
            f.device.privateKey,
            'po/roster/v1',
            { ...f.signedRoster.payload, epoch: 1 },
            nodeWebSecurityCrypto,
          )
        : current;
    const node = await createNodeNetwork({
      ...f.ports(1),
      fetchRoster: async () => current,
      signHost: () => 'outbound-test-proof',
      fetch: async () => Response.json(served),
    });
    cleanups.push(() => node.close());
    await node.sync();
    expect(await node.elect()).toBeUndefined();
    expect(await node.coordinator()).toBeUndefined();
    const db = await f.ports(1).sqlite.open(f.ports(1).databaseFile, BACKGROUND_CONTEXT);
    expect(await db.get('SELECT state_json FROM po_network_voter')).toBeUndefined();
    await db.close();
  });

  it('evicts through the old two-voter quorum and removes the evicted host campaign authority', async () => {
    const f = await configurationFixture();
    const [left, right] = f.services;
    const added = await left.configuration.propose(f.change);
    expect(added).not.toBeNull();
    f.advance(added!.activateAt);
    await left.configuration.tick();
    const change = { network: 'n', epoch: 3, kind: 'evict' as const, removed: 'h2', signature: '' };
    change.signature = sign('sha256', attestationBytes('po/roster/v1', voterChangeFields(change).map(String)), {
      key: f.device.privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    f.partition(true);
    expect(await left.configuration.propose(change)).toBeNull();
    f.partition(false);
    const removed = await left.configuration.propose(change);
    expect(removed?.votes.map((vote) => vote.voter).sort()).toEqual(['h1', 'h2']);
    f.advance(removed!.activateAt);
    await left.configuration.tick();
    expect(await right.elect()).toBeUndefined();
    expect((await left.elect())?.epoch).toBe(3);
  });

  it('bootstraps a sole-self first hub after epoch one and persists its exact issuer genesis envelope', async () => {
    const f = await fixture();
    const roster = signEnvelope(
      f.issuer.privateKey,
      'po/roster/v1',
      {
        ...f.signedRoster.payload,
        epoch: 4,
        genesis: { hostId: 'h1', publicKey: f.hosts[0].spki, enrollmentGeneration: 1, epoch: 4 },
      },
      nodeWebSecurityCrypto,
    );
    const base = f.ports();
    const node = await createNodeNetwork({ ...base, fetchRoster: async () => roster });
    cleanups.push(() => node.close());
    await node.sync();
    expect((await node.coordinator())?.epoch).toBe(4);
    const db = await base.sqlite.open(base.databaseFile, BACKGROUND_CONTEXT);
    const row = await db.get<{ envelope_json: string }>('SELECT envelope_json FROM po_network_genesis');
    expect(JSON.parse(row!.envelope_json)).toEqual(roster);
    await db.close();
  });

  it('preserves the anchor, term and vote across restart and fences a conflicting issuer anchor', async () => {
    const f = await fixture();
    const genesis = { hostId: 'h1', publicKey: f.hosts[0].spki, enrollmentGeneration: 1, epoch: 2 };
    const original = signEnvelope(
      f.issuer.privateKey,
      'po/roster/v1',
      {
        ...f.signedRoster.payload,
        epoch: 3,
        genesis,
      },
      nodeWebSecurityCrypto,
    );
    let roster = original;
    const ports = { ...f.ports(), fetchRoster: async () => roster };
    const node = await createNodeNetwork(ports);
    await node.sync();
    expect((await node.coordinator())?.epoch).toBe(2);
    await node.close();
    const db = await ports.sqlite.open(ports.databaseFile, BACKGROUND_CONTEXT);
    const read = () => db.get<{ state_json: string }>('SELECT state_json FROM po_network_voter');
    const committed = await read();
    expect(JSON.parse(committed!.state_json)).toMatchObject({ term: 1, votedFor: 'h1' });
    const restarted = await createNodeNetwork(ports);
    cleanups.push(() => restarted.close());
    expect((await restarted.coordinator())?.epoch).toBe(2);
    roster = signEnvelope(
      f.issuer.privateKey,
      'po/roster/v1',
      {
        ...original.payload,
        epoch: 4,
        genesis: { ...genesis, epoch: 3 },
      },
      nodeWebSecurityCrypto,
    );
    await restarted.sync();
    expect(await restarted.coordinator()).toBeUndefined();
    expect(await restarted.elect()).toBeUndefined();
    expect(await read()).toEqual(committed);
    const row = await db.get<{ envelope_json: string }>('SELECT envelope_json FROM po_network_genesis');
    expect(JSON.parse(row!.envelope_json)).toEqual(original);
    await db.close();
  });

  it('does not bootstrap a sole-self non-genesis roster carrying changes', async () => {
    const f = await fixture();
    const roster = signEnvelope(
      f.issuer.privateKey,
      'po/roster/v1',
      {
        ...f.signedRoster.payload,
        epoch: 4,
        changes: [
          signEnvelope(
            f.device.privateKey,
            'po/roster/v1',
            {
              networkId: 'n',
              epoch: 4,
              hostId: 'h1',
              signerKeyId: 'device',
              change: { kind: 'voter' as const, voter: true },
              issuedAt: now,
              expiresAt: now + 3600_000,
            },
            nodeWebSecurityCrypto,
          ),
        ],
      },
      nodeWebSecurityCrypto,
    );
    const node = await createNodeNetwork({ ...f.ports(), fetchRoster: async () => roster });
    cleanups.push(() => node.close());
    await node.sync();
    expect(await node.coordinator()).toBeUndefined();
    expect((await node.request(f.request('coordinator.vote', {})))?.status).toBe(409);
  });

  it('reports a non-voting host once while polling, and never as a refused sync', async () => {
    const f = await fixture();
    // A re-added sole host: its roster carries the removal history, so no C9 genesis can seed.
    const roster = signEnvelope(
      f.issuer.privateKey,
      'po/roster/v1',
      {
        ...f.signedRoster.payload,
        epoch: 4,
        changes: [
          signEnvelope(
            f.device.privateKey,
            'po/roster/v1',
            {
              networkId: 'n',
              epoch: 4,
              hostId: 'h1',
              signerKeyId: 'device',
              change: { kind: 'voter' as const, voter: true },
              issuedAt: now,
              expiresAt: now + 3600_000,
            },
            nodeWebSecurityCrypto,
          ),
        ],
      },
      nodeWebSecurityCrypto,
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const node = await createNodeNetwork({ ...f.ports(), fetchRoster: async () => roster });
      cleanups.push(() => node.close());
      await node.sync();
      const notices: string[] = [];
      node.startPolling(30_000, (error) => notices.push(rosterPollNotice(error)));
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(notices).toEqual([
        'This computer has no voting role in its network yet. It keeps syncing without a vote.',
      ]);
      expect(rosterPollNotice(new Error('Issuer roster unavailable'))).toBe('Network roster sync refused.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses forged owner signatures, untrusted additions, operation substitution and ownerless requests', async () => {
    const f = await configurationFixture();
    const left = f.services[0];
    expect((await left.request(f.request('voters', { change: f.change, authorization: 'forged' })))?.status).toBe(403);
    expect(
      (await left.request(new Request('https://hub/api/network/voters', { method: 'POST', body: '{}' })))?.status,
    ).toBe(403);
    const substituted = { network: 'n', epoch: 2, kind: 'evict', removed: 'h1', signature: f.change.signature };
    expect(
      (await left.request(f.request('voters', { change: substituted, authorization: f.change.signature })))?.status,
    ).toBe(403);
    const untrusted = { ...f.change, added: 'unknown' };
    untrusted.signature = sign('sha256', attestationBytes('po/roster/v1', voterChangeFields(untrusted).map(String)), {
      key: f.device.privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    expect(await left.configuration.propose(untrusted)).toBeNull();
  });

  it('refuses non-genesis C6 seeding, preserving a legacy C9 row without granting unanchored authority', async () => {
    const f = await fixture(2);
    const roster = signEnvelope(
      f.issuer.privateKey,
      'po/roster/v1',
      { ...f.signedRoster.payload, epoch: 2 },
      nodeWebSecurityCrypto,
    );
    const base = f.ports();
    const node = await createNodeNetwork({ ...base, fetchRoster: async () => roster });
    cleanups.push(() => node.close());
    await node.sync();
    expect(await node.elect()).toBeUndefined();
    expect((await node.request(f.request('coordinator.vote', {})))?.status).toBe(409);
    expect(await node.coordinator()).toBeUndefined();
    const database = await base.sqlite.open(base.databaseFile, BACKGROUND_CONTEXT);
    const legacy = initialState({ network: 'n', epoch: 1, owner: 'owner', voters: ['h1'] });
    await database.run('INSERT INTO po_network_voter VALUES (?, ?)', 'n', serializeElectionState(legacy));
    await database.close();
    expect(await node.elect()).toBeUndefined();
    expect(node.snapshot().epoch).toBe(2);
  });
});

it('Node roster authority expires strictly, rejects conflicting equal epochs, recovers, and persists sync freshness', async () => {
  const f = await fixture();
  let clock = now;
  let envelope = f.signedRoster;
  let offline = false;
  const ports = {
    ...f.ports(),
    now: () => clock,
    fetchRoster: async () => {
      if (offline) throw new Error('Issuer offline');
      return envelope;
    },
  };
  let service = await createNodeNetwork(ports);
  expect(service.hostKey('h1')).toBeUndefined();
  await service.sync();
  expect(service.hostKey('h1')).toBe(f.hosts[0].spki);
  await service.close();
  service = await createNodeNetwork(ports);
  cleanups.push(() => service.close());
  expect(service.hostKey('h1')).toBe(f.hosts[0].spki);
  clock += 600_000 - 1;
  expect(service.hostKey('h1')).toBe(f.hosts[0].spki);
  offline = true;
  clock++;
  await expect(service.sync()).rejects.toThrow('Issuer offline');
  expect(service.hostKey('h1')).toBeUndefined();
  expect(await service.elect()).toBeUndefined();
  expect(await service.coordinator()).toBeUndefined();
  expect(await service.authorizeHost('{}', 'h1', 'n')).toBe(false);
  expect(service.sendRelay({} as never)).toBe(false);
  offline = false;
  envelope = signEnvelope(
    f.issuer.privateKey,
    'po/roster/v1',
    {
      ...f.signedRoster.payload,
      issuedAt: clock,
      expiresAt: clock + 3600_000,
    },
    nodeWebSecurityCrypto,
  );
  await service.sync();
  expect(service.hostKey('h1')).toBe(f.hosts[0].spki);
  envelope = signEnvelope(
    f.issuer.privateKey,
    'po/roster/v1',
    { ...envelope.payload, members: [] },
    nodeWebSecurityCrypto,
  );
  await expect(service.sync()).rejects.toThrow('Conflicting roster epoch');
  clock += 600_000;
  expect(service.hostKey('h1')).toBeUndefined();
});

it('Node rekey refuses the old host key and member removal tombstones hosts before unlink clears network state', async () => {
  const f = await fixture(2);
  const service = await f.open();
  await service.apply(f.signedRoster);
  let peer = await createNodeNetwork(f.ports(1));
  await peer.apply(f.signedRoster);
  const connect = async () =>
    service.network.connect(
      'h2',
      JSON.stringify(
        signEnvelope(
          f.hosts[0].privateKey,
          'po/host-request/v1',
          {
            hostId: 'h1',
            destination: 'h2',
            issuedAt: now,
            expiresAt: now + 60_000,
          },
          nodeWebSecurityCrypto,
        ),
      ),
      async (proof, token) => (await peer.network.accept(proof, token)).proof,
    );
  const oldChannel = await connect();
  expect((await oldChannel.seal(new Uint8Array([1]))).ok).toBe(true);
  const replacement = key();
  const changed = {
    ...f.signedRoster.payload,
    epoch: 2,
    hosts: f.signedRoster.payload.hosts.map((entry, index) =>
      index
        ? signEnvelope(
            f.device.privateKey,
            'po/roster/v1',
            { ...entry.payload, publicKey: replacement.spki },
            nodeWebSecurityCrypto,
          )
        : entry,
    ),
  };
  await service.apply(signEnvelope(f.issuer.privateKey, 'po/roster/v1', changed, nodeWebSecurityCrypto));
  expect(service.hostKey('h2')).toBe(replacement.spki);
  expect((await oldChannel.seal(new Uint8Array([1]))).ok).toBe(false);
  await peer.close();
  const peerPorts = f.ports(1);
  peer = await createNodeNetwork({
    ...peerPorts,
    campaign: () => false,
    peer: {
      ...peerPorts.peer,
      sign: (payload) => signEnvelope(replacement.privateKey, 'po/host-request/v1', payload, nodeWebSecurityCrypto),
    },
  });
  cleanups.push(() => peer.close());
  await peer.apply(signEnvelope(f.issuer.privateKey, 'po/roster/v1', changed, nodeWebSecurityCrypto));
  const rekeyedChannel = await connect();
  expect((await rekeyedChannel.seal(new Uint8Array([1]))).ok).toBe(true);
  const link = (signer: typeof replacement) =>
    JSON.stringify(
      signEnvelope(
        signer.privateKey,
        'po/host-request/v1',
        {
          networkId: 'n',
          hostId: 'h2',
          destination: 'h1',
          method: 'LINK',
          path: '/api/network-link',
          nonce: crypto.randomUUID(),
          issuedAt: now,
          expiresAt: now + 60_000,
        },
        nodeWebSecurityCrypto,
      ),
    );
  expect(await service.authorizeHost(link(f.hosts[1]), 'h2', 'n')).toBe(false);
  expect(await service.authorizeHost(link(replacement), 'h2', 'n')).toBe(true);
  await service.apply(
    signEnvelope(
      f.issuer.privateKey,
      'po/roster/v1',
      { ...changed, epoch: 3, members: [], hosts: [] },
      nodeWebSecurityCrypto,
    ),
  );
  expect(service.snapshot().tombstones.sort()).toEqual(['h1', 'h2']);
  expect((await rekeyedChannel.seal(new Uint8Array([1]))).ok).toBe(false);
  expect(service.hostKey('h2')).toBeUndefined();
  expect(await service.authorizeHost(link(replacement), 'h2', 'n')).toBe(false);
  await service.unlink();
  expect(service.snapshot().hosts).toEqual([]);
  expect(await service.elect()).toBeUndefined();
});

it('a verified deleted org snapshot invokes org unlink, while a forgery cannot', async () => {
  const f = await fixture();
  const unlink = vi.fn(async () => undefined);
  const service = await createNodeNetwork({ ...f.ports(), unlink });
  cleanups.push(() => service.close());
  await service.apply(f.signedRoster);
  const deleted = signEnvelope(
    f.issuer.privateKey,
    'po/roster/v1',
    {
      ...f.signedRoster.payload,
      epoch: 2,
      members: [],
      hosts: [],
      deletedAt: now,
    },
    nodeWebSecurityCrypto,
  );
  await expect(service.apply({ ...deleted, signature: 'forged' })).rejects.toThrow('Roster refused');
  expect(unlink).not.toHaveBeenCalled();
  await service.apply(deleted);
  expect(unlink).toHaveBeenCalledWith('org-deleted');
});

it('keeps a two-voter eviction pending without manufacturing election authority', async () => {
  const f = await fixture(2);
  const service = await f.open();
  await service.sync();
  const change = signEnvelope(
    f.device.privateKey,
    'po/roster/v1',
    {
      networkId: 'n',
      hostId: 'h2',
      epoch: 2,
      signerKeyId: 'device',
      change: { kind: 'evict' as const },
      issuedAt: now,
      expiresAt: now + 60_000,
    },
    nodeWebSecurityCrypto,
  );
  await service.apply(
    signEnvelope(
      f.issuer.privateKey,
      'po/roster/v1',
      {
        ...f.signedRoster.payload,
        epoch: 2,
        hosts: [f.signedRoster.payload.hosts[0]],
        changes: [change],
      },
      nodeWebSecurityCrypto,
    ),
  );
  expect(service.snapshot().voterChange).toBe('pending-quorum');
  expect(await service.elect()).toBeUndefined();
  expect(await service.coordinator()).toBeUndefined();
  await service.close();
  const reopened = await f.open();
  expect(reopened.snapshot().voterChange).toBe('pending-quorum');
});

it.each(['verified', 'forged', 'missing', 'down'] as const)('historical removal receipt fallback: %s', async (mode) => {
  const f = await fixture();
  const accepted = vi.fn(async (value: unknown) => mode === 'verified' && value === 'receipt');
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (mode === 'down') throw new Error('Issuer down');
    if (!url.endsWith('/hub-removal-receipt')) return new Response(null, { status: 401 });
    const proof = JSON.parse(new Headers(init?.headers).get('x-po-roster-proof')!);
    expect(proof.payload).toMatchObject({
      hostId: 'h1',
      enrollmentGeneration: 2,
      path: '/api/networks/hub-removal-receipt',
    });
    expect(verifyEnvelope(f.hosts[0].spki, 'po/host-request/v1', proof, now, nodeWebSecurityCrypto)).toBe(true);
    return mode === 'missing'
      ? new Response(null, { status: 401 })
      : Response.json(mode === 'verified' ? 'receipt' : 'forged');
  });
  const platform = cliFederationPlatform({
    sqlite: f.ports().sqlite,
    fetch: fetcher as typeof fetch,
    now: () => now,
    onNotice: () => finish(),
    hub: { workspaces: () => [], session: () => undefined },
    publicKey: () => f.hosts[0].spki,
    attest: (tag, fields) =>
      sign('sha256', attestationBytes(tag, fields), {
        key: f.hosts[0].privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url'),
  });
  const service = await platform.network!({
    unlink: async () => undefined,
    acceptRemovalReceipt: accepted,
    hostId: 'h1',
    databaseFile: f.ports().databaseFile,
    verify: async () => undefined,
    state: () => ({
      hostId: 'h1',
      publicKey: f.hosts[0].spki,
      owner: f.person,
      ownerNetworkId: 'n',
      enrollmentGeneration: 2,
      pins: [],
      usedProofs: [],
      issuers: [{ issuer: f.person.issuer, jwks: { keys: [] }, rosterPublicKey: f.issuer.spki }],
    }),
  });
  cleanups.push(() => service.close());
  await done;
  expect(accepted).toHaveBeenCalledTimes(mode === 'verified' || mode === 'forged' ? 1 : 0);
});

it('refuses malformed owner changes, methods and unrecognized network routes before mutation', async () => {
  const f = await fixture();
  const node = await createNodeNetwork({ ...f.ports(), verifyOwnerRequest: async () => true });
  cleanups.push(() => node.close());
  await node.sync();
  expect(await node.request(new Request('https://hub/unrelated'))).toBeUndefined();
  expect((await node.request(new Request('https://hub/api/network/roster.read')))?.status).toBe(405);
  for (const input of [null, {}, { change: null, authorization: 'proof' }, { change: {}, authorization: 1 }]) {
    const response = await node.request(f.request('voters', input));
    expect(response?.status).toBe(400);
    expect(await response?.json()).toEqual({ error: 'Invalid voter change' });
  }
  expect((await node.request(f.request('voters', { change: {}, authorization: 'proof' })))?.status).toBe(403);
  for (const input of [null, {}, { lease: {}, operation: 'directory.put', input: 'invalid' }]) {
    expect((await node.request(f.request('coordinator.mutate', input)))?.status).toBe(403);
  }
  expect(node.snapshot().epoch).toBe(1);
  expect((await node.coordinator())?.candidate).toBe('h1');
});

it('returns only current verified capability manifests and supports an empty candidate catalogue', async () => {
  const f = await fixture();
  let clock = now;
  const node = await createNodeNetwork({
    ...f.ports(),
    now: () => clock,
    capabilities: async () => ({ packages: [], templates: [] }),
    signCapabilities: (payload) =>
      signEnvelope(f.hosts[0].privateKey, 'po/capabilities/v1', payload, nodeWebSecurityCrypto),
  });
  cleanups.push(() => node.close());
  await node.sync();
  expect(await node.manifest('missing')).toBeUndefined();
  expect(await node.manifest('h1')).toMatchObject({ hostId: 'h1', networkId: 'n', packages: [], templates: [] });
  expect(await node.candidates('w', f.person, [])).toEqual([]);
  clock += 600_000;
  expect(await node.manifest('h1')).toBeUndefined();
  expect(await node.candidates('w', f.person, [])).toEqual([]);
});

it('reports polling failures and drops expired roster authority without starting duplicate timers', async () => {
  const f = await fixture();
  let clock = now;
  let online = true;
  const failure = new Error('Issuer offline');
  const node = await createNodeNetwork({
    ...f.ports(),
    now: () => clock,
    fetchRoster: async () => {
      if (!online) throw failure;
      return f.signedRoster;
    },
  });
  await node.sync();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    online = false;
    clock += 600_000;
    const onError = vi.fn();
    node.startPolling(30_000, onError);
    node.startPolling(30_000, onError);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledExactlyOnceWith(failure));
    expect(node.hostKey('h1')).toBeUndefined();
    expect(await node.coordinator()).toBeUndefined();
  } finally {
    await node.close();
    vi.useRealTimers();
  }
});

it('keeps host-only discovery refusals explicit and rejects work after unlink', async () => {
  const f = await fixture();
  const node = await f.open();
  await node.sync();
  const request = (operation: string, input: unknown) => {
    const method = operation === 'capabilities' ? 'GET' : 'POST';
    const body = method === 'GET' ? undefined : JSON.stringify(input);
    const path = `/api/network/${operation}`;
    const proof = signEnvelope(
      f.hosts[0].privateKey,
      'po/host-request/v1',
      {
        networkId: 'n',
        hostId: 'h1',
        destination: 'h1',
        method,
        path,
        bodyHash: federationDigest(body ?? '', nodeWebSecurityCrypto),
        nonce: crypto.randomUUID(),
        issuedAt: now,
        expiresAt: now + 60_000,
      },
      nodeWebSecurityCrypto,
    );
    return new Request(`https://hub${path}`, { method, body, headers: { 'x-po-host-proof': JSON.stringify(proof) } });
  };
  expect((await node.request(request('capabilities', undefined)))?.status).toBe(503);
  expect((await node.request(request('directory.read', { networkId: 'other' })))?.status).toBe(404);
  expect(await (await node.request(request('configuration.genesis', { network: 'other' })))?.json()).toBeNull();
  const malformed = request('roster.read', { networkId: 'n' });
  malformed.headers.set('x-po-host-proof', '{');
  expect((await node.request(malformed))?.status).toBe(401);
  await node.unlink();
  expect((await node.request(f.request('roster.read', { networkId: 'n' })))?.status).toBe(401);
  await expect(node.apply(f.signedRoster)).rejects.toThrow('Network unlinked');
  await expect(node.sync()).rejects.toThrow('Network unlinked');
});

it('answers host enrollment generations from the verified fresh roster only', async () => {
  const f = await fixture(3);
  const hostEnvelope = (index: number, enrollmentGeneration?: number) =>
    signEnvelope(
      f.device.privateKey,
      'po/roster/v1',
      {
        hostId: `h${index + 1}`,
        networkId: 'n',
        owner: f.person,
        publicKey: f.hosts[index].spki,
        endpoints: [],
        voter: true,
        deviceKeyId: 'device',
        ...(enrollmentGeneration === undefined ? {} : { enrollmentGeneration }),
        issuedAt: now,
        expiresAt: now + 3600_000,
      },
      nodeWebSecurityCrypto,
    );
  const roster = signEnvelope(
    f.issuer.privateKey,
    'po/roster/v1',
    {
      ...f.signedRoster.payload,
      hosts: [hostEnvelope(0, 3), hostEnvelope(1, 2), hostEnvelope(2)],
    },
    nodeWebSecurityCrypto,
  );
  let clock = now;
  const synced = vi.fn();
  const platform = cliFederationPlatform({
    sqlite: f.ports().sqlite,
    fetch: (async () => Response.json(roster)) as typeof fetch,
    now: () => clock,
    onNotice: synced,
    hub: { workspaces: () => [], session: () => undefined },
    publicKey: () => f.hosts[0].spki,
    attest: (tag, fields) =>
      sign('sha256', attestationBytes(tag, fields), {
        key: f.hosts[0].privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url'),
  });
  const service = await platform.network!({
    unlink: async () => undefined,
    hostId: 'h1',
    databaseFile: f.ports().databaseFile,
    verify: async () => undefined,
    state: () => ({
      hostId: 'h1',
      publicKey: f.hosts[0].spki,
      owner: f.person,
      ownerNetworkId: 'n',
      enrollmentGeneration: 3,
      pins: [
        {
          person: f.person,
          deviceKeyId: 'device',
          publicKey: f.device.spki,
          revocationEpoch: 0,
          source: 'qr' as const,
        },
      ],
      usedProofs: [],
      issuers: [{ issuer: f.person.issuer, jwks: { keys: [] }, rosterPublicKey: f.issuer.spki }],
    }),
  });
  cleanups.push(() => service.close());
  await vi.waitFor(() => expect(service.hostEnrollmentGeneration?.('h2')).toBe(2));
  expect(service.hostEnrollmentGeneration?.('h1')).toBe(3);
  expect(service.hostEnrollmentGeneration?.('h3')).toBe(1);
  expect(service.hostEnrollmentGeneration?.('unknown')).toBeUndefined();
  clock += 24 * 3600_000;
  expect(service.hostEnrollmentGeneration?.('h2')).toBeUndefined();
});

describe('Tailcat address swap', () => {
  const ADDRESS = `tc${'B'.repeat(40)}`;
  const LOOPBACK = 'http://127.0.0.1:41234';

  async function pair(tamper: boolean) {
    const f = await fixture(2, true);
    const wire: string[] = [];
    let exchanges = 0;
    let loopbackDown = false;
    const dialed: string[] = [];
    const connected: [string, string][] = [];
    const admitted: [string, string][] = [];
    let origin: string | undefined;
    const tailcat = (index: number) => ({
      nodeKey: async () => `nodekey:${String(index + 1).repeat(64)}`,
      origin: (hostId: string) => (index === 0 && hostId === 'h2' ? origin : undefined),
      connect: async (hostId: string, address: string) => {
        connected.push([hostId, address]);
        origin = LOOPBACK;
        return true;
      },
      admit: (hostId: string, nodeKey: string) => {
        admitted.push([hostId, nodeKey]);
        return ADDRESS;
      },
      retain: () => undefined,
    });
    const services: Awaited<ReturnType<typeof createNodeNetwork>>[] = [];
    for (const index of [0, 1]) {
      const service = await createNodeNetwork({
        ...f.ports(index),
        tailcat: tailcat(index),
        signHost: (fields) =>
          sign('sha256', attestationBytes('po/host-request/v1', fields), {
            key: f.hosts[index].privateKey,
            dsaEncoding: 'ieee-p1363',
          }).toString('base64url'),
        fetch: async (input, init) => {
          const request = new Request(input, init);
          dialed.push(new URL(request.url).origin);
          if (loopbackDown && request.url.startsWith(LOOPBACK)) throw new Error('Forward gone');
          wire.push(await request.clone().text());
          const response = (await services[1].request(request)) ?? new Response(null, { status: 503 });
          if (!request.url.endsWith('/tailcat.exchange')) return response;
          exchanges += 1;
          const answer = (await response.json()) as { sealed: { data: string } };
          wire.push(JSON.stringify(answer));
          if (tamper) answer.sealed.data = `${answer.sealed.data.slice(0, -2)}AA`;
          return Response.json(answer);
        },
      });
      cleanups.push(() => service.close());
      services.push(service);
    }
    return {
      services,
      wire,
      dialed,
      connected,
      admitted,
      exchanges: () => exchanges,
      dropLoopback: () => (loopbackDown = true),
    };
  }

  it('swaps a sealed, peer-signed address, then dials the loopback forward first and falls back to https', async () => {
    const p = await pair(false);
    await p.services[1].sync();
    await p.services[0].sync();
    await vi.waitFor(() => expect(p.connected).toEqual([['h2', ADDRESS]]));
    expect(p.admitted).toEqual([['h1', `nodekey:${'1'.repeat(64)}`]]);
    // The address only ever crosses the wire sealed.
    expect(p.wire.join('\n')).not.toContain(ADDRESS);

    p.dialed.length = 0;
    const call = { method: 'GET', path: '/api/plugins/gateway/catalog' };
    await p.services[0].hostRequests.fetch('h2', call);
    expect(p.dialed[0]).toBe(LOOPBACK);
    p.dialed.length = 0;
    p.dropLoopback();
    await p.services[0].hostRequests.fetch('h2', call);
    expect(p.dialed).toEqual([LOOPBACK, 'https://gateway1.example']);
  });

  it('refuses an answer altered in transit', async () => {
    const p = await pair(true);
    await p.services[1].sync();
    await p.services[0].sync();
    await vi.waitFor(() => expect(p.exchanges()).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(p.connected).toEqual([]);
  });

  it('refuses tailcat.exchange without proof, with malformed input, or when admit or signing is unavailable', async () => {
    const f = await fixture(2, true);
    let admitAddress: string | undefined = ADDRESS;
    const makeReceiver = async (withSignHost: boolean) => {
      const receiver = await createNodeNetwork({
        ...f.ports(1),
        ...(withSignHost
          ? {
              signHost: (fields: readonly string[]) =>
                sign('sha256', attestationBytes('po/host-request/v1', fields), {
                  key: f.hosts[1].privateKey,
                  dsaEncoding: 'ieee-p1363',
                }).toString('base64url'),
            }
          : {}),
        tailcat: {
          nodeKey: async () => `nodekey:${'2'.repeat(64)}`,
          origin: () => undefined,
          connect: async () => false,
          admit: () => admitAddress,
          retain: () => undefined,
        },
      });
      cleanups.push(() => receiver.close());
      await receiver.sync();
      return receiver;
    };
    const signedRequest = (body: unknown) => {
      const raw = JSON.stringify(body);
      const payload = {
        networkId: 'n',
        hostId: 'h1',
        destination: 'h2',
        method: 'POST',
        path: '/api/network/tailcat.exchange',
        bodyHash: federationDigest(raw, nodeWebSecurityCrypto),
        nonce: crypto.randomUUID(),
        issuedAt: now,
        expiresAt: now + 60_000,
      };
      return new Request('https://hub/api/network/tailcat.exchange', {
        method: 'POST',
        body: raw,
        headers: {
          'x-po-host-proof': JSON.stringify(
            signEnvelope(f.hosts[0].privateKey, 'po/host-request/v1', payload, nodeWebSecurityCrypto),
          ),
        },
      });
    };

    const receiver = await makeReceiver(true);
    const unsigned = await receiver.request(
      new Request('https://hub/api/network/tailcat.exchange', { method: 'POST', body: '{}' }),
    );
    expect(unsigned?.status).toBe(401);

    for (const body of [
      null,
      { exchangeKey: 'A'.repeat(87) },
      { nodeKey: 'nk' },
      { nodeKey: 'nk', exchangeKey: 'bad-key' },
    ]) {
      expect((await receiver.request(signedRequest(body)))?.status).toBe(404);
    }

    admitAddress = undefined;
    expect((await receiver.request(signedRequest({ nodeKey: 'nk', exchangeKey: 'A'.repeat(87) })))?.status).toBe(404);

    admitAddress = ADDRESS;
    const unsignedReceiver = await makeReceiver(false);
    expect(
      (await unsignedReceiver.request(signedRequest({ nodeKey: 'nk', exchangeKey: 'A'.repeat(87) })))?.status,
    ).toBe(404);
  });

  it('skips tailcat exchange when there are no same-owner peers or when nodeKey is unavailable', async () => {
    const solo = await fixture(1, true);
    const soloRetained: string[][] = [];
    let soloNodeKeyCalls = 0;
    const soloService = await createNodeNetwork({
      ...solo.ports(0),
      tailcat: {
        nodeKey: async () => {
          soloNodeKeyCalls += 1;
          return `nodekey:${'1'.repeat(64)}`;
        },
        origin: () => undefined,
        connect: async () => false,
        admit: () => undefined,
        retain: (ids) => soloRetained.push([...ids]),
      },
    });
    cleanups.push(() => soloService.close());
    await soloService.sync();
    await vi.waitFor(() => expect(soloRetained.length).toBeGreaterThan(0));
    expect(soloRetained[0]).toEqual([]);
    expect(soloNodeKeyCalls).toBe(0);

    const f = await fixture(2, true);
    const retained: string[][] = [];
    let exchanges = 0;
    const service = await createNodeNetwork({
      ...f.ports(0),
      fetch: async () => {
        exchanges += 1;
        return new Response(null, { status: 503 });
      },
      tailcat: {
        nodeKey: async () => undefined,
        origin: () => undefined,
        connect: async () => false,
        admit: () => undefined,
        retain: (ids) => retained.push([...ids]),
      },
    });
    cleanups.push(() => service.close());
    await service.sync();
    await vi.waitFor(() => expect(retained.length).toBeGreaterThan(0));
    expect(retained[0]).toEqual(['h2']);
    expect(exchanges).toBe(0);
  });

  it('enforces retry/refresh cooldowns and ignores malformed or unverified exchange answers', async () => {
    const f = await fixture(2, true);
    let clock = now;
    let exchanges = 0;
    let mode: 'empty' | 'badProof' | 'valid' = 'empty';
    let connectOk = false;
    const connected: string[] = [];
    const receiver = await createNodeNetwork({
      ...f.ports(1),
      now: () => clock,
      signHost: (fields) =>
        sign('sha256', attestationBytes('po/host-request/v1', fields), {
          key: f.hosts[1].privateKey,
          dsaEncoding: 'ieee-p1363',
        }).toString('base64url'),
      tailcat: {
        nodeKey: async () => `nodekey:${'2'.repeat(64)}`,
        origin: () => undefined,
        connect: async () => false,
        admit: () => ADDRESS,
        retain: () => undefined,
      },
    });
    cleanups.push(() => receiver.close());
    await receiver.sync();

    const sender = await createNodeNetwork({
      ...f.ports(0),
      now: () => clock,
      fetchRoster: async () =>
        signEnvelope(
          f.issuer.privateKey,
          'po/roster/v1',
          { ...f.signedRoster.payload, issuedAt: clock, expiresAt: clock + 3600_000 },
          nodeWebSecurityCrypto,
        ),
      signHost: (fields) =>
        sign('sha256', attestationBytes('po/host-request/v1', fields), {
          key: f.hosts[0].privateKey,
          dsaEncoding: 'ieee-p1363',
        }).toString('base64url'),
      tailcat: {
        nodeKey: async () => `nodekey:${'1'.repeat(64)}`,
        origin: () => undefined,
        connect: async (hostId) => {
          connected.push(hostId);
          return connectOk;
        },
        admit: () => undefined,
        retain: () => undefined,
      },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const response = (await receiver.request(request)) ?? new Response(null, { status: 503 });
        if (!request.url.endsWith('/tailcat.exchange')) return response;
        exchanges += 1;
        if (mode === 'empty') return Response.json({});
        const answer = (await response.json()) as { sealed: unknown; proof: unknown };
        if (mode === 'badProof') return Response.json({ sealed: answer.sealed, proof: {} });
        return Response.json(answer);
      },
    });
    cleanups.push(() => sender.close());

    await sender.sync();
    await vi.waitFor(() => expect(exchanges).toBe(1));
    await sender.sync();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(exchanges).toBe(1);
    expect(connected).toEqual([]);

    mode = 'badProof';
    clock += 2 * 60_000;
    await sender.sync();
    await vi.waitFor(() => expect(exchanges).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(connected).toEqual([]);

    mode = 'valid';
    clock += 2 * 60_000;
    await sender.sync();
    await vi.waitFor(() => expect(connected).toEqual(['h2']));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Failed connect keeps retry cooldown (2 min), not refresh cooldown (10 min).
    connectOk = true;
    clock += 2 * 60_000;
    await sender.sync();
    await vi.waitFor(() => expect(connected).toEqual(['h2', 'h2']));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Successful connect moves to refresh cooldown (10 min).
    clock += 2 * 60_000;
    await sender.sync();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(exchanges).toBe(4);
    clock += 8 * 60_000;
    await sender.sync();
    await vi.waitFor(() => expect(exchanges).toBe(5));
  });

  it('notices swap failures, coalesces concurrent refreshes, and recovers on the next sync', async () => {
    const f = await fixture(2, true);
    const notices: string[] = [];
    let nodeKeyCalls = 0;
    let rejectFirst!: (error: Error) => void;
    const service = await createNodeNetwork({
      ...f.ports(0),
      onNotice: (message) => notices.push(message),
      tailcat: {
        nodeKey: () => {
          nodeKeyCalls += 1;
          if (nodeKeyCalls === 1) {
            return new Promise<string | undefined>((_resolve, reject) => {
              rejectFirst = reject;
            });
          }
          return Promise.resolve(undefined);
        },
        origin: () => undefined,
        connect: async () => false,
        admit: () => undefined,
        retain: () => undefined,
      },
    });
    cleanups.push(() => service.close());

    await service.sync();
    await service.sync();
    expect(nodeKeyCalls).toBe(1);
    rejectFirst(new Error('node key failed'));
    await vi.waitFor(() =>
      expect(notices).toContain('Tailcat address exchange failed. Peer connections can still use HTTPS.'),
    );
    await service.sync();
    await vi.waitFor(() => expect(nodeKeyCalls).toBe(2));
  });
});

it('discovers only same-owner group peers across authenticated hosts and fences a revoked caller', async () => {
  const f = await fixture(2, true);
  let shared = false;
  const member = (id: string, fields: Partial<HeadlessHubSession> = {}) =>
    ({ id, workspaceId: 'w', name: id, createdAt: 'today', groups: ['review'], ...fields }) as HeadlessHubSession;
  const eligible = (sessions: HeadlessHubSession[]) =>
    ownerDirectorySessions(
      {
        workspaces: () => [
          { id: 'w', root: '/w' },
          { id: 'other', root: '/other' },
        ],
        snapshot: () => sessions,
      },
      f.person,
      shared ? [{ sessionId: 'caller', share: { visibility: 'private', interact: ['guest'] } }] : [],
      createNodePlatform().hostCrypto,
    );
  const coordinator = { groups: [], sessionProvenance: 'coordinator' };
  expect(
    eligible([
      member('owner', { ...coordinator, startedBy: f.person }),
      member('unknown', coordinator),
      member('child', { ...coordinator, startedBy: f.person, parentSessionId: 'owner' }),
    ]),
  ).toMatchObject([{ sessionId: 'owner', groupIds: [expect.stringMatching(/^g[a-f0-9]{64}$/u)] }]);
  const receiver = await createNodeNetwork({
    ...f.ports(1),
    directorySessions: () =>
      eligible([
        member('same'),
        member('hidden', { groups: [] }),
        member('other-group', { groups: ['elsewhere'] }),
        member('other-workspace', { workspaceId: 'other' }),
        member('foreign', { startedBy: { ...f.person, subject: 'foreign' } }),
      ]),
  });
  cleanups.push(() => receiver.close());
  await receiver.sync();
  let replay: Request | undefined;
  let revoke = false;
  const sender = await createNodeNetwork({
    ...f.ports(),
    directorySessions: () => eligible([member('caller')]),
    signHost: (fields) =>
      sign('sha256', attestationBytes('po/host-request/v1', fields), {
        key: f.hosts[0].privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url'),
    fetch: async (url, init) => {
      const request = new Request(url, init);
      if (!new URL(request.url).pathname.endsWith('/directory.discover')) return new Response(null, { status: 404 });
      replay = request.clone();
      const response = await receiver.request(request);
      if (revoke) shared = true;
      return response ?? new Response(null, { status: 404 });
    },
  });
  cleanups.push(() => sender.close());
  await sender.sync();
  const discover = () => sender.sessionDirectory.discover('caller', new AbortController().signal);
  await expect(discover()).resolves.toEqual([{ sessionId: 'mesh/n/h2/w/same', name: 'same' }]);
  expect((await receiver.request(replay!))?.status).toBe(401);
  expect(
    (await receiver.request(f.request('directory.discover', { kind: 'sessions', workspaceId: 'w' })))?.status,
  ).toBe(401);
  revoke = true;
  await expect(discover()).resolves.toEqual([]);
  await expect(discover()).resolves.toEqual([]);
});

it('routes private hosts only through delegated discovery and rechecks the caller after a relay reply', async () => {
  const f = await fixture(2);
  const group = 'g' + '1'.repeat(64);
  const createdAt = new Date(now).toISOString();
  let visible = true;
  const delegated = vi.fn(async () => ({ sessions: [{ sessionId: 'remote', name: 'Peer' }] }));
  const node = await createNodeNetwork({
    ...f.ports(),
    directorySessions: () =>
      visible ? [{ sessionId: 'source', workspaceId: 'w', name: 'Source', groupIds: [group], createdAt }] : [],
    discoverDirectory: delegated,
  });
  cleanups.push(() => node.close());
  await node.sync();
  const discover = () => node.sessionDirectory.discover('source', new AbortController().signal);
  expect(await discover()).toEqual([{ sessionId: 'mesh/n/h2/w/remote', name: 'Peer' }]);
  expect(delegated).toHaveBeenCalledExactlyOnceWith(
    'h2',
    { sessionId: 'source', parentGeneration: now, input: { kind: 'sessions', workspaceId: 'w', groupIds: [group] } },
    expect.any(AbortSignal),
  );
  delegated.mockImplementationOnce(async () => {
    visible = false;
    return { sessions: [{ sessionId: 'remote', name: 'Peer' }] };
  });
  expect(await discover()).toEqual([]);
  expect(await discover()).toEqual([]);
  expect(delegated).toHaveBeenCalledTimes(2);
});
