import { attestationBytes, FEDERATION_FRESHNESS, type SignedFederationEnvelope } from '@agimon-ai/po-web-security';
import { verifyEnvelope, type WebSecurityCryptoInput } from '@agimon-ai/po-web-security/deviceProof';
import { Effect, Option, Semaphore } from 'effect';

import { ConfigurationProposalError } from '../dataTypes/meshErrors.js';
import {
  federationEnrollmentGeneration,
  type FederationRoster,
  type FederationRosterHost,
} from '../schemas/federation';
import {
  activateVoterChange,
  initialState,
  CHANGE_PROMISE_TAG,
  CHANGE_VOTE_TAG,
  changePromiseFields,
  changeVoteFields,
  prepareVoterChange,
  promiseVoterChange,
  quorum,
  type ChangeBallot,
  type ChangeCertificate,
  type ChangePromise,
  type ChangeVote,
  type ElectionState,
  type ElectionStorage,
  type Timing,
  type VoterAuthorization,
  type VoterChange,
} from './election.js';

export interface ConfigurationPromiseInput {
  network: string;
  epoch: number;
  ballot: ChangeBallot;
}
export interface ConfigurationAcceptInput {
  change: VoterChange;
  promises: readonly ChangePromise[];
}
export interface ConfigurationHistoryInput {
  network: string;
  afterEpoch: number;
}
export interface ConfigurationOperations {
  'configuration.promise': ConfigurationPromiseInput;
  'configuration.accept': ConfigurationAcceptInput;
  'configuration.activate': ChangeCertificate;
  'configuration.history': ConfigurationHistoryInput;
  /** The issuer-signed C6 envelope this host seeded C9 from, or null. Adapter-served. */
  'configuration.genesis': { network: string };
}
export interface ConfigurationPorts {
  network: string;
  hostId: string;
  storage: ElectionStorage;
  timing: Timing;
  now(): number;
  /** Current pinned C6 key, or null for an untrusted or evicted host. */
  trustedKey(hostId: string): JsonWebKey | null;
  sign(tag: string, fields: readonly string[]): Promise<string>;
  verify(publicKey: JsonWebKey, tag: string, bytes: Uint8Array, signature: string): Promise<boolean>;
  /** Full pinned owner identity and pinned owner-device authority. */
  verifyOwner(change: VoterAuthorization, authorization: string): Promise<boolean>;
  send(
    hostId: string,
    operation: keyof ConfigurationOperations,
    input: ConfigurationOperations[keyof ConfigurationOperations],
  ): Promise<unknown>;
  activated?(state: ElectionState): Promise<void>;
}
export interface ConfigurationService {
  promise(input: ConfigurationPromiseInput): Promise<ChangePromise | null>;
  accept(input: ConfigurationAcceptInput): Promise<ChangeVote | null>;
  activate(input: ChangeCertificate): Promise<boolean>;
  history(input: ConfigurationHistoryInput): Promise<readonly ChangeCertificate[]>;
  propose(change: VoterAuthorization): Promise<ChangeCertificate | null>;
  tick(): Promise<void>;
  catchUp(hostId: string): Promise<boolean>;
}

export function committedVoters(state: ElectionState): readonly string[] {
  return [...state.roster.voters];
}
export function committedEpoch(state: ElectionState): number {
  return state.roster.epoch;
}
/** Only an original issuer snapshot can use legacy desired voter flags. */
export function genesisVoters(roster: FederationRoster): readonly string[] | null {
  const anchor = roster.genesis;
  if (anchor !== undefined) {
    if (
      !anchor ||
      !positive(anchor.epoch) ||
      anchor.epoch > roster.epoch ||
      !positive(anchor.enrollmentGeneration) ||
      !text(anchor.hostId) ||
      !text(anchor.publicKey)
    )
      return null;
    return [anchor.hostId];
  }
  if (roster.epoch !== 1) return null;
  const voters = roster.hosts.filter((host) => host.payload.voter).map((host) => host.payload.hostId);
  return voters.length > 0 && new Set(voters).size === voters.length ? voters : null;
}

type GenesisHost = Pick<FederationRosterHost, 'hostId' | 'publicKey' | 'enrollmentGeneration'>;
const sameEnrollment = (a: GenesisHost, b: GenesisHost) =>
  a.hostId === b.hostId &&
  a.publicKey === b.publicKey &&
  federationEnrollmentGeneration(a.enrollmentGeneration) === federationEnrollmentGeneration(b.enrollmentGeneration);

/** Pin the original proof keys before replay, never a later desired voter set. */
export function genesisState(
  roster: FederationRoster,
  admitted: readonly GenesisHost[],
  decode: (key: string) => JsonWebKey | null,
): ElectionState | null {
  const voters = genesisVoters(roster);
  const owner = roster.members.find((member) => member.role === 'owner');
  if (!voters || !owner) return null;
  const keys = new Map<string, JsonWebKey>();
  for (const id of voters) {
    const original = roster.genesis ?? roster.hosts.find((host) => host.payload.hostId === id)?.payload;
    if (!original || !admitted.some((host) => sameEnrollment(host, original))) return null;
    const key = decode(original.publicKey);
    if (!key || !publicKeyIdentity(key)) return null;
    keys.set(id, key);
  }
  const epoch = roster.genesis?.epoch ?? roster.epoch;
  return {
    ...initialState({ network: roster.networkId, epoch, owner: owner.principal.subject, voters }),
    configurationEarliestEpoch: epoch,
    configurationKeys: { [epoch]: Object.fromEntries(keys) },
  };
}

/** Historical signatures authenticate an anchor, never current C6 freshness. */
export function verifiedGenesis(
  envelope: SignedFederationEnvelope<FederationRoster, 'po/roster/v1'> | undefined,
  current: FederationRoster,
  issuer: string,
  now: number,
  crypto: WebSecurityCryptoInput,
): boolean {
  const seed = envelope?.payload;
  if (
    !envelope ||
    !seed ||
    seed.networkId !== current.networkId ||
    seed.epoch > current.epoch ||
    !verifyEnvelope(
      issuer,
      'po/roster/v1',
      envelope,
      Math.min(now, seed.expiresAt - FEDERATION_FRESHNESS.clockSkew - 1),
      crypto,
    )
  )
    return false;
  const original =
    seed.genesis ??
    (seed.hosts.length === 1 && seed.hosts[0].payload.voter && !seed.changes.length
      ? seed.hosts[0].payload
      : undefined);
  if (!genesisVoters(seed) && (seed.genesis !== undefined || !original)) return false;
  return (
    !current.genesis ||
    (!!original &&
      current.genesis.epoch === (seed.genesis?.epoch ?? seed.epoch) &&
      sameEnrollment(current.genesis, original))
  );
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
/** Canonical P-256 public key members, in RFC 7638 member order. */
function publicKeyIdentity(key: JsonWebKey): string | null {
  return key.kty === 'EC' && key.crv === 'P-256' && text(key.x) && text(key.y) && !key.d
    ? JSON.stringify({ crv: key.crv, kty: key.kty, x: key.x, y: key.y })
    : null;
}
function isPublicKeyText(value: unknown): value is string {
  if (!text(value)) return false;
  try {
    const key: unknown = JSON.parse(value);
    return record(key) && !('d' in key) && publicKeyIdentity(key) !== null;
  } catch {
    return false;
  }
}
const positive = (value: unknown): value is number => integer(value) && value > 0;
export function isChangeBallot(value: unknown): value is ChangeBallot {
  return record(value) && positive(value.term) && text(value.proposer);
}
export function isVoterAuthorization(value: unknown): value is VoterAuthorization {
  return (
    record(value) &&
    text(value.network) &&
    positive(value.epoch) &&
    text(value.signature) &&
    (value.kind === 'add'
      ? text(value.added) && isPublicKeyText(value.addedKey) && !('removed' in value)
      : value.kind === 'evict' && text(value.removed) && !('added' in value))
  );
}
export function isVoterChange(value: unknown): value is VoterChange {
  return (
    record(value) &&
    isChangeBallot(value.ballot) &&
    isVoterAuthorization(value.change) &&
    integer(value.activateAt) &&
    value.activateAt >= 0
  );
}
export function isChangePromise(value: unknown): value is ChangePromise {
  return (
    record(value) &&
    text(value.network) &&
    positive(value.epoch) &&
    isChangeBallot(value.ballot) &&
    text(value.voter) &&
    text(value.signature) &&
    (value.accepted === null || isVoterChange(value.accepted))
  );
}
export function isChangeVote(value: unknown): value is ChangeVote {
  return isVoterChange(value) && record(value) && text(value.voter) && text(value.signature);
}
export function isChangeCertificate(value: unknown): value is ChangeCertificate {
  return isVoterChange(value) && record(value) && Array.isArray(value.votes) && value.votes.every(isChangeVote);
}
export function isConfigurationPromiseInput(value: unknown): value is ConfigurationPromiseInput {
  return record(value) && text(value.network) && positive(value.epoch) && isChangeBallot(value.ballot);
}
export function isConfigurationAcceptInput(value: unknown): value is ConfigurationAcceptInput {
  return (
    record(value) &&
    isVoterChange(value.change) &&
    Array.isArray(value.promises) &&
    value.promises.every(isChangePromise)
  );
}
export function isConfigurationHistoryInput(value: unknown): value is ConfigurationHistoryInput {
  return record(value) && text(value.network) && integer(value.afterEpoch) && value.afterEpoch >= 0;
}
export function isConfigurationGenesisInput(value: unknown): value is { network: string } {
  return record(value) && text(value.network);
}
export const configurationValidators = {
  'configuration.promise': isConfigurationPromiseInput,
  'configuration.accept': isConfigurationAcceptInput,
  'configuration.activate': isChangeCertificate,
  'configuration.history': isConfigurationHistoryInput,
  'configuration.genesis': isConfigurationGenesisInput,
};

const bytes = (tag: string, fields: readonly (string | number)[]) => attestationBytes(tag, fields.map(String));
const compare = (a: ChangeBallot, b: ChangeBallot) =>
  a.term - b.term || (a.proposer < b.proposer ? -1 : a.proposer > b.proposer ? 1 : 0);

/** Portable serialized configuration protocol. The adapter owns authenticated transport,
 * timer scheduling, trusted bootstrap and clock uncertainty admission. No C6 voter flags
 * participate in authority. Lost volatile selections always restart at a higher ballot.
 */
export function createConfigurationService(ports: ConfigurationPorts): ConfigurationService {
  const { network, storage } = ports;
  const read = () => storage.transact(network, (state) => ({ state, result: structuredClone(state) }));
  async function pinned(): Promise<ElectionState> {
    return storage.transact(network, (state) => {
      if (state.roster.network !== network) throw new Error('Configuration network mismatch');
      if (state.configurationKeys?.[state.roster.epoch]) {
        if (
          !state.configurationEarliestEpoch ||
          state.roster.voters.some((id) => !state.configurationKeys?.[state.roster.epoch]?.[id])
        )
          throw new Error('Missing configuration key snapshot');
        return { state, result: structuredClone(state) };
      }
      if (state.configurationEarliestEpoch) throw new Error('Missing configuration key snapshot');
      const keys: Record<string, JsonWebKey> = {};
      for (const id of state.roster.voters) {
        const key = ports.trustedKey(id);
        if (!key || !publicKeyIdentity(key)) throw new Error('Missing trusted configuration key');
        keys[id] = structuredClone(key);
      }
      const next = {
        ...state,
        configurationKeys: { [state.roster.epoch]: keys },
        configurationEarliestEpoch: state.roster.epoch,
      };
      return { state: next, result: structuredClone(next) };
    });
  }

  async function verify(
    state: ElectionState,
    voter: string,
    tag: string,
    fields: readonly (string | number)[],
    signature: string,
  ) {
    const key = state.configurationKeys?.[state.roster.epoch]?.[voter];
    return !!key && state.roster.voters.includes(voter) && ports.verify(key, tag, bytes(tag, fields), signature);
  }
  const owner = (value: VoterAuthorization) => ports.verifyOwner(value, value.signature);
  async function collect<T>(
    voters: readonly string[],
    op: keyof ConfigurationOperations,
    input: ConfigurationOperations[keyof ConfigurationOperations],
    validator: (value: unknown) => value is T,
  ): Promise<T[]> {
    const phase = Effect.fn(`po_mesh.${op}`, { captureStackTrace: false })(() =>
      Effect.forEach(
        voters,
        (id) =>
          Effect.promise(async () => {
            try {
              const reply = await ports.send(id, op, input);
              return validator(reply) ? reply : null;
            } catch {
              return null;
            }
          }),
        { concurrency: 4 },
      ),
    );
    return (await Effect.runPromise(phase())).filter(validator);
  }
  const driving = Semaphore.makeUnsafe(1);
  const service: ConfigurationService = {
    async promise(input) {
      if (!isConfigurationPromiseInput(input) || input.network !== network) return null;
      await pinned();
      const grant = await storage.transact(network, (state) =>
        promiseVoterChange(state, ports.hostId, input.network, input.epoch, input.ballot),
      );
      return (
        grant && {
          ...grant,
          signature: await ports.sign(CHANGE_PROMISE_TAG, changePromiseFields(grant).map(String)),
        }
      );
    },
    async accept(input) {
      if (!isConfigurationAcceptInput(input) || input.change.change.network !== network) return null;
      const snapshot = await pinned();
      const target = input.change.change;
      if (target.kind === 'add') {
        const trusted = ports.trustedKey(target.added);
        if (!trusted || publicKeyIdentity(trusted) !== publicKeyIdentity(JSON.parse(target.addedKey) as JsonWebKey))
          return null;
      }
      const changes = [input.change.change, ...input.promises.flatMap((p) => (p.accepted ? [p.accepted.change] : []))];
      const owners = new Set<VoterAuthorization>();
      for (const value of changes) if (await owner(value)) owners.add(value);
      const verified = new Set<ChangePromise>();
      for (const proof of input.promises)
        if (await verify(snapshot, proof.voter, CHANGE_PROMISE_TAG, changePromiseFields(proof), proof.signature))
          verified.add(proof);
      const grant = await storage.transact(network, (state) => {
        if (state.roster.epoch !== snapshot.roster.epoch) return { state, result: null };
        if (target.kind === 'add') {
          const trusted = ports.trustedKey(target.added);
          if (!trusted || publicKeyIdentity(trusted) !== publicKeyIdentity(JSON.parse(target.addedKey) as JsonWebKey))
            return { state, result: null };
        }
        return prepareVoterChange(
          state,
          ports.hostId,
          input.change,
          ports.now(),
          ports.timing,
          (_id, value) => owners.has(value),
          input.promises,
          (proof) => verified.has(proof),
        );
      });
      return (
        grant && {
          ...grant,
          signature: await ports.sign(CHANGE_VOTE_TAG, changeVoteFields(grant).map(String)),
        }
      );
    },
    async activate(certificate) {
      if (!isChangeCertificate(certificate) || certificate.change.network !== network) return false;
      const snapshot = await pinned();
      if (!(await owner(certificate.change))) return false;
      const verified = new Set<ChangeVote>();
      for (const proof of certificate.votes)
        if (await verify(snapshot, proof.voter, CHANGE_VOTE_TAG, changeVoteFields(proof), proof.signature))
          verified.add(proof);
      const nextVoters =
        certificate.change.kind === 'add'
          ? [...snapshot.roster.voters, certificate.change.added]
          : snapshot.roster.voters.filter((id) => id !== certificate.change.removed);
      const oldKeys = snapshot.configurationKeys![snapshot.roster.epoch];
      const keys = Object.fromEntries(
        nextVoters.map((id) => [
          id,
          certificate.change.kind === 'add' && id === certificate.change.added
            ? (JSON.parse(certificate.change.addedKey) as JsonWebKey)
            : oldKeys[id],
        ]),
      );
      if (nextVoters.some((id) => !keys[id])) return false;
      const activated = await storage.transact(network, (state) => {
        if (state.roster.epoch !== snapshot.roster.epoch) return { state, result: false };
        const transition = activateVoterChange(
          state,
          certificate,
          ports.now(),
          ports.timing,
          () => true,
          (proof) => verified.has(proof),
        );
        if (transition.result)
          transition.state = {
            ...transition.state,
            configurationIntent: null,
            configurationCertificate: null,
            configurationKeys: { ...state.configurationKeys, [transition.state.roster.epoch]: structuredClone(keys) },
          };
        return transition;
      });
      if (activated) await ports.activated?.(await read());
      return activated;
    },
    async history(input) {
      if (!isConfigurationHistoryInput(input) || input.network !== network) return [];
      const state = await pinned();
      if (input.afterEpoch > 0 && input.afterEpoch < state.configurationEarliestEpoch!)
        throw new Error('Configuration history unavailable');
      return state.committedChanges
        .filter(
          (value) => value.change.epoch > input.afterEpoch && value.change.epoch > state.configurationEarliestEpoch!,
        )
        .map((value) => structuredClone(value));
    },
    async propose(change) {
      if (!isVoterAuthorization(change) || change.network !== network || !(await owner(change))) return null;
      const proposal = await Effect.runPromise(
        driving.withPermitsIfAvailable(1)(
          Effect.tryPromise({
            catch: (error) =>
              new ConfigurationProposalError({
                cause: error instanceof Error ? error : new Error('Configuration proposal failed', { cause: error }),
              }),
            try: async () => {
              const snapshot = await pinned();
              if (!snapshot.roster.voters.includes(ports.hostId) || change.epoch !== snapshot.roster.epoch + 1)
                return null;
              const ballot = await storage.transact(network, (state) => {
                if (state.roster.epoch !== snapshot.roster.epoch)
                  throw new ConfigurationProposalError({ cause: new Error('Configuration changed') });
                const term =
                  Math.max(
                    state.configurationBallotTerm ?? 0,
                    state.promisedChange?.term ?? 0,
                    state.pendingChange?.ballot.term ?? 0,
                  ) + 1;
                if (!Number.isSafeInteger(term))
                  throw new ConfigurationProposalError({ cause: new Error('Configuration ballot exhausted') });
                return {
                  state: { ...state, configurationBallotTerm: term, configurationIntent: structuredClone(change) },
                  result: { term, proposer: ports.hostId },
                };
              });
              const replies = await collect(
                snapshot.roster.voters,
                'configuration.promise',
                { network, epoch: change.epoch, ballot },
                isChangePromise,
              );
              const promises: ChangePromise[] = [];
              for (const reply of replies)
                if (
                  reply.network === network &&
                  reply.epoch === change.epoch &&
                  compare(reply.ballot, ballot) === 0 &&
                  !promises.some((p) => p.voter === reply.voter) &&
                  (await verify(snapshot, reply.voter, CHANGE_PROMISE_TAG, changePromiseFields(reply), reply.signature))
                )
                  promises.push(reply);
              if (promises.length < quorum(snapshot.roster)) return null;
              let selected = change;
              let highest: VoterChange | null = null;
              for (const proof of promises)
                if (proof.accepted && (!highest || compare(proof.accepted.ballot, highest.ballot) > 0))
                  highest = proof.accepted;
              if (highest) selected = highest.change;
              const proposal: VoterChange = {
                change: selected,
                ballot,
                // One lease window of delivery slack. Late accepts retry with a higher ballot.
                activateAt: ports.now() + 2 * ports.timing.maxLeaseMs + 4 * ports.timing.maxClockSkewMs,
              };
              const replies2 = await collect(
                snapshot.roster.voters,
                'configuration.accept',
                { change: proposal, promises },
                isChangeVote,
              );
              const votes: ChangeVote[] = [];
              for (const reply of replies2)
                if (
                  JSON.stringify(changeVoteFields(reply)) ===
                    JSON.stringify(changeVoteFields({ ...proposal, voter: reply.voter })) &&
                  !votes.some((v) => v.voter === reply.voter) &&
                  (await verify(snapshot, reply.voter, CHANGE_VOTE_TAG, changeVoteFields(reply), reply.signature))
                )
                  votes.push(reply);
              if (votes.length < quorum(snapshot.roster)) return null;
              const certificate = { ...proposal, votes };
              await storage.transact(network, (state) => ({
                state:
                  state.roster.epoch === snapshot.roster.epoch
                    ? { ...state, configurationCertificate: certificate }
                    : state,
                result: null,
              }));
              await disseminate(certificate, snapshot.roster.voters);
              return certificate;
            },
          }).pipe(
            Effect.catchTag('ConfigurationProposalError', ({ cause }) =>
              Effect.die(cause instanceof ConfigurationProposalError ? cause.cause : cause),
            ),
          ),
        ),
      );
      return Option.getOrNull(proposal);
    },
    async tick() {
      const state = await read();
      if (state.configurationCertificate) await disseminate(state.configurationCertificate, state.roster.voters);
      else {
        const intent = state.pendingChange?.change ?? state.configurationIntent;
        if (intent) await service.propose(intent);
      }
    },
    async catchUp(hostId) {
      const state = await read();
      const response = await ports.send(hostId, 'configuration.history', { network, afterEpoch: state.roster.epoch });
      if (!Array.isArray(response) || !response.every(isChangeCertificate)) return false;
      for (const certificate of response) if (!(await service.activate(certificate))) return false;
      return true;
    },
  };
  async function disseminate(certificate: ChangeCertificate, voters: readonly string[]) {
    const recipients = new Set([...voters, ...(certificate.change.kind === 'add' ? [certificate.change.added] : [])]);
    await Effect.runPromise(
      Effect.forEach(
        recipients,
        (id) =>
          Effect.promise(async () => {
            try {
              await ports.send(id, 'configuration.activate', certificate);
              return true;
            } catch {
              return false; // Retry on the adapter's next timer.
            }
          }),
        { concurrency: 4, discard: true },
      ),
    );
    await service.activate(certificate);
  }
  return service;
}
