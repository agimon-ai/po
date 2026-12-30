import {
  CHANGE_VOTE_TAG,
  CHANGE_PROMISE_TAG,
  changePromiseFields,
  promiseVoterChange,
  quorum,
  type ChangePromise,
  type ChangeBallot,
  changeVoteFields,
  prepareVoterChange,
  type VoterChange,
  type ChangeVote,
  type ChangeCertificate,
  EVICTION_TAG,
  VOTE_TAG,
  admitMutation,
  evictionFields,
  activateVoterChange,
  voterChangeFields,
  type VoterAuthorization,
  grantVote,
  initialState,
  voteFields,
  type ElectionState,
  type ElectionStorage,
  type Eviction,
  type Lease,
  type Proposal,
  type Timing,
  type Transition,
  type Vote,
} from '../src/services/election.js';

export const timing: Timing = { maxLeaseMs: 100, maxClockSkewMs: 5 };

/** Test-only signatures. These model authenticated delivery, not cryptography. */
function signature(key: string, tag: string, fields: readonly (string | number)[]): string {
  return JSON.stringify([key, tag, fields]);
}

export class Disk implements ElectionStorage {
  constructor(public state: ElectionState) {}

  async transact<T>(network: string, update: (state: ElectionState) => Transition<T>): Promise<T> {
    if (network !== this.state.roster.network) throw new Error('Wrong network');
    const transition = update(structuredClone(this.state));
    this.state = structuredClone(transition.state);
    return structuredClone(transition.result);
  }
}

interface Message {
  from: string;
  to: string;
  at: number;
  payload:
    | { kind: 'request'; proposal: Proposal; votes: Vote[] }
    | { kind: 'response'; vote: Vote; votes: Vote[] }
    | { kind: 'promise-request'; epoch: number; ballot: ChangeBallot; replies: ChangePromise[] }
    | { kind: 'promise-response'; promise: ChangePromise; replies: ChangePromise[] }
    | { kind: 'accept-request'; change: VoterChange; promises: ChangePromise[]; replies: ChangeVote[] }
    | { kind: 'accept-response'; vote: ChangeVote; replies: ChangeVote[] };
}

export class Simulator {
  now = 1_000;
  readonly ids: string[];
  readonly disks = new Map<string, Disk>();
  readonly down = new Set<string>();
  readonly queue: Message[] = [];
  readonly offsets = new Map<string, number>();
  readonly changePromises = new Map<string, ChangePromise[]>();
  private groups: string[][] | null = null;

  constructor(count: number) {
    this.ids = Array.from({ length: count }, (_, index) => `h${index + 1}`);
    for (const id of this.ids) {
      this.disks.set(id, new Disk(initialState({ network: 'n1', epoch: 1, owner: 'owner', voters: this.ids })));
    }
  }

  disk(id: string): Disk {
    const disk = this.disks.get(id);
    if (!disk) throw new Error('Unknown host');
    return disk;
  }

  /** A known non-voter starts from a trusted old configuration, not a new seed. */
  join(id: string, source = 'h1'): void {
    if (this.disks.has(id)) throw new Error('Duplicate host');
    this.disks.set(id, new Disk(initialState(this.disk(source).state.roster)));
    this.ids.push(id);
  }

  partition(...groups: string[][]): void {
    this.groups = groups;
  }

  heal(): void {
    this.groups = null;
  }

  advance(ms: number): void {
    if (ms < 0) throw new Error('Clock cannot go backwards');
    this.now += ms;
  }

  crash(id: string): void {
    this.down.add(id);
  }

  restart(id: string): void {
    // Reopen storage with no volatile election state surviving the restart.
    this.disks.set(id, new Disk(structuredClone(this.disk(id).state)));
    for (const [key, promises] of this.changePromises) {
      if (!promises.length || promises[0].ballot.proposer === id) this.changePromises.delete(key);
    }
    this.down.delete(id);
  }

  clock(host: string): number {
    return this.now + (this.offsets.get(host) ?? 0);
  }

  propose(candidate: string, term: number, overrides: Partial<Proposal> = {}): Proposal {
    return {
      network: 'n1',
      epoch: this.disk(candidate).state.roster.epoch,
      term,
      candidate,
      priority: candidate === 'h1' ? 10 : 0,
      issuedAt: this.clock(candidate),
      expiresAt: this.clock(candidate) + 100,
      ...overrides,
    };
  }

  send(proposal: Proposal, delay = 0): Vote[] {
    const votes: Vote[] = [];
    for (const to of this.ids) {
      this.queue.push({
        from: proposal.candidate,
        to,
        at: this.now + delay,
        payload: { kind: 'request', proposal, votes },
      });
    }
    return votes;
  }

  /** Deliver one selected due message, including separately queued responses. */
  async step(index = 0): Promise<boolean> {
    const message = this.queue[index];
    if (!message || message.at > this.now) return false;
    this.queue.splice(index, 1);
    if (
      this.down.has(message.from) ||
      this.down.has(message.to) ||
      (this.groups && !this.groups.some((group) => group.includes(message.from) && group.includes(message.to)))
    )
      return true;
    if (message.payload.kind === 'response') {
      message.payload.votes.push(message.payload.vote);
      return true;
    }
    const payload = message.payload;
    if (payload.kind === 'promise-response') {
      payload.replies.push(payload.promise);
      return true;
    }
    if (payload.kind === 'accept-response') {
      payload.replies.push(payload.vote);
      return true;
    }
    if (payload.kind === 'promise-request') {
      const promise = await this.disk(message.to).transact('n1', (state) =>
        promiseVoterChange(state, message.to, 'n1', payload.epoch, payload.ballot),
      );
      if (promise)
        this.queue.push({
          from: message.to,
          to: message.from,
          at: this.now,
          payload: {
            kind: 'promise-response',
            replies: payload.replies,
            promise: { ...promise, signature: signature(message.to, CHANGE_PROMISE_TAG, changePromiseFields(promise)) },
          },
        });
      return true;
    }
    if (payload.kind === 'accept-request') {
      const vote = await this.disk(message.to).transact('n1', (state) =>
        prepareVoterChange(
          state,
          message.to,
          payload.change,
          this.clock(message.to),
          timing,
          this.verifyOwner,
          payload.promises,
          this.verifyPromise,
        ),
      );
      if (vote)
        this.queue.push({
          from: message.to,
          to: message.from,
          at: this.now,
          payload: {
            kind: 'accept-response',
            replies: payload.replies,
            vote: { ...vote, signature: signature(message.to, CHANGE_VOTE_TAG, changeVoteFields(vote)) },
          },
        });
      return true;
    }
    const proposal = payload.proposal;
    const grant = await this.disk(message.to).transact('n1', (state) =>
      grantVote(state, message.to, proposal, this.clock(message.to), timing),
    );
    if (grant) {
      this.queue.push({
        from: message.to,
        to: message.from,
        at: this.now,
        payload: {
          kind: 'response',
          votes: payload.votes,
          vote: {
            ...grant,
            signature: signature(message.to, VOTE_TAG, voteFields(grant)),
          },
        },
      });
    }
    return true;
  }

  async deliver(): Promise<void> {
    let index: number;
    while ((index = this.queue.findIndex((message) => message.at <= this.now)) !== -1) {
      await this.step(index);
    }
  }

  async campaign(candidate: string, term: number): Promise<Lease> {
    const proposal = this.propose(candidate, term);
    const votes = this.send(proposal);
    await this.deliver();
    return { ...proposal, votes };
  }

  verifyVote = (vote: Vote): boolean => vote.signature === signature(vote.voter, VOTE_TAG, voteFields(vote));

  async mutate(receiver: string, lease: Lease): Promise<boolean> {
    if (this.down.has(receiver)) return false;
    return this.disk(receiver).transact('n1', (state) =>
      admitMutation(state, lease, this.clock(receiver), timing, this.verifyVote),
    );
  }

  eviction(removed: string, epoch = 2): Eviction {
    const eviction = { network: 'n1', epoch, removed, signature: '' };
    return {
      ...eviction,
      signature: signature('owner', EVICTION_TAG, evictionFields(eviction)),
    };
  }

  change(removed: string, epoch = 2): VoterChange {
    return {
      ballot: { term: 1, proposer: 'h1' },
      change: { ...this.eviction(removed, epoch), kind: 'evict' },
      activateAt: this.now + timing.maxLeaseMs + 3 * timing.maxClockSkewMs,
    };
  }

  addition(added: string, epoch = 2): VoterChange {
    const authorization: VoterAuthorization = {
      kind: 'add',
      network: 'n1',
      epoch,
      added,
      addedKey: 'simulated-key',
      signature: '',
    };
    return {
      ballot: { term: 1, proposer: 'h1' },
      change: { ...authorization, signature: signature('owner', EVICTION_TAG, voterChangeFields(authorization)) },
      activateAt: this.now + timing.maxLeaseMs + 3 * timing.maxClockSkewMs,
    };
  }

  verifyOwner = (owner: string, message: VoterAuthorization): boolean =>
    message.signature === signature(owner, EVICTION_TAG, voterChangeFields(message));

  verifyChangeVote = (vote: ChangeVote): boolean =>
    vote.signature === signature(vote.voter, CHANGE_VOTE_TAG, changeVoteFields(vote));

  verifyPromise = (promise: ChangePromise): boolean =>
    promise.signature === signature(promise.voter, CHANGE_PROMISE_TAG, changePromiseFields(promise));

  sendPromises(change: VoterChange, voters = this.ids): ChangePromise[] {
    const replies: ChangePromise[] = [];
    for (const to of voters)
      this.queue.push({
        from: change.ballot.proposer,
        to,
        at: this.now,
        payload: { kind: 'promise-request', epoch: change.change.epoch, ballot: change.ballot, replies },
      });
    this.changePromises.set(JSON.stringify([change.change.epoch, change.ballot]), replies);
    return replies;
  }

  async collectPromises(change: VoterChange, voters = this.ids): Promise<ChangePromise[]> {
    const promises = this.sendPromises(change, voters);
    await this.deliver();
    return promises;
  }

  sendAccepts(change: VoterChange, promises: ChangePromise[], voters = this.ids): ChangeVote[] {
    const replies: ChangeVote[] = [];
    for (const to of voters)
      this.queue.push({
        from: change.ballot.proposer,
        to,
        at: this.now,
        payload: { kind: 'accept-request', change, promises: structuredClone(promises), replies },
      });
    return replies;
  }

  async recover(own: VoterChange): Promise<ChangeCertificate> {
    const promises = await this.collectPromises(own);
    const accepted = promises
      .flatMap((promise) => (promise.accepted ? [promise.accepted] : []))
      .sort((a, b) => b.ballot.term - a.ballot.term || b.ballot.proposer.localeCompare(a.ballot.proposer));
    return this.certify({ ...own, change: accepted[0]?.change ?? own.change });
  }

  async prepare(receiver: string, change: VoterChange): Promise<ChangeVote | null> {
    const key = JSON.stringify([change.change.epoch, change.ballot]);
    const cached = this.changePromises.get(key);
    const promises =
      cached && cached.length >= quorum(this.disk(receiver).state.roster) ? cached : await this.collectPromises(change);
    const votes = this.sendAccepts(change, promises, [receiver]);
    await this.deliver();
    return votes[0] ?? null;
  }

  async certify(change: VoterChange, voters = this.ids): Promise<ChangeCertificate> {
    const votes: ChangeVote[] = [];
    for (const voter of voters) {
      const vote = await this.prepare(voter, change);
      if (vote) votes.push(vote);
    }
    return { ...change, votes };
  }

  async evict(receiver: string, certificate: ChangeCertificate): Promise<boolean> {
    if (this.down.has(receiver)) return false;
    return this.disk(receiver).transact('n1', (state) =>
      activateVoterChange(state, certificate, this.clock(receiver), timing, this.verifyOwner, this.verifyChangeVote),
    );
  }
}
