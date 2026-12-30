import type { FederationRoster } from '@agimon-ai/po-core';
import {
  NETWORK_ELECTION_TIMING,
  admitMutation,
  committedVoters,
  genesisState,
  verifiedGenesis,
  committedEpoch,
  deserializeElectionState,
  serializeElectionState,
  applyRoster,
  initialRosterState,
  validLease,
  voteFields,
  type ElectionState,
  type ElectionStorage,
  type Lease,
  type NetworkRosterState,
  type RosterTrust,
  type Timing,
  type Transition,
  type Vote,
} from '@agimon-ai/po-mesh';
import { attestationBytes, type SignedFederationEnvelope } from '@agimon-ai/po-web-security';
import { signEnvelope } from '@agimon-ai/po-web-security/deviceProof';
import { verifyDeviceSignature } from '@agimon-ai/po-web-security/deviceProof';
import { Result } from 'effect';
import { Base64Url } from 'effect/encoding';
import { createPrivateKey, generateKeyPairSync, sign } from 'virtual:po-worker-crypto';

import { workerWebSecurityCrypto } from './platform';

export const CLOUD_ELECTION_TIMING: Timing = NETWORK_ELECTION_TIMING;

type Storage = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>;

/** SQL effects and fencing share a synchronous DO transaction. No external effects are allowed. */
export class CloudNetworkStorage implements ElectionStorage {
  constructor(readonly storage: Storage) {
    storage.sql.exec('CREATE TABLE IF NOT EXISTS cloud_network_state (name TEXT PRIMARY KEY, value TEXT NOT NULL)');
  }

  read<T>(name: string): T | undefined {
    const row = this.storage.sql
      .exec<{ value: string }>('SELECT value FROM cloud_network_state WHERE name=?', name)
      .toArray()[0];
    return row ? (JSON.parse(row.value) as T) : undefined;
  }

  write(name: string, value: unknown): void {
    this.storage.sql.exec('INSERT OR REPLACE INTO cloud_network_state VALUES (?,?)', name, JSON.stringify(value));
  }

  roster(network: string): NetworkRosterState {
    return this.read<NetworkRosterState>('roster') ?? initialRosterState(network);
  }

  apply(
    network: string,
    envelope: SignedFederationEnvelope<FederationRoster, 'po/roster/v1'>,
    trust: RosterTrust,
    now: number,
    issuerRefresh = false,
  ): boolean {
    return this.storage.transactionSync(() => {
      const current = this.roster(network);
      if (issuerRefresh && current.epoch === envelope.payload.epoch) {
        const cached = this.read<typeof envelope>('snapshot');
        const { issuedAt, expiresAt } = envelope.payload;
        if (!cached || JSON.stringify({ ...cached.payload, issuedAt, expiresAt }) !== JSON.stringify(envelope.payload))
          return false;
        // Keep the committed term and churn history. Only the local trust projection can change.
        const refreshed = applyRoster(
          { ...current, epoch: current.epoch - 1, term: -1 },
          envelope,
          trust,
          now,
          workerWebSecurityCrypto,
        );
        if (!refreshed) return false;
        this.write('roster', {
          ...current,
          hosts: refreshed.hosts,
          suspended: refreshed.suspended,
          hostTrust: refreshed.hostTrust,
        });
        this.write('snapshot', envelope);
        return true;
      }
      const next = applyRoster(current, envelope, trust, now, workerWebSecurityCrypto);
      if (!next) return false;
      this.write('roster', next);
      this.write('snapshot', envelope);
      // Bootstrap once. C6 alone never replaces a committed C9 voter configuration.
      this.#seedGenesis(envelope);
      return true;
    });
  }

  #seedGenesis(envelope: SignedFederationEnvelope<FederationRoster, 'po/roster/v1'>): boolean {
    if (this.read('election') || this.read('configuration-anchor')) return false;
    const state = genesisState(
      envelope.payload,
      this.roster(envelope.payload.networkId).hosts,
      (key) =>
        workerWebSecurityCrypto
          .createPublicKey({ key: Result.getOrThrow(Base64Url.decode(key)), format: 'der', type: 'spki' })
          .export({
            format: 'jwk',
          }) as JsonWebKey,
    );
    if (!state) return false;
    this.write('configuration-anchor', envelope);
    this.write('bootstrap-pending', true);
    this.writeElection(state);
    return true;
  }

  adoptGenesis(network: string, value: unknown, issuerPublicKey: string, now: number): boolean {
    try {
      const envelope = value as SignedFederationEnvelope<FederationRoster, 'po/roster/v1'>;
      const current = this.read<SignedFederationEnvelope<FederationRoster, 'po/roster/v1'>>('snapshot');
      if (
        current?.payload.networkId !== network ||
        !verifiedGenesis(envelope, current.payload, issuerPublicKey, now, workerWebSecurityCrypto)
      )
        return false;
      return this.storage.transactionSync(() => this.#seedGenesis(envelope));
    } catch {
      return false; // Malformed or non-genesis peer snapshots never grant election authority.
    }
  }

  async transact<T>(network: string, update: (state: ElectionState) => Transition<T>): Promise<T> {
    return this.storage.transactionSync(() => {
      const state = this.election(network);
      const next = update(state);
      this.writeElection(next.state);
      return next.result;
    });
  }

  election(network: string): ElectionState {
    const row = this.storage.sql
      .exec<{ value: string }>('SELECT value FROM cloud_network_state WHERE name=?', 'election')
      .toArray()[0];
    const state = row ? deserializeElectionState(row.value) : undefined;
    if (!state || state.roster.network !== network) throw new Error('No election configuration');
    return state;
  }

  writeElection(state: ElectionState): void {
    this.storage.sql.exec(
      'INSERT OR REPLACE INTO cloud_network_state VALUES (?,?)',
      'election',
      serializeElectionState(state),
    );
  }

  trustedKey(network: string, hostId: string): JsonWebKey | null {
    const roster = this.roster(network);
    const host = roster.hosts.find((entry) => entry.hostId === hostId);
    if (!host || roster.tombstones.includes(hostId)) return null;
    return workerWebSecurityCrypto
      .createPublicKey({ key: Result.getOrThrow(Base64Url.decode(host.publicKey)), format: 'der', type: 'spki' })
      .export({
        format: 'jwk',
      }) as JsonWebKey;
  }

  signBytes(bytes: Uint8Array): string {
    this.publicKey();
    return sign('sha256', bytes, {
      key: createPrivateKey(this.read<{ privateKey: string }>('host-key')!.privateKey).export({
        format: 'pem',
        type: 'pkcs8',
      }),
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
  }

  async verifyBytes(publicKey: JsonWebKey, bytes: Uint8Array, signature: string): Promise<boolean> {
    try {
      const key = await crypto.subtle.importKey('jwk', publicKey, { name: 'ECDSA', namedCurve: 'P-256' }, false, [
        'verify',
      ]);
      const signatureBytes = Result.getOrUndefined(Base64Url.decode(signature));
      if (!signatureBytes) return false;
      return await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        key,
        new Uint8Array(signatureBytes),
        new Uint8Array(bytes),
      );
    } catch {
      return false; // Invalid configuration keys and signatures are refused proofs.
    }
  }

  verifyVote(network: string, vote: Vote): boolean {
    const state = this.election(network);
    if (vote.epoch !== committedEpoch(state) || !committedVoters(state).includes(vote.voter)) return false;
    const host = this.roster(network).hosts.find((entry) => entry.hostId === vote.voter);
    return (
      !!host &&
      verifyDeviceSignature(
        host.publicKey,
        'po/vote/v1',
        voteFields(vote).map(String),
        vote.signature,
        workerWebSecurityCrypto,
      )
    );
  }

  async mutate(network: string, lease: Lease, now: number, effect: () => void): Promise<boolean> {
    if (
      !this.read('configuration-anchor') ||
      this.read('bootstrap-pending') ||
      !this.trustedKey(network, lease.candidate)
    )
      return false;
    return this.storage.transactionSync(() => {
      const next = admitMutation(this.election(network), lease, now, CLOUD_ELECTION_TIMING, (vote) =>
        this.verifyVote(network, vote),
      );
      if (!next.result) return false;
      this.writeElection(next.state);
      effect();
      return true;
    });
  }

  acceptLease(network: string, hostId: string, lease: Lease, now: number): boolean {
    if (
      !this.read('configuration-anchor') ||
      this.read('bootstrap-pending') ||
      !this.trustedKey(network, lease.candidate)
    )
      return false;
    return this.storage.transactionSync(() => {
      const next = admitMutation(this.election(network), lease, now, CLOUD_ELECTION_TIMING, (vote) =>
        this.verifyVote(network, vote),
      );
      if (lease.candidate !== hostId || !next.result) return false;
      this.writeElection(next.state);
      this.write('gateway-lease', lease);
      return true;
    });
  }

  gatewayActive(network: string, hostId: string, now: number): boolean {
    const lease = this.read<Lease>('gateway-lease');
    return (
      !!this.read('election') &&
      !!this.read('configuration-anchor') &&
      !this.read('bootstrap-pending') &&
      !!lease &&
      !!this.trustedKey(network, lease.candidate) &&
      lease.candidate === hostId &&
      validLease(this.election(network), lease, now, CLOUD_ELECTION_TIMING, (vote) => this.verifyVote(network, vote))
    );
  }

  publicKey(): string {
    return this.storage.transactionSync(() => {
      const stored = this.read<{ publicKey: string; privateKey: string }>('host-key');
      if (stored) return stored.publicKey;
      const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
      this.write('host-key', {
        publicKey,
        privateKey: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      });
      return publicKey;
    });
  }

  signManifest(payload: import('@agimon-ai/po-core').FederationCapabilities) {
    this.publicKey();
    return signEnvelope(
      createPrivateKey(this.read<{ privateKey: string }>('host-key')!.privateKey),
      'po/capabilities/v1',
      payload,
      workerWebSecurityCrypto,
    );
  }

  signRelay<
    T extends import('@agimon-ai/po-mesh/rosterPeerLink').RosterLinkProof | import('@agimon-ai/po-mesh').RelayReply,
  >(payload: T) {
    this.publicKey();
    return signEnvelope(
      createPrivateKey(this.read<{ privateKey: string }>('host-key')!.privateKey),
      'po/host-request/v1',
      payload,
      workerWebSecurityCrypto,
    );
  }

  signHostRequest(
    payload: import('@agimon-ai/po-web-security').FederationValidity & {
      networkId: string;
      hostId: string;
      destination: string;
      method: string;
      path: string;
      bodyHash: string;
      nonce: string;
    },
  ) {
    this.publicKey();
    return signEnvelope(
      createPrivateKey(this.read<{ privateKey: string }>('host-key')!.privateKey),
      'po/host-request/v1',
      payload,
      workerWebSecurityCrypto,
    );
  }

  signVote(vote: Omit<Vote, 'signature'>): Vote {
    this.publicKey();
    const stored = this.read<{ privateKey: string }>('host-key')!;
    return {
      ...vote,
      signature: sign('sha256', attestationBytes('po/vote/v1', voteFields(vote).map(String)), {
        key: createPrivateKey(stored.privateKey).export({ format: 'pem', type: 'pkcs8' }),
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url'),
    };
  }
}

export function isProposal(value: unknown): value is import('@agimon-ai/po-mesh').Proposal {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    ['network', 'candidate'].every((key) => typeof v[key] === 'string' && !!v[key]) &&
    ['epoch', 'term', 'priority', 'issuedAt', 'expiresAt'].every((key) => Number.isSafeInteger(v[key]))
  );
}

export function isLease(value: unknown): value is Lease {
  return (
    isProposal(value) &&
    'votes' in value &&
    Array.isArray(value.votes) &&
    value.votes.length <= 1024 &&
    value.votes.every(
      (vote: unknown) =>
        isProposal(vote) &&
        'voter' in vote &&
        typeof vote.voter === 'string' &&
        'signature' in vote &&
        typeof vote.signature === 'string',
    )
  );
}
