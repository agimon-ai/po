export interface Roster {
  network: string;
  epoch: number;
  owner: string;
  voters: readonly string[];
}

export interface Proposal {
  network: string;
  epoch: number;
  term: number;
  candidate: string;
  priority: number;
  issuedAt: number;
  expiresAt: number;
}

export interface Vote extends Proposal {
  voter: string;
  signature: string;
}

export interface Lease extends Proposal {
  votes: readonly Vote[];
}

export interface FencingToken {
  epoch: number;
  term: number;
  candidate: string;
}

export interface Eviction {
  network: string;
  epoch: number;
  removed: string;
  added?: never;
  signature: string;
}

export interface Addition {
  addedKey: string;
  network: string;
  epoch: number;
  added: string;
  removed?: never;
  signature: string;
}

export type VoterAuthorization = (Eviction & { kind: 'evict' }) | (Addition & { kind: 'add' });

export interface ChangeBallot {
  term: number;
  proposer: string;
}

export interface ChangePromise {
  network: string;
  epoch: number;
  ballot: ChangeBallot;
  voter: string;
  accepted: VoterChange | null;
  signature: string;
}

export interface VoterChange {
  ballot: ChangeBallot;
  change: VoterAuthorization;
  activateAt: number;
}

export interface ChangeVote extends VoterChange {
  voter: string;
  signature: string;
}

export interface ChangeCertificate extends VoterChange {
  votes: readonly ChangeVote[];
}

export interface ElectionState {
  /** Adapter-independent durable configuration recovery and historical key pins. */
  configurationEarliestEpoch?: number;
  configurationKeys?: Record<string, Record<string, JsonWebKey>>;
  configurationBallotTerm?: number;
  configurationIntent?: VoterAuthorization | null;
  configurationCertificate?: ChangeCertificate | null;
  roster: Roster;
  promisedChange: ChangeBallot | null;
  pendingChange: VoterChange | null;
  committedChanges: readonly ChangeCertificate[];
  term: number;
  votedFor: string | null;
  grant: Proposal | null;
  fence: FencingToken | null;
}

export interface Transition<T> {
  state: ElectionState;
  result: T;
}

/** One serialized durable transaction per network. Commit before releasing result.
 * Receiver adapters must commit the fence AND coordinator mutation atomically.
 * Fail closed on storage failure; never acknowledge an uncommitted transition.
 */
export interface ElectionStorage {
  transact<T>(network: string, update: (state: ElectionState) => Transition<T>): Promise<T>;
}

export interface Timing {
  maxLeaseMs: number;
  maxClockSkewMs: number;
}

/** One lease policy for every voter, Node and Cloud, so a mixed network fences on the same bound. */
export const NETWORK_ELECTION_TIMING: Timing = { maxLeaseMs: 30_000, maxClockSkewMs: 2_000 };

/** Fields fed to attestationBytes, not JSON serialization. */
export function voteFields(vote: Omit<Vote, 'signature'>): readonly (string | number)[] {
  return [
    vote.network,
    vote.epoch,
    vote.term,
    vote.candidate,
    vote.priority,
    vote.issuedAt,
    vote.expiresAt,
    vote.voter,
  ];
}

export const VOTE_TAG = 'po/vote/v1';
export const LEASE_TAG = 'po/lease/v1';
export const EVICTION_TAG = 'po/roster/v1';

export function evictionFields(eviction: Eviction): readonly (string | number)[] {
  return [eviction.network, eviction.epoch, 'evict', eviction.removed];
}

/** Addition and eviction share the roster tag but bind distinct operation names. */
export function voterChangeFields(change: VoterAuthorization): readonly (string | number)[] {
  return change.kind === 'add'
    ? [change.network, change.epoch, 'add', change.added, change.addedKey]
    : evictionFields(change);
}

export function initialState(roster: Roster): ElectionState {
  if (
    !roster.network ||
    !roster.owner ||
    !positiveInteger(roster.epoch) ||
    roster.voters.length === 0 ||
    roster.voters.some((voter) => !voter) ||
    new Set(roster.voters).size !== roster.voters.length
  ) {
    throw new Error('Invalid election roster');
  }
  return {
    roster: { ...roster, voters: [...roster.voters] },
    promisedChange: null,
    pendingChange: null,
    committedChanges: [],
    term: 0,
    votedFor: null,
    grant: null,
    fence: null,
  };
}

export function quorum(roster: Roster): number {
  return Math.floor(roster.voters.length / 2) + 1;
}

function positiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function validProposal(state: ElectionState, proposal: Proposal, now: number, timing: Timing): boolean {
  return (
    Number.isSafeInteger(now) &&
    positiveInteger(timing.maxLeaseMs) &&
    Number.isSafeInteger(timing.maxClockSkewMs) &&
    timing.maxClockSkewMs >= 0 &&
    proposal.network === state.roster.network &&
    proposal.epoch === state.roster.epoch &&
    positiveInteger(proposal.term) &&
    state.roster.voters.includes(proposal.candidate) &&
    Number.isSafeInteger(proposal.priority) &&
    Number.isSafeInteger(proposal.issuedAt) &&
    Number.isSafeInteger(proposal.expiresAt) &&
    proposal.issuedAt <= now + timing.maxClockSkewMs &&
    proposal.expiresAt > now + timing.maxClockSkewMs &&
    proposal.expiresAt > proposal.issuedAt &&
    proposal.expiresAt - proposal.issuedAt <= timing.maxLeaseMs
  );
}

function sameProposal(left: Proposal, right: Proposal): boolean {
  return (
    left.network === right.network &&
    left.epoch === right.epoch &&
    left.term === right.term &&
    left.candidate === right.candidate &&
    left.priority === right.priority &&
    left.issuedAt === right.issuedAt &&
    left.expiresAt === right.expiresAt
  );
}

/** Pure voter transition. Sign a returned grant only AFTER durable commit.
 * Renewal uses a new term. A delayed/replayed proposal cannot extend a grant.
 * Priority is an advisory campaigning order, never an extra vote.
 */
export function grantVote(
  state: ElectionState,
  voter: string,
  proposal: Proposal,
  now: number,
  timing: Timing,
): Transition<Omit<Vote, 'signature'> | null> {
  const refused = { state, result: null };
  if (
    state.pendingChange !== null ||
    !state.roster.voters.includes(voter) ||
    !validProposal(state, proposal, now, timing) ||
    proposal.term < state.term
  ) {
    return refused;
  }
  // Observing a higher valid term is durable, even when the lease blocks its vote.
  const next = proposal.term > state.term ? { ...state, term: proposal.term, votedFor: null } : state;
  if (state.grant && now < state.grant.expiresAt + timing.maxClockSkewMs) {
    if (proposal.term === state.term && sameProposal(state.grant, proposal)) {
      return { state: next, result: { ...proposal, voter } };
    }
    return { state: next, result: null };
  }
  if (next.votedFor !== null) return { state: next, result: null };
  return {
    state: { ...next, votedFor: proposal.candidate, grant: { ...proposal } },
    result: { ...proposal, voter },
  };
}

/** Verify every distinct voter against the key pinned in this roster epoch.
 * verifyVote must validate P-256 over attestationBytes(VOTE_TAG, voteFields(vote)).
 * Async hosts may preverify proofs before entering their storage transaction,
 * but must recheck the roster epoch inside that transaction.
 */
export function validLease(
  state: ElectionState,
  lease: Lease,
  now: number,
  timing: Timing,
  verifyVote: (vote: Vote) => boolean,
): boolean {
  if (lease.term < state.term || !validProposal(state, lease, now, timing)) return false;
  const voters = new Set<string>();
  for (const vote of lease.votes) {
    if (
      !sameProposal(lease, vote) ||
      !state.roster.voters.includes(vote.voter) ||
      voters.has(vote.voter) ||
      !verifyVote(vote)
    ) {
      return false;
    }
    voters.add(vote.voter);
  }
  return voters.size >= quorum(state.roster);
}

export function fencingToken(lease: Proposal): FencingToken {
  return { epoch: lease.epoch, term: lease.term, candidate: lease.candidate };
}

/** Pure receiver transition. Persist alongside the guarded effect, not before a
 * later unguarded effect. A lease is a quorum certificate, not authorization.
 */
export function admitMutation(
  state: ElectionState,
  lease: Lease,
  now: number,
  timing: Timing,
  verifyVote: (vote: Vote) => boolean,
): Transition<boolean> {
  if (!validLease(state, lease, now, timing, verifyVote)) return { state, result: false };
  const token = fencingToken(lease);
  const fence = state.fence;
  if (
    fence &&
    (token.epoch < fence.epoch ||
      (token.epoch === fence.epoch &&
        (token.term < fence.term || (token.term === fence.term && token.candidate !== fence.candidate))))
  ) {
    return { state, result: false };
  }
  return {
    state: {
      ...state,
      term: Math.max(state.term, token.term),
      votedFor: token.term > state.term ? null : state.votedFor,
      fence: token,
    },
    result: true,
  };
}

export const CHANGE_PROMISE_TAG = 'po/roster-promise/v1';

export function changePromiseFields(promise: Omit<ChangePromise, 'signature'>): readonly (string | number)[] {
  return [
    promise.network,
    promise.epoch,
    promise.ballot.term,
    promise.ballot.proposer,
    promise.voter,
    ...(promise.accepted
      ? [
          ...voterChangeFields(promise.accepted.change),
          promise.accepted.ballot.term,
          promise.accepted.ballot.proposer,
          promise.accepted.activateAt,
        ]
      : ['none']),
  ];
}

function compareBallot(left: ChangeBallot, right: ChangeBallot): number {
  return left.term - right.term || (left.proposer < right.proposer ? -1 : left.proposer > right.proposer ? 1 : 0);
}

function validBallot(state: ElectionState, ballot: ChangeBallot): boolean {
  return positiveInteger(ballot.term) && state.roster.voters.includes(ballot.proposer);
}

/** Persist the promise before signing. Even a promise with no accepted value
 * survives restart. Accepted values stop old grants. Only activation clears the slot. */
export function promiseVoterChange(
  state: ElectionState,
  voter: string,
  network: string,
  epoch: number,
  ballot: ChangeBallot,
): Transition<Omit<ChangePromise, 'signature'> | null> {
  if (
    network !== state.roster.network ||
    epoch !== state.roster.epoch + 1 ||
    !state.roster.voters.includes(voter) ||
    !validBallot(state, ballot) ||
    (state.promisedChange && compareBallot(ballot, state.promisedChange) < 0)
  )
    return { state, result: null };
  return {
    state: { ...state, promisedChange: { ...ballot } },
    result: { network, epoch, ballot: { ...ballot }, voter, accepted: structuredClone(state.pendingChange) },
  };
}

export const CHANGE_VOTE_TAG = 'po/roster-vote/v1';

export function changeVoteFields(vote: Omit<ChangeVote, 'signature'>): readonly (string | number)[] {
  return [...voterChangeFields(vote.change), vote.ballot.term, vote.ballot.proposer, vote.activateAt, vote.voter];
}

function sameChange(left: VoterChange, right: VoterChange): boolean {
  return (
    compareBallot(left.ballot, right.ballot) === 0 &&
    left.activateAt === right.activateAt &&
    sameAuthorization(left.change, right.change)
  );
}

function sameAuthorization(left: VoterAuthorization, right: VoterAuthorization): boolean {
  return (
    left.network === right.network &&
    left.epoch === right.epoch &&
    left.kind === right.kind &&
    left.removed === right.removed &&
    left.added === right.added &&
    (left.kind !== 'add' || (right.kind === 'add' && left.addedKey === right.addedKey))
  );
}

function authorizedChange(
  state: ElectionState,
  change: VoterChange,
  verifyOwner: (owner: string, change: VoterAuthorization) => boolean,
): boolean {
  const authorization = change.change;
  return (
    validBallot(state, change.ballot) &&
    authorization.network === state.roster.network &&
    positiveInteger(authorization.epoch) &&
    authorization.epoch === state.roster.epoch + 1 &&
    (authorization.kind === 'add'
      ? typeof authorization.addedKey === 'string' &&
        authorization.addedKey.length > 0 &&
        typeof authorization.added === 'string' &&
        authorization.added.length > 0 &&
        authorization.removed === undefined &&
        !state.roster.voters.includes(authorization.added)
      : authorization.kind === 'evict' &&
        authorization.added === undefined &&
        typeof authorization.removed === 'string' &&
        state.roster.voters.includes(authorization.removed) &&
        state.roster.voters.length > 1) &&
    Number.isSafeInteger(change.activateAt) &&
    verifyOwner(state.roster.owner, authorization)
  );
}

function validTiming(now: number, timing: Timing): boolean {
  return (
    Number.isSafeInteger(now) &&
    positiveInteger(timing.maxLeaseMs) &&
    Number.isSafeInteger(timing.maxClockSkewMs) &&
    timing.maxClockSkewMs >= 0
  );
}

/** Phase two: verify an old-quorum promise proof and adopt its highest accepted
 * change content. Timing is fresh per ballot, never part of owner authorization.
 * Persist acceptance before signing. Neither promises nor accepts expire.
 * CFT proposer contract: select exactly one proposal per unique ballot, retain it
 * durably across retries, or restart phase one at a higher ballot after a crash.
 * Never reuse a ballot with different content or timing.
 */
export function prepareVoterChange(
  state: ElectionState,
  voter: string,
  change: VoterChange,
  now: number,
  timing: Timing,
  verifyOwner: (owner: string, change: VoterAuthorization) => boolean,
  promises: readonly ChangePromise[],
  verifyPromise: (promise: ChangePromise) => boolean,
): Transition<Omit<ChangeVote, 'signature'> | null> {
  const refused = { state, result: null };
  if (
    !validTiming(now, timing) ||
    !state.roster.voters.includes(voter) ||
    !authorizedChange(state, change, verifyOwner) ||
    (state.promisedChange && compareBallot(change.ballot, state.promisedChange) < 0)
  )
    return refused;
  const voters = new Set<string>();
  let highest: VoterChange | null = null;
  for (const promise of promises) {
    if (
      promise.network !== change.change.network ||
      promise.epoch !== change.change.epoch ||
      compareBallot(promise.ballot, change.ballot) !== 0 ||
      !state.roster.voters.includes(promise.voter) ||
      voters.has(promise.voter) ||
      !verifyPromise(promise)
    )
      return refused;
    voters.add(promise.voter);
    if (promise.accepted) {
      if (
        !authorizedChange(state, promise.accepted, verifyOwner) ||
        compareBallot(promise.accepted.ballot, change.ballot) > 0
      )
        return refused;
      if (!highest || compareBallot(promise.accepted.ballot, highest.ballot) > 0) highest = promise.accepted;
      else if (compareBallot(promise.accepted.ballot, highest.ballot) === 0 && !sameChange(promise.accepted, highest))
        return refused;
    }
  }
  if (voters.size < quorum(state.roster) || (highest && !sameAuthorization(highest.change, change.change)))
    return refused;
  if (state.pendingChange && compareBallot(state.pendingChange.ballot, change.ballot) === 0) {
    return sameChange(state.pendingChange, change) ? { state, result: { ...change, voter } } : refused;
  }
  if (change.activateAt < now + timing.maxLeaseMs + 3 * timing.maxClockSkewMs) return refused;
  return {
    state: { ...state, promisedChange: { ...change.ballot }, pendingChange: structuredClone(change) },
    result: { ...change, voter },
  };
}

/** Owner authorization is NOT commitment. Only an old-roster quorum can commit
 * this next configuration. Activate after the signed deadline plus clock margin.
 * Lagging replicas apply certificates consecutively, never skip configuration order.
 */
export function activateVoterChange(
  state: ElectionState,
  certificate: ChangeCertificate,
  now: number,
  timing: Timing,
  verifyOwner: (owner: string, change: VoterAuthorization) => boolean,
  verifyChangeVote: (vote: ChangeVote) => boolean,
): Transition<boolean> {
  if (
    !validTiming(now, timing) ||
    !authorizedChange(state, certificate, verifyOwner) ||
    now < certificate.activateAt + timing.maxClockSkewMs
  ) {
    return { state, result: false };
  }
  const voters = new Set<string>();
  for (const vote of certificate.votes) {
    if (
      !sameChange(vote, certificate) ||
      !state.roster.voters.includes(vote.voter) ||
      voters.has(vote.voter) ||
      !verifyChangeVote(vote)
    )
      return { state, result: false };
    voters.add(vote.voter);
  }
  if (voters.size < quorum(state.roster)) return { state, result: false };
  return {
    state: {
      ...state,
      roster: {
        ...state.roster,
        epoch: certificate.change.epoch,
        voters:
          certificate.change.kind === 'add'
            ? [...state.roster.voters, certificate.change.added]
            : state.roster.voters.filter((voter) => voter !== certificate.change.removed),
      },
      promisedChange: null,
      pendingChange: null,
      committedChanges: [...state.committedChanges, structuredClone(certificate)],
      // Preserve term, outstanding grant and fence across configuration changes.
      votedFor: null,
    },
    result: true,
  };
}
