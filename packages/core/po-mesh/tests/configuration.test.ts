import { attestationBytes } from '@agimon-ai/po-web-security';
import { describe, expect, it } from 'vitest';

import {
  createConfigurationService,
  committedEpoch,
  committedVoters,
  configurationValidators,
  genesisVoters,
  genesisState,
  isVoterAuthorization,
  type ConfigurationPorts,
  type ConfigurationService,
} from '../src/services/configuration.js';
import { deserializeElectionState, serializeElectionState } from '../src/services/durableElection.js';
import {
  CHANGE_PROMISE_TAG,
  CHANGE_VOTE_TAG,
  changePromiseFields,
  changeVoteFields,
  grantVote,
  initialState,
  validLease,
  voterChangeFields,
  voteFields,
  VOTE_TAG,
  type ChangeCertificate,
  type ChangePromise,
  type ChangeVote,
  type ElectionState,
  type ElectionStorage,
  type Transition,
  type VoterAuthorization,
  type VoterChange,
} from '../src/services/election.js';

const timing = { maxLeaseMs: 100, maxClockSkewMs: 5 };
const bytes = (tag: string, fields: readonly (string | number)[]) => attestationBytes(tag, fields.map(String));
async function keyPair() {
  return crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
}
async function sign(key: CryptoKey, data: Uint8Array) {
  return Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new Uint8Array(data))).toString(
    'base64url',
  );
}
async function verify(key: JsonWebKey, data: Uint8Array, signature: string) {
  try {
    const imported = await crypto.subtle.importKey('jwk', key, { name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'verify',
    ]);
    return crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      imported,
      Buffer.from(signature, 'base64url'),
      new Uint8Array(data),
    );
  } catch {
    return false;
  }
}

async function harness(voters = ['a', 'b', 'c']) {
  const owner = await keyPair();
  const wrongDevice = await keyPair();
  const hosts = new Map<
    string,
    {
      pair: CryptoKeyPair;
      key: JsonWebKey;
      state: ElectionState;
      service: ConfigurationService;
      storage: ElectionStorage;
      ports: ConfigurationPorts;
      failSign: boolean;
      trusted: Map<string, JsonWebKey>;
    }
  >();
  const keys = new Map<string, JsonWebKey>();
  let now = 1000;
  const blocked = new Set<string>();
  const lostReplies = new Set<string>();
  for (const id of ['a', 'b', 'c', 'd', 'e']) {
    const pair = await keyPair();
    const key = await crypto.subtle.exportKey('jwk', pair.publicKey);
    keys.set(id, key);
    const host = {
      pair,
      key,
      state: initialState({ network: 'n', epoch: 1, owner: 'issuer|subject', voters }),
      service: null as unknown as ConfigurationService,
      storage: null as unknown as ElectionStorage,
      ports: null as unknown as ConfigurationPorts,
      failSign: false,
      trusted: keys,
    };
    let tail: Promise<unknown> = Promise.resolve();
    host.storage = {
      transact<T>(_network: string, update: (state: ElectionState) => Transition<T>): Promise<T> {
        const run = tail.then(() => {
          const next = update(deserializeElectionState(serializeElectionState(host.state)));
          host.state = deserializeElectionState(serializeElectionState(next.state));
          return next.result;
        });
        tail = run.catch(() => {});
        return run;
      },
    };
    host.ports = {
      network: 'n',
      hostId: id,
      storage: host.storage,
      timing,
      now: () => now,
      trustedKey: (target) => host.trusted.get(target) ?? null,
      async sign(tag, fields) {
        if (host.failSign) throw new Error('Crash after commit before reply');
        // No uncommitted promise/accept is allowed to escape.
        expect(host.state.promisedChange).not.toBeNull();
        return sign(host.pair.privateKey, attestationBytes(tag, fields));
      },
      verify: (key, _tag, data, signature) => verify(key, data, signature),
      verifyOwner: async (change, authorization) =>
        verify(
          await crypto.subtle.exportKey('jwk', owner.publicKey),
          bytes('po/roster/v1', voterChangeFields(change)),
          authorization,
        ),
      async send(target, operation, input) {
        if (blocked.has(`${id}:${target}`)) throw new Error('Partition');
        const destination = hosts.get(target)!;
        let result: unknown;
        switch (operation) {
          case 'configuration.promise':
            result = await destination.service.promise(input as Parameters<ConfigurationService['promise']>[0]);
            break;
          case 'configuration.accept':
            result = await destination.service.accept(input as Parameters<ConfigurationService['accept']>[0]);
            break;
          case 'configuration.activate':
            result = await destination.service.activate(input as ChangeCertificate);
            break;
          case 'configuration.history':
            result = await destination.service.history(input as Parameters<ConfigurationService['history']>[0]);
            break;
        }
        if (lostReplies.has(`${id}:${target}:${operation}`)) throw new Error('Lost reply');
        return result;
      },
    };
    host.service = createConfigurationService(host.ports);
    hosts.set(id, host);
  }
  async function authorize(
    kind: 'add' | 'evict',
    target: string,
    epoch = 2,
    signer = owner.privateKey,
  ): Promise<VoterAuthorization> {
    const value: VoterAuthorization =
      kind === 'add'
        ? { kind, network: 'n', epoch, added: target, addedKey: JSON.stringify(keys.get(target)), signature: '' }
        : { kind, network: 'n', epoch, removed: target, signature: '' };
    value.signature = await sign(signer, bytes('po/roster/v1', voterChangeFields(value)));
    return value;
  }
  return {
    hosts,
    keys,
    owner,
    wrongDevice,
    blocked,
    lostReplies,
    authorize,
    time: () => now,
    setTime: (value: number) => {
      now = value;
    },
    restart(id: string) {
      const host = hosts.get(id)!;
      host.failSign = false;
      host.service = createConfigurationService(host.ports);
    },
    async activate(certificate: ChangeCertificate) {
      now = certificate.activateAt + timing.maxClockSkewMs;
      await hosts.get('a')!.service.tick();
    },
  };
}

describe('portable configuration protocol with real P-256 proofs', () => {
  it('commits using OLD majority, drains leases, lets the new voter campaign and rejects stale leases', async () => {
    const h = await harness();
    const a = h.hosts.get('a')!;
    const proposal = {
      network: 'n',
      epoch: 1,
      term: 1,
      candidate: 'a',
      priority: 0,
      issuedAt: h.time(),
      expiresAt: h.time() + 100,
    };
    const oldVotes = await Promise.all(
      ['a', 'b'].map(async (voter) => ({
        ...proposal,
        voter,
        signature: await sign(h.hosts.get(voter)!.pair.privateKey, bytes(VOTE_TAG, voteFields({ ...proposal, voter }))),
      })),
    );
    const cert = await a.service.propose(await h.authorize('add', 'd'));
    expect(cert).not.toBeNull();
    expect(committedVoters(a.state)).toEqual(['a', 'b', 'c']);
    expect(
      await h.hosts.get('d')!.service.promise({ network: 'n', epoch: 2, ballot: { term: 5, proposer: 'a' } }),
    ).toBeNull();
    expect(await a.service.activate(cert!)).toBe(false);
    await h.activate(cert!);
    expect(committedEpoch(a.state)).toBe(2);
    expect(committedVoters(a.state)).toEqual(['a', 'b', 'c', 'd']);
    const d = h.hosts.get('d')!;
    expect(
      grantVote(
        d.state,
        'd',
        { ...proposal, epoch: 2, term: 2, candidate: 'd', issuedAt: h.time(), expiresAt: h.time() + 100 },
        h.time(),
        timing,
      ).result,
    ).not.toBeNull();
    expect(validLease(a.state, { ...proposal, votes: oldVotes }, h.time(), timing, () => true)).toBe(false);
    expect(a.state.configurationKeys?.[1].d).toBeUndefined();
    expect(a.state.configurationKeys?.[2].d).toEqual(h.keys.get('d'));
  });

  it('refuses forged owner, wrong owner device, foreign network and operation substitution', async () => {
    const h = await harness();
    const a = h.hosts.get('a')!;
    const good = await h.authorize('add', 'd');
    expect(await a.service.propose({ ...good, signature: 'forged' })).toBeNull();
    expect(await a.service.propose(await h.authorize('add', 'd', 2, h.wrongDevice.privateKey))).toBeNull();
    expect(await a.service.propose({ ...good, network: 'foreign' })).toBeNull();
    expect(
      await a.service.propose({ kind: 'evict', network: 'n', epoch: 2, removed: 'b', signature: good.signature }),
    ).toBeNull();
    expect(a.state.promisedChange).toBeNull();
  });

  it('requires a trusted target and the owner-bound target key, using canonical public members', async () => {
    const h = await harness();
    const good = await h.authorize('add', 'd');
    for (const host of h.hosts.values()) host.trusted = new Map([...h.keys].filter(([id]) => id !== 'd'));
    expect(await h.hosts.get('a')!.service.propose(good)).toBeNull();
    for (const host of h.hosts.values()) host.trusted = h.keys;
    const wrong = { ...good, addedKey: JSON.stringify(h.keys.get('e')) } as VoterAuthorization;
    wrong.signature = await sign(h.owner.privateKey, bytes('po/roster/v1', voterChangeFields(wrong)));
    expect(await h.hosts.get('a')!.service.propose(wrong)).toBeNull();
    // Metadata and JSON member order do not change the target's public key identity.
    const reordered = {
      ...good,
      addedKey: JSON.stringify({ y: h.keys.get('d')!.y, x: h.keys.get('d')!.x, crv: 'P-256', kty: 'EC' }),
    } as VoterAuthorization;
    reordered.signature = await sign(h.owner.privateKey, bytes('po/roster/v1', voterChangeFields(reordered)));
    expect(await h.hosts.get('a')!.service.propose(reordered)).not.toBeNull();
  });

  it('never counts a new voter early and preserves accepted values across partitions and lost replies', async () => {
    const h = await harness();
    h.blocked.add('a:b');
    h.blocked.add('a:c');
    expect(await h.hosts.get('a')!.service.propose(await h.authorize('add', 'd'))).toBeNull();
    expect(h.hosts.get('a')!.state.pendingChange).toBeNull();
    h.blocked.clear();
    h.lostReplies.add('a:b:configuration.accept');
    h.lostReplies.add('a:c:configuration.accept');
    expect(await h.hosts.get('a')!.service.propose(await h.authorize('add', 'd'))).toBeNull();
    const durable = h.hosts.get('b')!.state.pendingChange!;
    expect(durable.change.kind).toBe('add');
    h.restart('a');
    h.lostReplies.clear();
    const cert = await h.hosts.get('a')!.service.propose(await h.authorize('evict', 'c'));
    expect(cert!.change.kind).toBe('add');
    expect(cert!.ballot.term).toBeGreaterThan(durable.ballot.term);
    await h.activate(cert!);
    expect(committedVoters(h.hosts.get('a')!.state)).toContain('d');
  });

  it('crashes after durable accept before signing and recovers without clearing acceptance', async () => {
    const h = await harness();
    const a = h.hosts.get('a')!;
    const ballot = { term: 1, proposer: 'a' };
    const promises = (
      await Promise.all(['a', 'b'].map((id) => h.hosts.get(id)!.service.promise({ network: 'n', epoch: 2, ballot })))
    ).filter((p): p is ChangePromise => p !== null);
    const change: VoterChange = { ballot, change: await h.authorize('add', 'd'), activateAt: 2000 };
    a.failSign = true;
    await expect(a.service.accept({ change, promises })).rejects.toThrow('Crash');
    expect(a.state.pendingChange).toEqual(change);
    h.setTime(3000);
    h.restart('a');
    expect(a.state.pendingChange).toEqual(change);
    const cert = await a.service.propose(await h.authorize('evict', 'c'));
    expect(cert!.change).toEqual(change.change);
    expect(cert!.activateAt).toBeGreaterThan(change.activateAt);
  });

  it('serializes concurrent add and evict into a single chosen slot', async () => {
    const h = await harness();
    const [add, evict] = await Promise.all([h.authorize('add', 'd'), h.authorize('evict', 'c')]);
    await Promise.all([h.hosts.get('a')!.service.propose(add), h.hosts.get('b')!.service.propose(evict)]);
    const cert = await h.hosts.get('a')!.service.propose(add);
    expect(cert).not.toBeNull();
    await h.activate(cert!);
    const sets = new Set(['a', 'b', 'c'].map((id) => JSON.stringify(committedVoters(h.hosts.get(id)!.state))));
    expect(sets.size).toBe(1);
    expect(h.hosts.get('a')!.state.committedChanges).toHaveLength(1);
  });

  it('catches a non-voter up consecutively and verifies history with each OLD epoch pin after C6 key rotation', async () => {
    const h = await harness();
    h.blocked.add('a:e');
    const first = await h.hosts.get('a')!.service.propose(await h.authorize('add', 'd'));
    await h.activate(first!);
    const second = await h.hosts.get('a')!.service.propose(await h.authorize('evict', 'c', 3));
    await h.activate(second!);
    const rotated = await crypto.subtle.exportKey('jwk', (await keyPair()).publicKey);
    h.keys.set('a', rotated);
    h.keys.set('b', rotated);
    h.keys.set('c', rotated);
    // The lagging trusted snapshot is pinned before rotation, not seeded from enlarged C6 flags.
    const e = h.hosts.get('e')!;
    e.state.configurationKeys = { 1: structuredClone(h.hosts.get('a')!.state.configurationKeys![1]) };
    e.state.configurationEarliestEpoch = 1;
    expect(committedEpoch(e.state)).toBe(1);
    expect(await e.service.promise({ network: 'n', epoch: 2, ballot: { term: 10, proposer: 'a' } })).toBeNull();
    expect(await e.service.catchUp('a')).toBe(true);
    expect(committedEpoch(e.state)).toBe(3);
    expect(committedVoters(e.state)).toEqual(['a', 'b', 'd']);
    expect(e.state.configurationKeys![2].a).not.toEqual(rotated);
    expect(e.state.committedChanges).toHaveLength(2);
  });

  it('pins legacy current epoch atomically once, refuses missing trust, and truncates unverifiable history', async () => {
    const h = await harness();
    const a = h.hosts.get('a')!;
    a.trusted = new Map();
    await expect(a.service.history({ network: 'n', afterEpoch: 0 })).rejects.toThrow('Missing trusted');
    expect(a.state.configurationKeys).toBeUndefined();
    a.trusted = h.keys;
    expect(await a.service.history({ network: 'n', afterEpoch: 0 })).toEqual([]);
    expect(a.state.configurationEarliestEpoch).toBe(1);
    const pinned = structuredClone(a.state.configurationKeys);
    a.trusted = new Map();
    expect(await a.service.history({ network: 'n', afterEpoch: 0 })).toEqual([]);
    expect(a.state.configurationKeys).toEqual(pinned);
    const certificate = await h.hosts.get('b')!.service.propose(await h.authorize('evict', 'c'));
    h.setTime(certificate!.activateAt + 5);
    expect(await a.service.activate(certificate!)).toBe(true);
    a.trusted = h.keys;
    delete a.state.configurationKeys;
    delete a.state.configurationEarliestEpoch;
    expect(await a.service.history({ network: 'n', afterEpoch: 0 })).toEqual([]);
    expect(a.state.configurationEarliestEpoch).toBe(2);
  });

  it('rejects forged nested proofs, duplicate voters and new-voter votes', async () => {
    const h = await harness();
    const a = h.hosts.get('a')!;
    const cert = (await a.service.propose(await h.authorize('add', 'd')))!;
    h.setTime(cert.activateAt + 5);
    expect(await a.service.activate({ ...cert, votes: [cert.votes[0], cert.votes[0]] })).toBe(false);
    expect(await a.service.activate({ ...cert, votes: cert.votes.map((v) => ({ ...v, signature: 'bad' })) })).toBe(
      false,
    );
    const dVote: ChangeVote = { ...cert, voter: 'd', signature: '' };
    dVote.signature = await sign(h.hosts.get('d')!.pair.privateKey, bytes(CHANGE_VOTE_TAG, changeVoteFields(dVote)));
    expect(await a.service.activate({ ...cert, votes: [cert.votes[0], dVote] })).toBe(false);
    const ballot = { term: 10, proposer: 'a' };
    const proof = (await a.service.promise({ network: 'n', epoch: 2, ballot }))!;
    const fake: ChangePromise = { ...proof, accepted: { ...cert, activateAt: NaN } };
    expect(await a.service.accept({ change: { ...cert, ballot }, promises: [fake] })).toBeNull();
    const forged = { ...proof, signature: 'bad' };
    expect(await a.service.accept({ change: { ...cert, ballot }, promises: [proof, forged] })).toBeNull();
    expect(await h.hosts.get('d')!.service.accept({ change: cert, promises: [proof] })).toBeNull();
  });

  it('validates every nested boundary without entering storage', async () => {
    const h = await harness();
    const a = h.hosts.get('a')!;
    const auth = await h.authorize('add', 'd');
    expect(isVoterAuthorization({ ...auth, removed: 'b' })).toBe(false);
    expect(isVoterAuthorization({ ...auth, addedKey: '{bad' })).toBe(false);
    expect(
      configurationValidators['configuration.promise']({
        network: 'n',
        epoch: 2,
        ballot: { term: Infinity, proposer: 'a' },
      }),
    ).toBe(false);
    expect(configurationValidators['configuration.history']({ network: 'n', afterEpoch: -1 })).toBe(false);
    for (const value of [
      null,
      {},
      { ballot: { term: 1, proposer: 'a' }, change: auth, activateAt: 2000, votes: [null] },
    ]) {
      expect(configurationValidators['configuration.activate'](value)).toBe(false);
      expect(await a.service.activate(value as unknown as ChangeCertificate)).toBe(false);
    }
    expect(a.state.configurationKeys).toBeUndefined();
  });

  it('recovers a durably recorded proposer certificate after restart and survives codecs', async () => {
    const h = await harness();
    const a = h.hosts.get('a')!;
    const cert = await a.service.propose(await h.authorize('add', 'd'));
    expect(a.state.configurationCertificate).toEqual(cert);
    h.restart('a');
    await h.activate(cert!);
    expect(a.state.configurationCertificate).toBeNull();
    expect(a.state.configurationBallotTerm).toBe(1);
    expect(a.state.committedChanges[0]).toEqual(cert);
  });

  it('refuses certificates whose bound added key was substituted after the owner signature', async () => {
    const h = await harness();
    const a = h.hosts.get('a')!;
    const cert = (await a.service.propose(await h.authorize('add', 'd')))!;
    h.setTime(cert.activateAt + 5);
    const change = { ...cert.change, addedKey: JSON.stringify(h.keys.get('e')) } as VoterAuthorization;
    expect(await a.service.activate({ ...cert, change })).toBe(false);
    expect(voterChangeFields(change)).not.toEqual(voterChangeFields(cert.change));
    expect(
      bytes(
        CHANGE_PROMISE_TAG,
        changePromiseFields({ network: 'n', epoch: 2, ballot: cert.ballot, voter: 'a', accepted: cert }),
      ),
    ).toBeInstanceOf(Uint8Array);
  });

  it.each(['node', 'cloud'])(
    'replays %s-first history from the original anchor and preserves votes on restart',
    async (first) => {
      const h = await harness(['a']);
      const a = h.hosts.get('a')!;
      const late = h.hosts.get('d')!;
      h.blocked.add('a:d');
      await h.activate((await a.service.propose(await h.authorize('add', 'd')))!);
      const original = { hostId: 'a', publicKey: first, enrollmentGeneration: 1 };
      const snapshot = {
        networkId: 'n',
        epoch: 4,
        genesis: { ...original, epoch: 1 },
        members: [{ role: 'owner', principal: { subject: 'issuer|subject' } }],
        changes: [],
        hosts: [{ payload: { ...original, voter: false } }, { payload: { hostId: 'd', voter: true } }],
      } as unknown as Parameters<typeof genesisVoters>[0];
      expect(genesisVoters(snapshot)).toEqual(['a']);
      const decode = (key: string) => (key === first ? h.keys.get('a')! : null);
      expect(genesisState(snapshot, [], decode)).toBeNull();
      expect(genesisState(snapshot, [{ ...original, enrollmentGeneration: 2 }], decode)).toBeNull();
      expect(genesisState(snapshot, [{ ...original, publicKey: 'other' }], decode)).toBeNull();
      late.state = genesisState(snapshot, [original], decode)!;
      expect(late.state.roster.epoch).toBe(1);
      late.trusted = new Map();
      expect(await late.service.catchUp('a')).toBe(true);
      expect(late.state.roster).toEqual(a.state.roster);
      late.state.term = 17;
      late.state.votedFor = 'd';
      const durable = structuredClone(late.state);
      h.restart('d');
      expect(await late.service.catchUp('a')).toBe(true);
      expect(late.state).toEqual(durable);
    },
  );

  it('converges on one issuer anchor despite simultaneous enrollments and different C6 pin subsets', async () => {
    const h = await harness(['a']);
    const original = { hostId: 'a', publicKey: 'node', enrollmentGeneration: 1 };
    const cloud = { hostId: 'd', publicKey: 'cloud', enrollmentGeneration: 1 };
    const snapshot = {
      networkId: 'n',
      epoch: 3,
      genesis: { ...original, epoch: 2 },
      members: [{ role: 'owner', principal: { subject: 'issuer|subject' } }],
      hosts: [cloud, original].map((host) => ({ payload: { ...host, voter: true } })),
      changes: [],
    } as unknown as Parameters<typeof genesisVoters>[0];
    const decode = (key: string) => h.keys.get(key === 'node' ? 'a' : 'd')!;
    const nodeState = genesisState(snapshot, [original], decode);
    expect(nodeState?.roster).toMatchObject({ epoch: 2, voters: ['a'] });
    expect(genesisState(snapshot, [cloud, original], decode)).toEqual(nodeState);
    expect(genesisState(snapshot, [cloud], decode)).toBeNull();
  });

  it('does not report successful replay across a truncated legacy history', async () => {
    const h = await harness(['a']);
    const a = h.hosts.get('a')!;
    await h.activate((await a.service.propose(await h.authorize('add', 'd')))!);
    delete a.state.configurationKeys;
    delete a.state.configurationEarliestEpoch;
    await expect(h.hosts.get('e')!.service.catchUp('a')).rejects.toThrow('Configuration history unavailable');
  });

  it('derives genesis voters only from the initial roster without issuer metadata', () => {
    const host = (hostId: string, voter: boolean) => ({ payload: { hostId, voter } });
    const roster = (epoch: number, hosts: ReturnType<typeof host>[], changes: unknown[] = []) =>
      ({ epoch, hosts, changes }) as unknown as Parameters<typeof genesisVoters>[0];
    expect(genesisVoters(roster(1, [host('a', true), host('b', true), host('c', false)]))).toEqual(['a', 'b']);
    expect(genesisVoters(roster(4, [host('a', true)]))).toBeNull();
    expect(genesisVoters(roster(4, [host('a', true)], [{}]))).toBeNull();
    expect(genesisVoters(roster(4, [host('a', true), host('b', false)]))).toBeNull();
    expect(genesisVoters(roster(1, []))).toBeNull();
    expect(genesisVoters(roster(2, [host('a', false)]))).toBeNull();
    expect(configurationValidators['configuration.genesis']({ network: 'n' })).toBe(true);
    expect(configurationValidators['configuration.genesis']({ network: '' })).toBe(false);
  });
});
