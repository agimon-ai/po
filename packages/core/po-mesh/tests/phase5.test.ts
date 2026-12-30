import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import {
  FEDERATION_FRESHNESS,
  type FederationTag,
  type SignedFederationEnvelope,
  type FederationValidity,
} from '@agimon-ai/po-web-security';
import {
  federationDigest as rawFederationDigest,
  signEnvelope as rawSignEnvelope,
  verifyEnvelope as rawVerifyEnvelope,
} from '@agimon-ai/po-web-security/deviceProof';
import {
  createClientHandshake as rawCreateClientHandshake,
  createHostHandshake as rawCreateHostHandshake,
} from '@agimon-ai/po-web-security/nodeSealedChannel';
import { describe, expect, it, vi } from 'vitest';

import type { FederationRoster, FederationRosterHost, FederationRosterChange } from '../src/schemas/federation';
import { createSqliteElectionStorage } from '../src/services/durableElection.js';
import { grantVote, initialState, promiseVoterChange, type Lease } from '../src/services/election.js';
import {
  createRelayPending as rawCreateRelayPending,
  decodeRelayRpc,
  forwardNetworkFrame,
  receiveNetworkFrame,
  verifyHostProof as rawVerifyHostProof,
} from '../src/services/relay.js';
import {
  applyRoster as rawApplyRoster,
  initialRosterState,
  rosterAuthorityFresh,
  verifyRosterEnrollment as rawVerifyRosterEnrollment,
} from '../src/services/roster.js';
import { createNetworkRouter, type NetworkOperationHandlers, type NetworkOperations } from '../src/services/router.js';

const federationDigest = (value: string | Uint8Array) => rawFederationDigest(value, NodeWebSecurityCryptoLive);
const signEnvelope = <T extends FederationValidity, Tag extends FederationTag>(
  k: Parameters<typeof rawSignEnvelope<T, Tag>>[0],
  tag: Tag,
  value: T,
) => rawSignEnvelope(k, tag, value, NodeWebSecurityCryptoLive);
const verifyEnvelope = <T extends FederationValidity>(
  spki: string,
  expectedTag: FederationTag,
  envelope: SignedFederationEnvelope<T>,
  timestamp: number,
) => rawVerifyEnvelope(spki, expectedTag, envelope, timestamp, NodeWebSecurityCryptoLive);
const createClientHandshake = () => rawCreateClientHandshake(NodeWebSecurityCryptoLive);
const createHostHandshake = () => rawCreateHostHandshake(NodeWebSecurityCryptoLive);
const createRelayPending = (networkId: string, nowFn: () => number) =>
  rawCreateRelayPending(networkId, nowFn, NodeWebSecurityCryptoLive);
const verifyHostProof = (
  publicKey: string,
  value: unknown,
  expected: Parameters<typeof rawVerifyHostProof>[2],
  timestamp: number,
) => rawVerifyHostProof(publicKey, value, expected, timestamp, NodeWebSecurityCryptoLive);
const applyRoster = (
  state: Parameters<typeof rawApplyRoster>[0],
  envelope: Parameters<typeof rawApplyRoster>[1],
  trust: Parameters<typeof rawApplyRoster>[2],
  timestamp: number,
) => rawApplyRoster(state, envelope, trust, timestamp, NodeWebSecurityCryptoLive);
const verifyRosterEnrollment = (
  entry: Parameters<typeof rawVerifyRosterEnrollment>[0],
  issuerPublicKey: string,
  request: Parameters<typeof rawVerifyRosterEnrollment>[2],
  timestamp: number,
) => rawVerifyRosterEnrollment(entry, issuerPublicKey, request, timestamp, NodeWebSecurityCryptoLive);

const now = 100_000;
const time = { issuedAt: now, expiresAt: now + 3600_000 };
function keys() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { ...pair, spki: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') };
}
function fixture() {
  const issuer = keys();
  const device = keys();
  const hostKey = keys();
  const person = { issuer: 'https://issuer.example', subject: 'owner' };
  const host: FederationRosterHost = {
    ...time,
    hostId: 'h1',
    networkId: 'n',
    owner: person,
    publicKey: hostKey.spki,
    endpoints: [],
    voter: true,
    deviceKeyId: 'd1',
  };
  const roster: FederationRoster = {
    ...time,
    networkId: 'n',
    epoch: 1,
    members: [{ principal: person, role: 'owner' }],
    hosts: [signEnvelope(device.privateKey, 'po/roster/v1', host)],
    changes: [],
  };
  const trust = {
    issuerPublicKey: issuer.spki,
    pinnedDevice: (hostId: string, owner: typeof person, id: string) =>
      hostId === 'h1' && owner.issuer === person.issuer && owner.subject === person.subject && id === 'd1'
        ? device.spki
        : undefined,
  };
  const sign = (r = roster) => signEnvelope(issuer.privateKey, 'po/roster/v1', r);
  return { issuer, device, hostKey, host, roster, trust, sign };
}

describe('C6 roster admission', () => {
  it('isolates unverified hosts without conferring device ownership or blocking revocation', () => {
    const f = fixture();
    const origin = f.host.owner.issuer;
    const trust = { ...f.trust, cloud: { hostId: 'cloud', origin, issuer: origin } };
    const cloud = { ...f.host, hostId: 'cloud', endpoints: [origin], deviceKeyId: 'issuer-roster' };
    const unknown = { ...f.host, hostId: 'other', deviceKeyId: 'd2', owner: { issuer: origin, subject: 'other' } };
    const member = keys();
    const entry = signEnvelope(member.privateKey, 'po/roster/v1', unknown);
    const members = [...f.roster.members, { principal: unknown.owner, role: 'member' as const }];
    const snapshot = (host = cloud) =>
      f.sign({
        ...f.roster,
        members,
        hosts: [...f.roster.hosts, signEnvelope(f.issuer.privateKey, 'po/roster/v1', host), entry],
      });
    const initial = initialRosterState('n');
    const mixed = applyRoster(initial, snapshot(), trust, now)!;
    expect(mixed?.hosts.map((h) => h.hostId)).toEqual(['h1', 'cloud']);
    expect(mixed.hostTrust).toEqual({ h1: 'device-pinned', cloud: 'issuer-cloud', other: 'quarantined' });
    expect(
      applyRoster(initial, snapshot({ ...cloud, endpoints: ['https://wrong.example'] }), trust, now),
    ).toBeUndefined();
    expect(applyRoster(initial, snapshot({ ...cloud, hostId: 'ordinary' }), trust, now)).toBeUndefined();
    expect(applyRoster(initial, snapshot(), trust, now + 600_000)).toBeUndefined();
    const request = { networkId: 'n', epoch: 1, issuer: origin, nonce: 'single-use' };
    const evidence = signEnvelope(f.issuer.privateKey, 'po/roster/v1', {
      ...time,
      ...request,
      devices: [{ ...unknown.owner, keyId: 'd2', publicKey: member.spki }],
    });
    const memberDevice = verifyRosterEnrollment(evidence, f.issuer.spki, request, now);
    for (const mismatch of [{ nonce: 'replay' }, { epoch: 2 }, { networkId: 'other' }, { issuer: 'other' }]) {
      expect(() => verifyRosterEnrollment(evidence, f.issuer.spki, { ...request, ...mismatch }, now)).toThrow();
    }
    expect(() => verifyRosterEnrollment(evidence, f.device.spki, request, now)).toThrow();
    expect(() => verifyRosterEnrollment(evidence, f.issuer.spki, request, now + 600_000)).toThrow();
    const verified = applyRoster(initial, snapshot(), { ...trust, memberDevice }, now)!;
    expect(verified.hostTrust?.other).toBe('issuer-member');
    expect(applyRoster(initial, snapshot(), { ...trust, memberDevice: () => f.device.spki }, now)).toBeUndefined();
    const removed = applyRoster(
      mixed,
      f.sign({ ...f.roster, epoch: 2, members: members.slice(1), hosts: [entry] }),
      trust,
      now,
    )!;
    expect(removed.hosts).toEqual([]);
    expect(removed.tombstones).toEqual(['h1', 'cloud']);
  });
  it('verifies issuer and pinned device, refuses rollback and forged entries', () => {
    const f = fixture();
    const initial = initialRosterState('n');
    const state = applyRoster(initial, f.sign(), f.trust, now)!;
    expect(state.hosts.map((h) => h.hostId)).toEqual(['h1']);
    expect(applyRoster(state, f.sign(), f.trust, now)).toBeUndefined();
    expect(applyRoster(initial, { ...f.sign(), signature: 'forged' }, f.trust, now)).toBeUndefined();
    const forged = { ...f.roster, hosts: [signEnvelope(keys().privateKey, 'po/roster/v1', f.host)] };
    expect(applyRoster(initial, f.sign(forged), f.trust, now)).toBeUndefined();
    expect(initial.epoch).toBe(0);
  });
  it('allows a member to evict only their own host with its locally pinned device', () => {
    const f = fixture();
    const member = { ...f.host.owner, subject: 'member' };
    const device = keys();
    const ownHost = { ...f.host, hostId: 'member-host', owner: member, deviceKeyId: 'member-device' };
    const roster: FederationRoster = {
      ...f.roster,
      members: [...f.roster.members, { principal: member, role: 'member' }],
      hosts: [...f.roster.hosts, signEnvelope(device.privateKey, 'po/roster/v1', ownHost)],
    };
    const trust = {
      ...f.trust,
      pinnedDevice: (hostId: string, person: typeof member, id: string) =>
        hostId === ownHost.hostId &&
        person.issuer === member.issuer &&
        person.subject === member.subject &&
        id === 'member-device'
          ? device.spki
          : f.trust.pinnedDevice(hostId, person, id),
    };
    const state = applyRoster(initialRosterState('n'), f.sign(roster), trust, now)!;
    const payload: FederationRosterChange = {
      ...time,
      networkId: 'n',
      hostId: ownHost.hostId,
      signerKeyId: 'member-device',
      epoch: 2,
      change: { kind: 'evict' },
    };
    const eviction = signEnvelope(device.privateKey, 'po/roster/v1', payload);
    const next = { ...roster, epoch: 2, hosts: f.roster.hosts, changes: [eviction] };
    expect(
      applyRoster(state, f.sign({ ...next, changes: [{ ...eviction, signature: 'forged' }] }), trust, now),
    ).toBeUndefined();
    expect(
      applyRoster(
        state,
        f.sign({
          ...next,
          hosts: [roster.hosts[1]],
          changes: [signEnvelope(device.privateKey, 'po/roster/v1', { ...payload, hostId: f.host.hostId })],
        }),
        trust,
        now,
      ),
    ).toBeUndefined();
    expect(
      applyRoster(
        state,
        f.sign({
          ...roster,
          epoch: 2,
          hosts: [roster.hosts[0], signEnvelope(device.privateKey, 'po/roster/v1', { ...ownHost, voter: false })],
          changes: [
            signEnvelope(device.privateKey, 'po/roster/v1', { ...payload, change: { kind: 'voter', voter: false } }),
          ],
        }),
        trust,
        now,
      ),
    ).toBeUndefined();
    const removed = applyRoster(state, f.sign(next), trust, now)!;
    expect(removed?.tombstones).toEqual([ownHost.hostId]);
    expect(removed?.hosts).toEqual([f.host]);
    expect(applyRoster(removed, f.sign({ ...roster, epoch: 3 }), trust, now)).toBeUndefined();
  });
  it('fences removed enrollment generations while allowing a fresh enrollment under the stable host ID', () => {
    const f = fixture();
    const first = applyRoster(initialRosterState('n'), f.sign(), f.trust, now)!;
    const eviction = signEnvelope(f.device.privateKey, 'po/roster/v1', {
      ...time,
      networkId: 'n',
      hostId: 'h1',
      epoch: 2,
      signerKeyId: 'd1',
      change: { kind: 'evict' as const },
    });
    const removed = applyRoster(
      first,
      f.sign({ ...f.roster, epoch: 2, hosts: [], changes: [eviction] }),
      f.trust,
      now,
    )!;
    const enroll = (generation: number) =>
      f.sign({
        ...f.roster,
        epoch: 3,
        hosts: [signEnvelope(f.device.privateKey, 'po/roster/v1', { ...f.host, enrollmentGeneration: generation })],
        changes: [eviction],
      });
    for (const generation of [0, -1, 1, 1.5, Number.MAX_SAFE_INTEGER + 1])
      expect(applyRoster(removed, enroll(generation), f.trust, now)).toBeUndefined();
    const fresh = applyRoster(removed, enroll(2), f.trust, now)!;
    expect(fresh?.hosts[0]).toMatchObject({ hostId: 'h1', enrollmentGeneration: 2 });
    expect(fresh?.tombstones).toEqual([]);
    expect(applyRoster(fresh, f.sign({ ...f.roster, epoch: 4 }), f.trust, now)).toBeUndefined();
    const caughtUp = applyRoster(first, enroll(2), f.trust, now)!;
    expect(caughtUp?.hosts[0].hostId).toBe('h1');
    expect(caughtUp?.rekeyedHostIds).toEqual(['h1']);
  });
  it('reports only changed existing host keys for channel invalidation', () => {
    const f = fixture();
    const state = applyRoster(initialRosterState('n'), f.sign(), f.trust, now)!;
    expect(state.rekeyedHostIds).toEqual([]);
    const newHost = { ...f.host, publicKey: keys().spki };
    const rotated = applyRoster(
      state,
      f.sign({
        ...f.roster,
        epoch: 2,
        hosts: [signEnvelope(f.device.privateKey, 'po/roster/v1', newHost)],
      }),
      f.trust,
      now,
    )!;
    expect(rotated.rekeyedHostIds).toEqual(['h1']);
    expect(state.hosts[0].publicKey).toBe(f.host.publicKey);
    expect(
      applyRoster(
        rotated,
        f.sign({
          ...f.roster,
          epoch: 3,
          hosts: [signEnvelope(f.device.privateKey, 'po/roster/v1', newHost)],
        }),
        f.trust,
        now,
      )?.rekeyedHostIds,
    ).toEqual([]);
  });
  it('permanently fences a deleted organization even across later issuer epochs', () => {
    const f = fixture();
    const state = applyRoster(initialRosterState('n'), f.sign(), f.trust, now)!;
    const deleted = { ...f.roster, epoch: 2, deletedAt: now, members: [], hosts: [] };
    const removed = applyRoster(state, f.sign(deleted), f.trust, now)!;
    expect(removed.deletedAt).toBe(now);
    expect(removed.hosts).toEqual([]);
    expect(removed.tombstones).toEqual(['h1']);
    expect(applyRoster(removed, f.sign({ ...f.roster, epoch: 3 }), f.trust, now)).toBeUndefined();
    expect(applyRoster(removed, f.sign({ ...deleted, epoch: 3, deletedAt: now + 1 }), f.trust, now)).toBeUndefined();
    expect(applyRoster(removed, f.sign({ ...deleted, epoch: 3 }), f.trust, now)?.deletedAt).toBe(now);
    expect(applyRoster(state, f.sign({ ...f.roster, epoch: 2, deletedAt: now }), f.trust, now)).toBeUndefined();
  });
  it('bounds roster authority by successful sync, refusing missing and invalid clock state', () => {
    const syncedAt = now;
    const deadline = syncedAt + FEDERATION_FRESHNESS.roster;
    expect(rosterAuthorityFresh(syncedAt, deadline - 1)).toBe(true);
    expect(rosterAuthorityFresh(syncedAt, deadline)).toBe(false);
    expect(rosterAuthorityFresh(syncedAt, deadline + 1)).toBe(false);
    expect(rosterAuthorityFresh(now + FEDERATION_FRESHNESS.clockSkew, now)).toBe(true);
    expect(rosterAuthorityFresh(now + FEDERATION_FRESHNESS.clockSkew + 1, now)).toBe(false);
    for (const invalid of [undefined, -1, Number.NaN, Infinity, 1.5])
      expect(rosterAuthorityFresh(invalid, now)).toBe(false);
    for (const invalid of [-1, Number.NaN, Infinity, 1.5]) expect(rosterAuthorityFresh(syncedAt, invalid)).toBe(false);
  });
  it('drops removed persons hosts and permanently tombstones their IDs', () => {
    const f = fixture();
    const state = applyRoster(initialRosterState('n'), f.sign(), f.trust, now)!;
    const removed = applyRoster(state, f.sign({ ...f.roster, epoch: 2, members: [] }), f.trust, now)!;
    expect(removed.hosts).toEqual([]);
    expect(removed.tombstones).toEqual(['h1']);
    expect(applyRoster(removed, f.sign({ ...f.roster, epoch: 3 }), f.trust, now)).toBeUndefined();
  });
  it('requires owner-signed voter changes and eviction, and exposes signed term churn', () => {
    const f = fixture();
    let state = applyRoster(initialRosterState('n'), f.sign(), f.trust, now)!;
    const nonvoter = signEnvelope(f.device.privateKey, 'po/roster/v1', { ...f.host, voter: false });
    expect(applyRoster(state, f.sign({ ...f.roster, epoch: 2, hosts: [nonvoter] }), f.trust, now)).toBeUndefined();
    const change = (
      epoch: number,
      content: FederationRosterChange['change'],
      key = f.device.privateKey,
      signerKeyId = 'd1',
    ) =>
      signEnvelope(key, 'po/roster/v1', { ...time, networkId: 'n', hostId: 'h1', epoch, signerKeyId, change: content });
    for (let epoch = 2; epoch <= 4; epoch++) {
      state = applyRoster(
        state,
        f.sign({
          ...f.roster,
          epoch,
          changes: [change(epoch, { kind: 'term', term: epoch }, f.hostKey.privateKey, 'h1')],
        }),
        f.trust,
        now,
      )!;
    }
    expect(state.termChurnCount).toBe(3);
    expect(state.termChurn).toBe(true);
    state = applyRoster(
      state,
      f.sign({ ...f.roster, epoch: 5, hosts: [nonvoter], changes: [change(5, { kind: 'voter', voter: false })] }),
      f.trust,
      now,
    )!;
    expect(state.hosts[0].voter).toBe(false);
    expect(applyRoster(state, f.sign({ ...f.roster, epoch: 6, hosts: [] }), f.trust, now)).toBeUndefined();
    const evicted = applyRoster(
      state,
      f.sign({ ...f.roster, epoch: 6, hosts: [], changes: [change(6, { kind: 'evict' })] }),
      f.trust,
      now,
    )!;
    expect(evicted.tombstones).toEqual(['h1']);
  });
});

describe('durable receiver fencing through injected po/sqlite', () => {
  it('rolls back fence and effect together, persists votes/promises across reopen, rejects stale leader', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'po-network-'));
    const file = join(directory, 'voter.sqlite');
    const sqlite = createNodePlatform().sqlite;
    let database = await sqlite.open(file, BACKGROUND_CONTEXT);
    const seed = () => initialState({ network: 'n', epoch: 1, owner: 'owner', voters: ['h1'] });
    const timing = { maxLeaseMs: 100, maxClockSkewMs: 0 };
    const lease = (term: number): Lease => {
      const proposal = { network: 'n', epoch: 1, term, candidate: 'h1', priority: 0, issuedAt: 100, expiresAt: 200 };
      return { ...proposal, votes: [{ ...proposal, voter: 'h1', signature: 'verified-at-boundary' }] };
    };
    try {
      await database.exec('CREATE TABLE effects (value INTEGER)');
      let storage = await createSqliteElectionStorage(database, seed);
      await storage.transact('n', (state) => grantVote(state, 'h1', lease(1), 100, timing));
      await storage.mutate(
        'n',
        lease(1),
        100,
        timing,
        () => true,
        async (tx) => {
          await tx.run('INSERT INTO effects VALUES (1)');
        },
      );
      await expect(
        storage.mutate(
          'n',
          lease(2),
          100,
          timing,
          () => true,
          async (tx) => {
            await tx.run('INSERT INTO effects VALUES (2)');
            throw new Error('effect failed');
          },
        ),
      ).rejects.toThrow('effect failed');
      expect(await database.get('SELECT * FROM effects')).toEqual({ value: 1 });
      expect(await storage.transact('n', (state) => ({ state, result: state.votedFor }))).toBe('h1');
      expect(await storage.transact('n', (state) => ({ state, result: state.fence }))).toEqual({
        epoch: 1,
        term: 1,
        candidate: 'h1',
      });
      await storage.mutate(
        'n',
        lease(2),
        100,
        timing,
        () => true,
        async (tx) => {
          await tx.run('INSERT INTO effects VALUES (2)');
        },
      );
      await storage.transact('n', (state) => promiseVoterChange(state, 'h1', 'n', 2, { term: 3, proposer: 'h1' }));
      await database.close();
      database = await sqlite.open(file, BACKGROUND_CONTEXT);
      storage = await createSqliteElectionStorage(database, seed);
      const restored = await storage.transact('n', (state) => ({ state, result: state }));
      expect(restored.term).toBe(2);
      expect(restored.votedFor).toBeNull();
      expect(restored.grant?.term).toBe(1);
      expect(restored.promisedChange).toEqual({ term: 3, proposer: 'h1' });
      expect(restored.fence).toEqual({ epoch: 1, term: 2, candidate: 'h1' });
      const effect = vi.fn();
      expect(await storage.mutate('n', lease(1), 100, timing, () => true, effect)).toBe(false);
      expect(effect).not.toHaveBeenCalled();
      expect(await database.get('SELECT COUNT(*) AS count FROM effects')).toEqual({ count: 2 });
    } finally {
      await database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('ciphertext relay', () => {
  it('drop, delay, replay, stale reorder and unsigned traffic never bypass destination verification', async () => {
    const client = createClientHandshake();
    const host = createHostHandshake();
    const send = client.accept(host.publicKey)!;
    const receive = host.accept(client.publicKey)!;
    const frame = (text: string) => {
      const result = send.seal(new TextEncoder().encode(text));
      if (!result.ok) throw new Error('seal failed');
      return { destinationHostId: 'h1', sealed: result.envelope };
    };
    const signer = keys();
    const signed = JSON.stringify(
      signEnvelope(signer.privateKey, 'po/request/v1', {
        issuedAt: now,
        expiresAt: now + 60_000,
        destinationHostId: 'h1',
      }),
    );
    const dropped = frame(signed);
    expect(forwardNetworkFrame(dropped, () => false)).toBe(false);
    const delayed = frame(signed);
    const newest = frame(signed);
    let allowed = true;
    let receivedAt = now;
    const verify = async (bytes: Uint8Array) => {
      try {
        const proof = JSON.parse(new TextDecoder().decode(bytes)) as SignedFederationEnvelope<
          FederationValidity & { destinationHostId: string }
        >;
        return (
          allowed &&
          proof.payload.destinationHostId === 'h1' &&
          verifyEnvelope(signer.spki, 'po/request/v1', proof, receivedAt)
        );
      } catch {
        return false;
      }
    };
    expect(forwardNetworkFrame(newest, (hostId, value) => hostId === 'h1' && value === newest)).toBe(true);
    expect(await receiveNetworkFrame(newest, 'h1', receive, verify)).toBeDefined();
    expect(await receiveNetworkFrame(newest, 'h1', receive, verify)).toBeUndefined();
    expect(await receiveNetworkFrame(delayed, 'h1', receive, verify)).toBeUndefined();
    expect(await receiveNetworkFrame(frame('unsigned'), 'h1', receive, verify)).toBeUndefined();
    allowed = false;
    expect(await receiveNetworkFrame(frame(signed), 'h1', receive, verify)).toBeUndefined();
    allowed = true;
    const expired = frame(signed);
    receivedAt = now + 31_000;
    expect(await receiveNetworkFrame(expired, 'h1', receive, verify)).toBeUndefined();
    expect(forwardNetworkFrame({ ...newest, sealed: { ...newest.sealed, token: 'secret' } }, () => true)).toBe(false);
    expect(forwardNetworkFrame({ ...newest, plaintext: 'bad' }, () => true)).toBe(false);
    expect(
      await receiveNetworkFrame(
        { ...newest, sealed: { ...newest.sealed, c: newest.sealed.c.replace(/^./, 'X') } },
        'h1',
        receive,
        verify,
      ),
    ).toBeUndefined();
  });
});

it('only routes explicitly allowlisted, validated and authorized network operations', async () => {
  const handle = vi.fn(async () => 'ok');
  const denied = {
    validate: (_value: unknown): _value is never => false,
    authorize: async () => false,
    handle,
  };
  const handlers: NetworkOperationHandlers = {
    'roster.read': {
      validate: (value: unknown): value is NetworkOperations['roster.read'] =>
        typeof value === 'object' && value !== null && 'networkId' in value && value.networkId === 'n',
      authorize: async () => true,
      handle,
    },
    'roster.apply': denied,
    'coordinator.vote': denied,
    'coordinator.lease': {
      validate: (value: unknown): value is NetworkOperations['coordinator.lease'] =>
        typeof value === 'object' && value !== null && 'votes' in value && Array.isArray(value.votes),
      authorize: async () => true,
      handle,
    },
    'coordinator.mutate': denied,
    'configuration.promise': denied,
    'configuration.accept': denied,
    'configuration.activate': denied,
    'configuration.history': denied,
    'configuration.genesis': denied,
    'directory.publish': denied,
    'directory.read': denied,
  };
  const route = createNetworkRouter(handlers);
  await expect(route('toString', 'valid')).rejects.toThrow('Unknown');
  await expect(route('roster.read', 'bad')).rejects.toThrow('Denied');
  expect(handle).not.toHaveBeenCalled();
  expect(await route('roster.read', { networkId: 'n' })).toBe('ok');
  await expect(route('coordinator.lease', 'bad')).rejects.toThrow('Denied');
  expect(await route('coordinator.lease', { votes: [] })).toBe('ok');
});

describe('C6 retained change catch-up', () => {
  it('applies a skipped eviction epoch and safely re-verifies retained history', () => {
    const f = fixture();
    const first = applyRoster(initialRosterState('n'), f.sign(), f.trust, now)!;
    const eviction = signEnvelope(f.device.privateKey, 'po/roster/v1', {
      ...time,
      networkId: 'n',
      hostId: 'h1',
      epoch: 2,
      signerKeyId: 'd1',
      change: { kind: 'evict' as const },
    });
    const third = f.sign({ ...f.roster, epoch: 3, hosts: [], changes: [eviction] });
    const caughtUp = applyRoster(first, third, f.trust, now)!;
    expect(caughtUp.hosts).toEqual([]);
    expect(caughtUp.tombstones).toEqual(['h1']);
    expect(applyRoster(caughtUp, f.sign({ ...third.payload, epoch: 4 }), f.trust, now)?.tombstones).toEqual(['h1']);
    expect(applyRoster(initialRosterState('n'), third, f.trust, now)?.tombstones).toEqual(['h1']);
    expect(
      applyRoster(initialRosterState('n'), third, { ...f.trust, pinnedDevice: () => undefined }, now)?.tombstones,
    ).toEqual([]);
    expect(applyRoster(first, third, { ...f.trust, pinnedDevice: () => undefined }, now)).toBeUndefined();
  });
  it('does not let retained old voter changes authorize a new flag flip or duplicate changes', () => {
    const f = fixture();
    const change = signEnvelope(f.device.privateKey, 'po/roster/v1', {
      ...time,
      networkId: 'n',
      hostId: 'h1',
      epoch: 1,
      signerKeyId: 'd1',
      change: { kind: 'voter' as const, voter: false },
    });
    const first = applyRoster(initialRosterState('n'), f.sign(), f.trust, now)!;
    const nonvoter = signEnvelope(f.device.privateKey, 'po/roster/v1', { ...f.host, voter: false });
    expect(
      applyRoster(first, f.sign({ ...f.roster, epoch: 3, hosts: [nonvoter], changes: [change] }), f.trust, now),
    ).toBeUndefined();
    expect(applyRoster(first, f.sign({ ...f.roster, epoch: 3, changes: [change] }), f.trust, now)?.hosts[0].voter).toBe(
      true,
    );
    const fresh = signEnvelope(f.device.privateKey, 'po/roster/v1', { ...change.payload, epoch: 2 });
    expect(
      applyRoster(first, f.sign({ ...f.roster, epoch: 3, hosts: [nonvoter], changes: [fresh, fresh] }), f.trust, now),
    ).toBeUndefined();
    expect(
      applyRoster(first, f.sign({ ...f.roster, epoch: 3, changes: [change, change] }), f.trust, now),
    ).toBeUndefined();
  });
  it('verifies evictions with an owner pin from another live host', () => {
    const f = fixture();
    const other = signEnvelope(f.device.privateKey, 'po/roster/v1', { ...f.host, hostId: 'h2' });
    const eviction = signEnvelope(f.device.privateKey, 'po/roster/v1', {
      ...time,
      networkId: 'n',
      hostId: 'unknown-host',
      epoch: 2,
      signerKeyId: 'd1',
      change: { kind: 'evict' as const },
    });
    const applied = applyRoster(
      initialRosterState('n'),
      f.sign({ ...f.roster, epoch: 3, hosts: [other], changes: [eviction] }),
      {
        ...f.trust,
        pinnedDevice: (host, person, id) => (host === 'h2' ? f.trust.pinnedDevice('h1', person, id) : undefined),
      },
      now,
    );
    expect(applied?.tombstones).toContain('unknown-host');
    expect(applied?.hosts.map((h) => h.hostId)).toEqual(['h2']);
  });
});

it('verifies scoped host control proofs without granting plugin authority', () => {
  const host = keys();
  const expected = {
    networkId: 'n',
    hostId: 'host',
    destination: 'cloud',
    method: 'POST',
    path: '/api/network/coordinator.vote',
    bodyHash: 'digest',
  };
  const proof = signEnvelope(host.privateKey, 'po/host-request/v1', {
    ...expected,
    nonce: 'nonce-for-control-0001',
    issuedAt: now,
    expiresAt: now + 60_000,
  });
  expect(verifyHostProof(host.spki, proof, expected, now)).toBe(true);
  expect(verifyHostProof(host.spki, proof, { ...expected, bodyHash: 'tampered' }, now)).toBe(false);
  expect(verifyHostProof(host.spki, proof, { ...expected, path: '/api/workspaces/private' }, now)).toBe(false);
  expect(verifyHostProof(keys().spki, proof, expected, now)).toBe(false);
  const relay = {
    networkId: 'n',
    hostId: 'host',
    destination: 'cloud',
    method: 'RELAY',
    path: '/api/networks/n/relay',
    nonce: 'challenge-for-socket-0001',
  };
  const response = signEnvelope(host.privateKey, 'po/host-request/v1', {
    ...relay,
    issuedAt: now,
    expiresAt: now + 60_000,
  });
  expect(verifyHostProof(host.spki, response, relay, now)).toBe(true);
  expect(verifyHostProof(host.spki, response, { ...relay, nonce: 'challenge-for-socket-0002' }, now)).toBe(false);
});

it('retains authentic durable decisions after expiry but refuses future-issued and unpinned records', () => {
  const f = fixture();
  const state = applyRoster(initialRosterState('n'), f.sign(), f.trust, now)!;
  const later = now + 7200_000;
  const expiredEviction = signEnvelope(f.device.privateKey, 'po/roster/v1', {
    ...time,
    networkId: 'n',
    hostId: 'h1',
    epoch: 2,
    signerKeyId: 'd1',
    change: { kind: 'evict' as const },
  });
  const snapshot = { ...f.roster, epoch: 3, issuedAt: later, expiresAt: later + 3600_000 };
  expect(
    applyRoster(state, f.sign({ ...snapshot, hosts: [], changes: [expiredEviction] }), f.trust, later)?.tombstones,
  ).toEqual(['h1']);
  expect(applyRoster(initialRosterState('n'), f.sign(snapshot), f.trust, later)?.hosts.map((h) => h.hostId)).toEqual([
    'h1',
  ]);
  expect(
    applyRoster(initialRosterState('n'), f.sign(snapshot), { ...f.trust, pinnedDevice: () => undefined }, later),
  ).toBeUndefined();
  const future = signEnvelope(f.device.privateKey, 'po/roster/v1', {
    ...f.host,
    issuedAt: later + 30_001,
    expiresAt: later + 3600_000,
  });
  expect(
    applyRoster(initialRosterState('n'), f.sign({ ...snapshot, hosts: [future] }), f.trust, later),
  ).toBeUndefined();
  const futureEviction = signEnvelope(f.device.privateKey, 'po/roster/v1', {
    ...expiredEviction.payload,
    issuedAt: later + 30_001,
    expiresAt: later + 3600_000,
  });
  expect(
    applyRoster(state, f.sign({ ...snapshot, hosts: [], changes: [futureEviction] }), f.trust, later),
  ).toBeUndefined();
});

describe('sealed relay response correlation', () => {
  const request = { url: 'https://hub/test', method: 'POST', headers: [] };
  it('handles reordered and duplicate replies but not a mismatched digest, peer, signature or generation', async () => {
    const pending = createRelayPending('n', () => now);
    const host = keys();
    const frames: Uint8Array[] = [];
    const call = () =>
      pending.request('h', 'generation', request, new AbortController().signal, async (bytes, begin) => {
        frames.push(bytes);
        return begin();
      });
    const first = call(),
      second = call();
    function reply(
      index: number,
      body: string,
      digest = federationDigest(frames[index]),
      generation = 'generation',
      key = host.spki,
    ) {
      const requestId = decodeRelayRpc(frames[index])!.requestId;
      const response = signEnvelope(host.privateKey, 'po/host-request/v1', {
        kind: 'relay-response' as const,
        networkId: 'n',
        hostId: 'h',
        requestId,
        requestDigest: digest,
        generation,
        issuedAt: now,
        expiresAt: now + 60_000,
        status: 200,
        contentType: null,
        body,
      });
      pending.receive({ v: 1, kind: 'response', requestId, response }, 'h', 'generation', key);
    }
    reply(0, 'bad', 'wrong');
    reply(0, 'bad', undefined, 'stale');
    reply(0, 'bad', undefined, undefined, keys().spki);
    reply(1, 'second');
    reply(1, 'duplicate');
    reply(0, 'first');
    expect(await (await second).text()).toBe('second');
    expect(await (await first).text()).toBe('first');
  });
  it('bounds per-peer sends, expires dropped responses and distinguishes sent writes on disconnect', async () => {
    vi.useFakeTimers();
    try {
      const pending = createRelayPending('n', () => now);
      const call = (method: string) =>
        pending
          .request('h', 'g', { ...request, method }, new AbortController().signal, async (_, begin) => begin())
          .catch((error: Error) => error.message);
      const writes = Array.from({ length: 8 }, () => call('POST'));
      expect(await call('GET')).toBe('Relay unavailable');
      pending.close();
      expect(await Promise.all(writes)).toEqual(Array(8).fill('uncertain'));
      const read = call('GET'),
        write = call('POST');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await read).toBe('Relay unavailable');
      expect(await write).toBe('uncertain');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
