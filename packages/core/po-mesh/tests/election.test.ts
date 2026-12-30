import { describe, expect, it } from 'vitest';

import { NETWORK_ELECTION_TIMING } from '../src/exports/index.js';
import { deserializeElectionState, serializeElectionState } from '../src/services/durableElection.js';
import {
  prepareVoterChange,
  activateVoterChange,
  voterChangeFields,
  evictionFields,
  admitMutation,
  grantVote,
  initialState,
  quorum,
  validLease,
  type Lease,
  type VoterChange,
  type ChangePromise,
} from '../src/services/election.js';
import { Simulator, timing } from './simulator.js';

describe('G6 deterministic election simulator', () => {
  it('mixed Node and Cloud voters share a lease bound and fence the old term after one lease', () => {
    const voters = ['node', 'cloud'];
    const start = 100_000;
    const shared = NETWORK_ELECTION_TIMING;
    const initial = initialState({ network: 'mixed', epoch: 1, owner: 'owner', voters });
    const proposal = {
      network: 'mixed',
      epoch: 1,
      term: 1,
      candidate: 'node',
      priority: 0,
      issuedAt: start,
      expiresAt: start + shared.maxLeaseMs,
    };
    const grants = voters.map((voter) => grantVote(initial, voter, proposal, start, shared));
    const lease: Lease = {
      ...proposal,
      votes: grants.map((grant) => ({ ...grant.result!, signature: 'verified-at-boundary' })),
    };
    expect(lease.votes.map((v) => v.voter)).toEqual(voters);
    for (const grant of grants) {
      expect(admitMutation(grant.state, lease, start, shared, () => true).result).toBe(true);
      expect(admitMutation(grant.state, lease, proposal.expiresAt, shared, () => true).result).toBe(false);
    }
    const nextAt = proposal.expiresAt + shared.maxClockSkewMs;
    const next = { ...proposal, term: 2, candidate: 'cloud', issuedAt: nextAt, expiresAt: nextAt + shared.maxLeaseMs };
    const nextGrants = grants.map((grant, index) => grantVote(grant.state, voters[index], next, nextAt, shared));
    const nextLease: Lease = {
      ...next,
      votes: nextGrants.map((grant) => ({ ...grant.result!, signature: 'verified-at-boundary' })),
    };
    for (const grant of nextGrants) {
      expect(grant.result).not.toBeNull();
      expect(admitMutation(grant.state, nextLease, nextAt, shared, () => true).result).toBe(true);
      // Roll the clock back to isolate durable term fencing from expiry.
      expect(admitMutation(grant.state, lease, start, shared, () => true).result).toBe(false);
    }
  });
  it.each([1, 2, 3, 5])('%i voters elect with a distinct majority', async (count) => {
    const sim = new Simulator(count);
    const lease = await sim.campaign('h1', 1);
    expect(lease.votes).toHaveLength(count);
    expect(await sim.mutate('h1', lease)).toBe(true);
    expect(quorum(sim.disk('h1').state.roster)).toBe(Math.floor(count / 2) + 1);
    sim.advance(95);
    expect(await sim.mutate('h1', lease)).toBe(false);
  });

  it('two voters require both, even when the remaining host has higher priority', async () => {
    const sim = new Simulator(2);
    sim.crash('h2');
    const lease = await sim.campaign('h1', 1);
    expect(lease.votes).toHaveLength(1);
    expect(await sim.mutate('h1', lease)).toBe(false);
  });

  it.each([3, 5])('%i voters: minority cannot elect, majority recovers after expiry', async (count) => {
    const sim = new Simulator(count);
    const old = await sim.campaign('h1', 1);
    const minority = sim.ids.slice(0, Math.floor(count / 2));
    const majority = sim.ids.slice(Math.floor(count / 2));
    sim.partition(minority, majority);
    expect(await sim.mutate('h1', await sim.campaign('h1', 2))).toBe(false);
    expect(await sim.mutate(majority[0], await sim.campaign(majority[0], 3))).toBe(false);
    sim.advance(105);
    const lease = await sim.campaign(majority[0], 4);
    expect(lease.votes).toHaveLength(majority.length);
    expect(await sim.mutate(majority[0], lease)).toBe(true);
    expect(await sim.mutate(majority[0], old)).toBe(false);
    sim.heal();
    expect(await sim.mutate('h1', lease)).toBe(true);
  });

  it.each([1, 2, 3, 5])('%i voters: crash preserves term, vote and lease hold', async (count) => {
    const sim = new Simulator(count);
    const first = await sim.campaign('h1', 7);
    sim.crash('h1');
    sim.restart('h1');
    expect(sim.disk('h1').state.term).toBe(7);
    expect(sim.disk('h1').state.votedFor).toBe('h1');
    expect(sim.disk('h1').state.grant?.expiresAt).toBe(first.expiresAt);
    expect((await sim.campaign('h1', 6)).votes).toHaveLength(0);
    expect((await sim.campaign('h1', 8)).votes).toHaveLength(0);
    expect(sim.disk('h1').state.term).toBe(8);
    sim.advance(105);
    expect(await sim.mutate('h1', await sim.campaign('h1', 9))).toBe(true);
  });

  it('never votes twice in a term and exact replay never extends the lease', async () => {
    const sim = new Simulator(3);
    const old = await sim.campaign('h1', 1);
    const replayVotes = sim.send(old);
    await sim.deliver();
    expect(replayVotes).toHaveLength(3);
    expect((await sim.campaign('h2', 1)).votes).toHaveLength(0);
    sim.advance(105);
    expect((await sim.campaign('h2', 1)).votes).toHaveLength(0);
    expect((await sim.campaign('h2', 2)).votes).toHaveLength(3);
  });

  it('delayed traffic is expired, replayed and duplicated votes do not create quorum', async () => {
    const sim = new Simulator(3);
    const proposal = sim.propose('h1', 1);
    const delayed = sim.send(proposal, 101);
    await sim.deliver();
    expect(delayed).toHaveLength(0);
    sim.advance(101);
    await sim.deliver();
    expect(delayed).toHaveLength(0);
    const lease = await sim.campaign('h1', 2);
    expect(await sim.mutate('h1', { ...lease, votes: [lease.votes[0], lease.votes[0]] })).toBe(false);
    expect(await sim.mutate('h1', { ...lease, votes: lease.votes.slice(0, 1) })).toBe(false);
    expect(
      await sim.mutate('h1', {
        ...lease,
        votes: lease.votes.map((vote) => ({ ...vote, signature: 'forged' })),
      }),
    ).toBe(false);
    expect(await sim.mutate('h1', { ...lease, candidate: 'h2' })).toBe(false);
    expect(await sim.mutate('h1', { ...lease, network: 'other' })).toBe(false);
  });

  it('persists the fencing high-water mark and rejects stale or conflicting leaders', async () => {
    const sim = new Simulator(3);
    const old = await sim.campaign('h1', 1);
    sim.advance(105);
    const next = await sim.campaign('h2', 2);
    expect(await sim.mutate('h3', next)).toBe(true);
    sim.crash('h3');
    sim.restart('h3');
    expect(sim.disk('h3').state.fence).toEqual({ epoch: 1, term: 2, candidate: 'h2' });
    // Roll back the receiver clock to isolate fencing from expiry. This is not
    // an allowed lease-clock operation in production.
    expect(admitMutation({ ...sim.disk('h3').state, term: 1 }, old, 1_000, timing, sim.verifyVote).result).toBe(false);
    expect(
      admitMutation(
        { ...sim.disk('h3').state, fence: { epoch: 1, term: 2, candidate: 'h1' } },
        next,
        sim.now,
        timing,
        sim.verifyVote,
      ).result,
    ).toBe(false);
    expect(await sim.mutate('h3', old)).toBe(false);
  });

  it('requires owner authorization, old quorum commitment and a lease-safe activation deadline', async () => {
    const sim = new Simulator(2);
    const old = await sim.campaign('h1', 1);
    const change = sim.change('h2');
    expect(await sim.prepare('h1', { ...change, change: { ...change.change, signature: 'forged' } })).toBeNull();
    expect(await sim.prepare('h1', sim.change('h2', 3))).toBeNull();
    expect(await sim.prepare('h1', { ...change, activateAt: sim.now + 114 })).toBeNull();
    const cert = await sim.certify(change);
    expect(cert.votes).toHaveLength(2);
    expect(await sim.evict('h1', cert)).toBe(false);
    const replay = sim.send(old);
    await sim.deliver();
    expect(replay).toHaveLength(0);
    expect((await sim.campaign('h1', 2)).votes).toHaveLength(0);
    sim.advance(119);
    expect(await sim.evict('h1', cert)).toBe(false);
    sim.advance(1);
    expect(await sim.evict('h1', { ...cert, votes: cert.votes.slice(0, 1) })).toBe(false);
    expect(await sim.evict('h1', { ...cert, votes: [cert.votes[0], cert.votes[0]] })).toBe(false);
    expect(await sim.evict('h1', { ...cert, votes: cert.votes.map((v) => ({ ...v, signature: 'forged' })) })).toBe(
      false,
    );
    expect(await sim.evict('h1', { ...cert, activateAt: cert.activateAt - 1 })).toBe(false);
    expect(await sim.evict('h1', cert)).toBe(true);
    expect(await sim.evict('h1', cert)).toBe(false);
    expect(await sim.mutate('h1', old)).toBe(false);
    expect(await sim.mutate('h1', await sim.campaign('h1', 3))).toBe(true);
    expect(await sim.prepare('h1', sim.change('h1', 3))).toBeNull();
    expect(await sim.evict('h2', cert)).toBe(true);
    expect((await sim.campaign('h2', 4)).votes).toHaveLength(0);
  });

  it('loads pre-addition eviction state without changing signatures or the stored format', async () => {
    const sim = new Simulator(3);
    const certificate = await sim.certify(sim.change('h3'));
    const legacyChange = {
      ballot: certificate.ballot,
      activateAt: certificate.activateAt,
      eviction: sim.eviction('h3'),
    };
    const legacyCertificate = {
      ...legacyChange,
      votes: certificate.votes.map((vote) => ({
        ...legacyChange,
        voter: vote.voter,
        signature: vote.signature,
      })),
    };
    // This fixture deliberately uses the pre-E shape, not the new serializer.
    const legacy = JSON.stringify({
      ...sim.disk('h1').state,
      pendingChange: legacyChange,
      committedChanges: [legacyCertificate],
    });
    const loaded = deserializeElectionState(legacy);
    expect(loaded.pendingChange).toEqual({
      ballot: certificate.ballot,
      activateAt: certificate.activateAt,
      change: certificate.change,
    });
    expect(loaded.committedChanges).toEqual([certificate]);
    expect(JSON.parse(serializeElectionState(loaded))).toEqual(JSON.parse(legacy));
    for (const vote of loaded.committedChanges[0].votes) expect(sim.verifyChangeVote(vote)).toBe(true);
    sim.advance(120);
    const activated = activateVoterChange(loaded, certificate, sim.now, timing, sim.verifyOwner, sim.verifyChangeVote);
    expect(activated.result).toBe(true);
    expect(deserializeElectionState(serializeElectionState(activated.state))).toEqual(activated.state);
  });

  it('roundtrips pending additions, certificate votes and ordered history through durable encoding', async () => {
    const sim = new Simulator(1);
    sim.join('new');
    const certificate = await sim.certify(sim.addition('new'));
    const pending = sim.disk('h1').state;
    expect(deserializeElectionState(serializeElectionState(pending))).toEqual(pending);
    sim.advance(120);
    expect(await sim.evict('h1', certificate)).toBe(true);
    expect(deserializeElectionState(serializeElectionState(sim.disk('h1').state))).toEqual(sim.disk('h1').state);
  });

  it.each([1, 2, 3])(
    '%i old voters: addition needs only the old quorum, then the new voter campaigns',
    async (count) => {
      const sim = new Simulator(count);
      sim.join('new');
      const old = await sim.campaign('h1', 7);
      expect(old.votes).toHaveLength(count);
      expect((await sim.campaign('new', 8)).votes).toHaveLength(0);
      const change = sim.addition('new');
      expect(await sim.prepare('new', change)).toBeNull();
      const cert = await sim.certify(change);
      expect(cert.votes).toHaveLength(count);
      expect(await sim.evict('new', cert)).toBe(false);
      sim.advance(119);
      expect(await sim.evict('h1', cert)).toBe(false);
      sim.advance(1);
      for (const host of sim.ids) {
        expect(await sim.evict(host, cert)).toBe(true);
        expect(await sim.mutate(host, old)).toBe(false);
        expect(sim.disk(host).state.term).toBe(host === 'new' ? 0 : 7);
        expect(sim.disk(host).state.committedChanges).toEqual([cert]);
      }
      sim.advance(120);
      const winner = await sim.campaign('new', 9);
      expect(winner.votes).toHaveLength(count + 1);
      expect(await sim.mutate('new', winner)).toBe(true);
      for (const host of sim.ids) expect(await sim.evict(host, cert)).toBe(false);
    },
  );

  it('adds during a partition without giving the new voter or old minority authority', async () => {
    const sim = new Simulator(3);
    sim.join('new');
    const old = await sim.campaign('h3', 1);
    sim.partition(['h1', 'h2'], ['h3', 'new']);
    const cert = await sim.certify(sim.addition('new'));
    expect(cert.votes.map((v) => v.voter)).toEqual(['h1', 'h2']);
    sim.advance(120);
    for (const host of ['h1', 'h2']) expect(await sim.evict(host, cert)).toBe(true);
    expect(await sim.mutate('h3', old)).toBe(false);
    expect(await sim.mutate('h1', await sim.campaign('h1', 2))).toBe(false); // now needs three
    expect(await sim.mutate('new', await sim.campaign('new', 2))).toBe(false);
    sim.heal();
    for (const host of ['h3', 'new']) expect(await sim.evict(host, cert)).toBe(true);
    sim.advance(120);
    expect(await sim.mutate('new', await sim.campaign('new', 3))).toBe(true);
  });

  it('recovers an addition chosen before a crash lost the acceptance responses', async () => {
    const sim = new Simulator(3);
    sim.join('new');
    const addition = sim.addition('new');
    const promises = await sim.collectPromises(addition);
    const replies = sim.sendAccepts(addition, promises, ['h1', 'h2']);
    await sim.step();
    await sim.step();
    sim.crash('h1');
    sim.crash('h2');
    await sim.deliver();
    expect(replies).toHaveLength(0);
    for (const host of ['h1', 'h2']) {
      sim.restart(host);
      expect(sim.disk(host).state.pendingChange?.change).toEqual(addition.change);
    }
    sim.advance(120);
    // A competing eviction must adopt the already chosen addition.
    const cert = await sim.recover({ ...sim.change('h3'), ballot: { term: 2, proposer: 'h3' } });
    expect(cert.change).toEqual(addition.change);
    expect(cert.votes).toHaveLength(3);
    sim.advance(120);
    for (const host of sim.ids) expect(await sim.evict(host, cert)).toBe(true);
  });

  it('serializes overlapping add and evict and replays consecutive history on a lagging new voter', async () => {
    const sim = new Simulator(3);
    sim.join('new');
    const first = await sim.certify(sim.addition('new'), ['h1', 'h2']);
    const competing = { ...sim.change('h3'), ballot: { term: 2, proposer: 'h3' } };
    expect((await sim.certify(competing)).votes).toHaveLength(0);
    sim.advance(120);
    for (const host of ['h1', 'h2', 'h3']) expect(await sim.evict(host, first)).toBe(true);
    const second = await sim.certify(sim.change('h3', 3), ['h1', 'h2', 'h3']);
    expect(second.votes).toHaveLength(3); // new four-voter configuration majority
    sim.advance(120);
    expect(await sim.evict('new', second)).toBe(false);
    expect(await sim.evict('new', first)).toBe(true);
    expect(await sim.evict('new', second)).toBe(true);
    sim.crash('new');
    sim.restart('new');
    expect(sim.disk('new').state.committedChanges).toEqual([first, second]);
    expect(sim.disk('new').state.roster.voters).toEqual(['h1', 'h2', 'new']);
  });

  it('rejects malformed additions, owner forgeries and non-old-quorum certificates', async () => {
    const sim = new Simulator(3);
    sim.join('new');
    const change = sim.addition('new');
    expect(voterChangeFields(change.change)).toEqual(['n1', 2, 'add', 'new', 'simulated-key']);
    expect(evictionFields(sim.eviction('new'))).toEqual(['n1', 2, 'evict', 'new']);
    for (const invalid of [
      sim.addition(''),
      sim.addition('h1'),
      sim.addition('new', 3),
      { ...change, change: { ...change.change, network: 'foreign' } },
      { ...change, change: { ...change.change, signature: 'forged' } },
      { ...change, activateAt: sim.now + 114 },
      { ...change, ballot: { term: 1, proposer: 'new' } },
    ])
      expect(await sim.prepare('h1', invalid)).toBeNull();
    const cert = await sim.certify(change);
    sim.advance(120);
    for (const invalid of [
      { ...cert, votes: cert.votes.slice(0, 1) },
      { ...cert, votes: [cert.votes[0], cert.votes[0]] },
      { ...cert, votes: cert.votes.map((v) => ({ ...v, signature: 'forged' })) },
      { ...cert, change: { ...sim.eviction('h3'), kind: 'evict' as const } },
      { ...cert, activateAt: cert.activateAt - 1 },
      { ...cert, votes: cert.votes.map((v) => ({ ...v, voter: 'new' })) },
    ])
      expect(await sim.evict('h1', invalid)).toBe(false);
  });

  it('regression: partial owner evictions cannot let h1 reach epoch 3 beside an epoch 1 h2 leader', async () => {
    const sim = new Simulator(3);
    const first = await sim.certify(sim.change('h2'), ['h1']);
    sim.advance(120);
    expect(await sim.evict('h1', first)).toBe(false);
    const second = await sim.certify(sim.change('h3', 3), ['h1']);
    expect(second.votes).toHaveLength(0);
    expect(await sim.evict('h1', second)).toBe(false);
    sim.partition(['h1'], ['h2', 'h3']);
    const isolated = await sim.campaign('h1', 1);
    const majority = await sim.campaign('h2', 1);
    expect(await sim.mutate('h1', isolated)).toBe(false);
    expect(await sim.mutate('h2', majority)).toBe(true);
    expect(sim.disk('h1').state.roster.epoch).toBe(1);
  });

  it('partially delivered committed configurations fence old quorums across consecutive changes', async () => {
    const sim = new Simulator(3);
    const old = await sim.campaign('h2', 1);
    const first = await sim.certify(sim.change('h3'), ['h1', 'h2']);
    sim.crash('h2');
    sim.restart('h2');
    expect(sim.disk('h2').state.pendingChange?.change.removed).toBe('h3');
    expect(await sim.prepare('h2', sim.change('h1'))).toBeNull();
    expect(await sim.prepare('h2', first)).not.toBeNull();
    sim.advance(120);
    expect(await sim.prepare('h2', first)).not.toBeNull();
    expect(await sim.prepare('h2', sim.change('h1'))).toBeNull();
    expect(await sim.evict('h1', first)).toBe(true);
    expect(await sim.mutate('h3', old)).toBe(false);
    expect((await sim.campaign('h3', 2)).votes.length).toBeLessThan(2);
    const incomplete = await sim.certify(sim.change('h2', 3), ['h1']);
    expect(await sim.evict('h1', incomplete)).toBe(false);
    expect(await sim.evict('h2', first)).toBe(true);
    const second = await sim.certify(incomplete, ['h1', 'h2']);
    expect(second.votes).toHaveLength(2);
    sim.advance(120);
    expect(await sim.evict('h1', second)).toBe(true);
    sim.crash('h1');
    sim.restart('h1');
    expect(sim.disk('h1').state.committedChanges).toEqual([first, second]);
    sim.partition(['h1'], ['h2', 'h3']);
    expect(await sim.mutate('h1', await sim.campaign('h1', 3))).toBe(true);
    expect(await sim.mutate('h2', await sim.campaign('h2', 3))).toBe(false);
    expect(await sim.mutate('h3', await sim.campaign('h3', 3))).toBe(false);
    sim.heal();
    // A lagging receiver cannot jump straight to epoch 3.
    expect(await sim.evict('h3', second)).toBe(false);
    expect(await sim.evict('h3', first)).toBe(true);
    expect(await sim.evict('h3', second)).toBe(true);
  });

  it('conflicting owner-authorized changes cannot both obtain an old-configuration quorum', async () => {
    const sim = new Simulator(3);
    const left = sim.change('h2');
    const right = sim.change('h3');
    const partial = await sim.certify(left, ['h1']);
    const committed = await sim.certify(right, ['h2', 'h3']);
    expect(await sim.prepare('h2', left)).toBeNull();
    expect(await sim.prepare('h1', right)).toBeNull();
    sim.advance(120);
    expect(await sim.evict('h1', partial)).toBe(false);
    // A valid quorum supersedes a minority's conflicting prepare, not vice versa.
    expect(await sim.evict('h1', committed)).toBe(true);
    expect(sim.disk('h1').state.roster.voters).toEqual(['h1', 'h2']);
  });

  it('drains delayed old vote responses before partially delivered activation, with bounded clock changes', async () => {
    const sim = new Simulator(3);
    for (const host of sim.ids) sim.offsets.set(host, 5);
    const proposal = sim.propose('h2', 1);
    const votes = sim.send(proposal);
    await sim.step();
    await sim.step();
    await sim.step();
    expect(votes).toHaveLength(0);
    // Clocks remain within the bound even when their offsets change.
    for (const host of sim.ids) sim.offsets.set(host, -5);
    const change = { ...sim.change('h3'), activateAt: sim.clock('h1') + 115 };
    const cert = await sim.certify(change, ['h1', 'h2']);
    expect(cert.votes).toHaveLength(2);
    await sim.deliver();
    const old = { ...proposal, votes };
    sim.advance(5); // allow the formerly fast issuedAt to reach slow receivers
    expect(await sim.mutate('h3', old)).toBe(true);
    sim.offsets.set('h1', 5);
    sim.advance(104);
    expect(await sim.evict('h1', cert)).toBe(false);
    sim.advance(1);
    expect(await sim.evict('h1', cert)).toBe(true);
    for (const host of sim.ids) expect(await sim.mutate(host, old)).toBe(false);
    expect((await sim.campaign('h2', 2)).votes.length).toBeLessThan(2);
    expect(await sim.evict('h2', cert)).toBe(false); // slow clock still waits
    sim.advance(10);
    expect(await sim.evict('h2', cert)).toBe(true);
    sim.offsets.set('h1', 0);
    expect(await sim.mutate('h1', await sim.campaign('h1', 3))).toBe(true);
  });

  it.each(['partition', 'crash'] as const)(
    'a %s between durable grant and response loses the response, not the hold',
    async (fault) => {
      const sim = new Simulator(3);
      const votes = sim.send(sim.propose('h1', 1));
      await sim.step(1); // h2 commits its grant, response remains queued
      expect(votes).toHaveLength(0);
      expect(sim.disk('h2').state.grant?.candidate).toBe('h1');
      if (fault === 'partition') sim.partition(['h1'], ['h2', 'h3']);
      else sim.crash('h2');
      await sim.step(sim.queue.findIndex((m) => m.payload.kind === 'response'));
      expect(votes).toHaveLength(0);
      await sim.deliver(); // discard remaining requests while the fault is active
      sim.heal();
      sim.restart('h2');
      expect(sim.disk('h2').state.grant?.candidate).toBe('h1');
      sim.crash('h3');
      expect((await sim.campaign('h2', 2)).votes).toHaveLength(0);
      sim.advance(105);
      expect(await sim.mutate('h2', await sim.campaign('h2', 3))).toBe(true);
    },
  );

  it.each(['partition', 'crash'] as const)(
    'a %s between durable configuration writes and replies preserves promises and chosen values',
    async (fault) => {
      const sim = new Simulator(3);
      const change = { ...sim.change('h3'), ballot: { term: 2, proposer: 'h1' } };
      const promises = sim.sendPromises(change, ['h2']);
      await sim.step();
      expect(sim.disk('h2').state.promisedChange).toEqual(change.ballot);
      expect(promises).toHaveLength(0);
      const disrupt = (): void => {
        if (fault === 'partition') sim.partition(['h1'], ['h2', 'h3']);
        else sim.crash('h2');
      };
      const heal = (): void => {
        sim.heal();
        sim.restart('h2');
      };
      disrupt();
      await sim.deliver();
      expect(promises).toHaveLength(0);
      heal();
      expect(sim.disk('h2').state.promisedChange).toEqual(change.ballot);
      const lower = sim.sendPromises({ ...change, ballot: { term: 1, proposer: 'h1' } }, ['h2']);
      await sim.deliver();
      expect(lower).toHaveLength(0);

      const proof = await sim.collectPromises(change);
      const votes = sim.sendAccepts(change, proof, ['h1', 'h2']);
      await sim.step();
      await sim.step();
      // The old quorum has accepted, even though neither reply was delivered.
      expect(votes).toHaveLength(0);
      for (const host of ['h1', 'h2']) expect(sim.disk(host).state.pendingChange).toEqual(change);
      disrupt();
      await sim.deliver();
      expect(votes).toHaveLength(1);
      heal();
      expect(sim.disk('h2').state.pendingChange).toEqual(change);
      sim.advance(120);
      const recovered = await sim.recover({ ...sim.change('h2'), ballot: { term: 3, proposer: 'h3' } });
      expect(recovered.change).toEqual(change.change);
      expect(recovered.votes).toHaveLength(3);
      for (const host of sim.ids) expect(sim.disk(host).state.pendingChange?.change).toEqual(change.change);
      sim.advance(120);
      for (const host of sim.ids) expect(await sim.evict(host, recovered)).toBe(true);
      expect(await sim.mutate('h1', await sim.campaign('h1', 1))).toBe(true);
    },
  );

  it('overlapping campaigns with reordered requests and responses never both obtain quorum', async () => {
    const sim = new Simulator(3);
    const p1 = sim.propose('h1', 1);
    const p2 = sim.propose('h2', 1);
    const v1 = sim.send(p1);
    const v2 = sim.send(p2);
    await sim.step(0); // h1 grants h1
    await sim.step(3); // h2 grants h2
    await sim.step(0); // h2 refuses h1
    await sim.step(0); // h3 grants h1
    expect(v1).toHaveLength(0);
    expect(v2).toHaveLength(0);
    await sim.deliver();
    expect(await sim.mutate('h1', { ...p1, votes: v1 })).toBe(true);
    expect(await sim.mutate('h2', { ...p2, votes: v2 })).toBe(false);
  });

  it('durably observed higher terms fence an otherwise live lease', async () => {
    const sim = new Simulator(3);
    const old = await sim.campaign('h1', 1);
    expect(await sim.mutate('h3', old)).toBe(true);
    expect((await sim.campaign('h2', 2)).votes).toHaveLength(0);
    sim.crash('h3');
    sim.restart('h3');
    expect(sim.disk('h3').state.term).toBe(2);
    expect(await sim.mutate('h3', old)).toBe(false);
  });

  it('bounded fast and slow clocks leave no overlap between leaders', async () => {
    const sim = new Simulator(3);
    sim.offsets.set('h2', 5);
    sim.offsets.set('h3', -5);
    const old = await sim.campaign('h1', 1);
    expect(old.votes).toHaveLength(3);
    sim.advance(99);
    expect(await sim.mutate('h3', old)).toBe(true);
    expect((await sim.campaign('h1', 2)).votes).toHaveLength(0);
    sim.advance(1);
    expect(await sim.mutate('h3', old)).toBe(false);
    expect((await sim.campaign('h1', 3)).votes).toHaveLength(1);
    sim.advance(10);
    const next = await sim.campaign('h1', 4);
    expect(next.votes).toHaveLength(2);
    expect(await sim.mutate('h1', next)).toBe(true);
    expect(await sim.mutate('h3', old)).toBe(false);
  });

  it('recovers a delayed two-voter acceptance with a fresh deadline after restart', async () => {
    const sim = new Simulator(2);
    const stranded = sim.change('h2');
    expect(stranded.activateAt).toBe(1115);
    expect(await sim.prepare('h1', stranded)).not.toBeNull();
    sim.advance(120);
    expect(await sim.prepare('h2', stranded)).toBeNull();
    for (const host of sim.ids) {
      sim.crash(host);
      sim.restart(host);
    }
    sim.heal();
    const recovered = await sim.recover({ ...sim.change('h1'), ballot: { term: 2, proposer: 'h2' } });
    expect(recovered.change).toEqual(stranded.change);
    expect(recovered.activateAt).toBe(1235);
    expect(recovered.votes).toHaveLength(2);
    expect(await sim.prepare('h2', stranded)).toBeNull();
    sim.advance(120);
    for (const host of sim.ids) expect(await sim.evict(host, recovered)).toBe(true);
    expect(await sim.mutate('h1', await sim.campaign('h1', 1))).toBe(true);
  });

  it('recovers incompatible durable minority accepts by adopting the highest accepted ballot', async () => {
    const sim = new Simulator(3);
    const left = sim.change('h2');
    expect(await sim.prepare('h1', left)).not.toBeNull();
    const right = { ...sim.change('h3'), ballot: { term: 1, proposer: 'h2' } };
    await sim.collectPromises(right, ['h2', 'h3']);
    expect(await sim.prepare('h2', right)).not.toBeNull();
    expect(await sim.prepare('h2', left)).toBeNull();
    sim.partition(['h1'], ['h2', 'h3']);
    sim.advance(120);
    for (const host of sim.ids) {
      sim.crash(host);
      sim.restart(host);
    }
    sim.heal();
    const own = { ...sim.change('h1'), ballot: { term: 2, proposer: 'h3' } };
    await sim.collectPromises(own);
    // An owner signature cannot override the highest accepted value.
    expect(await sim.prepare('h1', own)).toBeNull();
    const recovered = await sim.recover(own);
    expect(recovered.change).toEqual(right.change);
    expect(recovered.votes).toHaveLength(3);
    sim.advance(120);
    for (const host of sim.ids) expect(await sim.evict(host, recovered)).toBe(true);
    expect(await sim.mutate('h1', await sim.campaign('h1', 1))).toBe(true);
  });

  it('rejects minority, duplicate, forged and foreign ballot promises', async () => {
    const sim = new Simulator(3);
    const change = sim.change('h3');
    const promises = await sim.collectPromises(change);
    for (const invalid of [
      promises.slice(0, 1),
      [promises[0], promises[0]],
      promises.map((p) => ({ ...p, signature: 'forged' })),
      promises.map((p) => ({ ...p, ballot: { term: 2, proposer: 'h1' } })),
    ]) {
      // Bypass the simulator's incomplete-proof retry to test the core directly.
      expect(
        prepareVoterChange(
          sim.disk('h1').state,
          'h1',
          change,
          sim.now,
          timing,
          sim.verifyOwner,
          invalid,
          sim.verifyPromise,
        ).result,
      ).toBeNull();
    }
  });

  it.each(Array.from({ length: 256 }, (_, index) => index + 1))(
    'seed %i: interleaved eviction and addition preserve chosen values and healed progress',
    async (seed) => {
      const adding = seed % 2 === 0;
      let random = seed;
      const pick = (n: number): number => {
        random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
        return random % n;
      };
      const sim = new Simulator(3);
      if (adding) sim.join('new');
      const leases: Lease[] = [await sim.campaign('h2', 1)];
      const rounds: { own: VoterChange; promises: ChangePromise[]; sent: boolean }[] = [];
      const accepted = new Map<string, Set<string>>();
      const chosen = new Map<number, string>();
      let term = 1;
      const check = (): void => {
        // Track durable accepts, not delivered replies. Losing a reply does not
        // undo a quorum's choice. Retain observations when higher ballots replace them.
        for (const host of sim.ids) {
          const pending = sim.disk(host).state.pendingChange;
          if (!pending) continue;
          const { change: eviction, ballot } = pending;
          const value = JSON.stringify(eviction);
          const previous = chosen.get(eviction.epoch);
          if (previous) expect(value, `chosen slot, seed ${seed}`).toBe(previous);
          const key = JSON.stringify([eviction, ballot, pending.activateAt]);
          const voters = accepted.get(key) ?? new Set<string>();
          voters.add(host);
          accepted.set(key, voters);
          if (voters.size >= 2) {
            if (previous) expect(value, `quorum choice, seed ${seed}`).toBe(previous);
            chosen.set(eviction.epoch, value);
          }
        }
        const leaders = new Set<string>();
        for (const lease of leases)
          for (const host of sim.ids) {
            if (!sim.down.has(host) && validLease(sim.disk(host).state, lease, sim.clock(host), timing, sim.verifyVote))
              leaders.add(JSON.stringify([lease.epoch, lease.term, lease.candidate]));
          }
        expect(leaders.size, `seed ${seed}`).toBeLessThanOrEqual(1);
      };
      // Every seed starts with a chosen slot and undelivered acceptance replies.
      const initial = adding ? sim.addition('new') : sim.change('h3');
      const proof = await sim.collectPromises(initial);
      sim.sendAccepts(initial, proof, ['h1', 'h2']);
      await sim.step();
      check();
      await sim.step();
      check();
      expect(chosen.size).toBe(1);
      for (let step = 1; step <= 60; step += 1) {
        const host = sim.ids[pick(3)];
        switch (pick(7)) {
          case 0:
            sim.partition(['h1'], ['h2', 'h3']);
            break;
          case 1:
            sim.heal();
            sim.restart(host);
            break;
          case 2:
            sim.crash(host);
            break;
          case 3:
            sim.advance(pick(40));
            break;
          case 4: {
            const proposal = sim.propose(host, ++term);
            leases.push({ ...proposal, votes: sim.send(proposal) });
            break;
          }
          case 5: {
            const deliveries = 1 + pick(6);
            for (let delivery = 0; delivery < deliveries && sim.queue.length; delivery += 1) {
              await sim.step(pick(sim.queue.length));
              check();
            }
            break;
          }
          case 6: {
            const own = {
              ...(pick(2) ? sim.addition('new') : sim.change(sim.ids[pick(3)])),
              ballot: { term: step + 1, proposer: host },
            };
            rounds.push({ own, promises: sim.sendPromises(own), sent: false });
            if (pick(2)) sim.advance(120);
            break;
          }
        }
        // Phase two can start only after separately delivered phase-one replies.
        for (const round of rounds) {
          if (round.sent || round.promises.length < 2) continue;
          round.sent = true;
          const highest = round.promises
            .flatMap((p) => (p.accepted ? [p.accepted] : []))
            .sort((a, b) => b.ballot.term - a.ballot.term || b.ballot.proposer.localeCompare(a.ballot.proposer))[0];
          sim.sendAccepts({ ...round.own, change: highest?.change ?? round.own.change }, round.promises);
        }
        check();
      }
      sim.heal();
      for (const host of sim.ids) sim.restart(host);
      while (sim.queue.length) {
        await sim.step();
        check();
      }
      sim.advance(120);
      const cert = await sim.recover({ ...sim.change('h2'), ballot: { term: 100, proposer: 'h1' } });
      expect(cert.votes, `seed ${seed}`).toHaveLength(3);
      expect(JSON.stringify(cert.change), `recovered choice, seed ${seed}`).toBe(chosen.get(2));
      check();
      sim.advance(120);
      // Partial activation and delayed old traffic must also be safe.
      const start = pick(3);
      for (const host of [...sim.ids.slice(start), ...sim.ids.slice(0, start)]) {
        expect(await sim.evict(host, cert)).toBe(true);
        leases.push(await sim.campaign('h1', ++term));
        check();
      }
      sim.advance(120);
      const winner = await sim.campaign(sim.disk('h1').state.roster.voters[0], ++term);
      expect(await sim.mutate(winner.candidate, winner), `seed ${seed}`).toBe(true);
      leases.push(winner);
      check();
    },
  );

  it('rejects malformed bounds, unknown voters, foreign epochs and invalid rosters', () => {
    const sim = new Simulator(1);
    const state = sim.disk('h1').state;
    for (const overrides of [
      { term: 0 },
      { term: Number.NaN },
      { term: Number.MAX_SAFE_INTEGER + 1 },
      { epoch: 2 },
      { candidate: 'outsider' },
      { network: 'other' },
      { issuedAt: sim.now + 6 },
      { expiresAt: sim.now + 101 },
      { priority: Number.NaN },
    ]) {
      expect(grantVote(state, 'h1', sim.propose('h1', 1, overrides), sim.now, timing).result).toBeNull();
    }
    const proposal = sim.propose('h1', 1);
    expect(grantVote(state, 'outsider', proposal, sim.now, timing).result).toBeNull();
    expect(grantVote(state, 'h1', proposal, sim.now, { ...timing, maxClockSkewMs: -1 }).result).toBeNull();
    expect(() => initialState({ ...state.roster, voters: [] })).toThrow();
    expect(() => initialState({ ...state.roster, voters: ['h1', 'h1'] })).toThrow();
    expect(validLease(state, { ...proposal, votes: [] }, sim.now, timing, sim.verifyVote)).toBe(false);
  });

  it.each([3, 5])('%i voters: exhaustive bipartitions never give both sides a quorum', async (count) => {
    for (let mask = 1; mask < 2 ** count - 1; mask += 1) {
      const sim = new Simulator(count);
      const left = sim.ids.filter((_, index) => mask & (1 << index));
      const right = sim.ids.filter((_, index) => !(mask & (1 << index)));
      sim.partition(left, right);
      const leases: Lease[] = [await sim.campaign(left[0], 1), await sim.campaign(right[0], 1)];
      const winners = leases.filter((lease) =>
        validLease(sim.disk(lease.candidate).state, lease, sim.now, timing, sim.verifyVote),
      );
      expect(winners).toHaveLength(1);
      expect(winners[0].votes.length).toBeGreaterThan(count / 2);
    }
  });
});
