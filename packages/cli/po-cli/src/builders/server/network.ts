import type {
  FederationCapabilities,
  FederationEnvelope,
  FederationPrincipal,
  FederationProviderConsent,
  FederationRoster,
} from '@agimon-ai/po-core';
import { parsePoResourcePath } from '@agimon-ai/po-core/packageApi';
import type { PoSqliteService } from '@agimon-ai/po-core/platform';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import type { FederationTailcatPeers, HubFederationPlatform } from '@agimon-ai/po-federation';
import {
  rosterAuthorityFresh,
  genesisVoters,
  committedVoters,
  committedEpoch,
  createConfigurationService,
  configurationValidators,
  isVoterAuthorization,
  type VoterAuthorization,
  consentCandidates,
  createCapabilityDirectory,
  createCapabilityManifest,
  verifyCapabilityManifest,
  effectiveProviders,
  applyRoster,
  createNetworkRouter,
  createSqliteElectionStorage,
  grantVote,
  initialRosterState,
  genesisState,
  verifiedGenesis,
  validLease,
  voteFields,
  VOTE_TAG,
  verifyHostProof,
  type Lease,
  type NetworkOperations,
  type NetworkRosterState,
  type NetworkTransaction,
  type Proposal,
  type RosterTrust,
  type Timing,
  type Vote,
} from '@agimon-ai/po-mesh';
import {
  createRosterPeerLink,
  type RosterPeerLinkPorts,
  type RosterPeerChannel,
} from '@agimon-ai/po-mesh/rosterPeerLink';
import { createFederatedDirectory } from '@agimon-ai/po-network';
import {
  FEDERATION_FRESHNESS,
  federationEnvelopeFields,
  type SignedFederationEnvelope,
} from '@agimon-ai/po-web-security';
import {
  verifyEnvelope,
  verifyDeviceSignature,
  federationDigest,
  fetchFirstOrigin,
  hostOrigins,
} from '@agimon-ai/po-web-security/deviceProof';
import { Effect, Result } from 'effect';
import { Base64Url } from 'effect/encoding';

import { cliHost } from '../../bin/hostBootstrap';
import { NonVotingNotice } from '../../dataTypes/networkErrors';
import type { ownerDirectorySessions } from './networkDirectory';
import { createNetworkGateway } from './networkGateway';
import { connectNetworkRelay } from './networkRelay';
import { sealTailcatRoute, tailcatExchangeKey } from './tailcatRoute';

const TAILCAT_EXCHANGE_PATH = '/api/network/tailcat.exchange';
/** The method a peer signs its sealed answer under; no route serves it, so the answer never replays as a request. */
const TAILCAT_ANSWER_METHOD = 'TAILCAT';
/** A live forward is re-swapped this often, so a peer that restarted and forgot this host's key relearns it. */
const TAILCAT_REFRESH_MS = 10 * 60_000;
const TAILCAT_RETRY_MS = 2 * 60_000;

export interface NodeNetworkPorts {
  sqlite: PoSqliteService;
  databaseFile: string;
  networkId: string;
  hostId: string;
  trust: RosterTrust;
  now(): number;
  timing: Timing;
  signConfiguration?(tag: 'po/roster-promise/v1' | 'po/roster-vote/v1', fields: readonly string[]): Promise<string>;
  verifyOwner?(change: VoterAuthorization, authorization: string): Promise<boolean>;
  verifyOwnerRequest?(request: Request): Promise<boolean>;
  signVote(fields: readonly (string | number)[]): string;
  /** The existing destination C3/C4 verifier, including durable nonce admission. */
  verify(request: Request): Promise<unknown>;
  peer: Pick<RosterPeerLinkPorts, 'sign' | 'authorize' | 'verifyRequest'>;
  /** Authenticated issuer GET, injected credentials must be fresh. */
  unlink?(reason: 'org-deleted'): Promise<void>;
  fetchRoster?(): Promise<SignedFederationEnvelope<FederationRoster, 'po/roster/v1'>>;
  requestVote?(hostId: string, proposal: Proposal): Promise<Vote | null>;
  /** Always-on public hosts stand before an offline-first client. */
  campaign?(): boolean;
  relay?: Pick<Parameters<typeof connectNetworkRelay>[0], 'sign' | 'deliver' | 'signReply'> & {
    socket?: Parameters<typeof connectNetworkRelay>[0]['socket'];
    publicOrigin(): string | undefined;
  };
  /** Only transactional SQL effects are allowed. No external side effects. */
  capabilityRevision?: () => string | number;
  capabilities?: () => Promise<Pick<FederationCapabilities, 'packages' | 'templates'>>;
  signCapabilities?(payload: FederationCapabilities): FederationEnvelope<'po/capabilities/v1'>;
  fetch?: typeof fetch;
  discoverDirectory?: Parameters<NonNullable<HubFederationPlatform['network']>>[0]['discoverDirectory'];
  directorySessions?(): ReturnType<typeof ownerDirectorySessions>;
  signHost?(fields: readonly string[]): string;
  /** Tailcat links to same-owner peers; absent when this host runs none. */
  tailcat?: FederationTailcatPeers;
  onNotice?(message: string): void;
  mutations: ReadonlyMap<
    string,
    {
      validate(value: unknown): boolean;
      apply(transaction: NetworkTransaction, value: unknown): Promise<void>;
    }
  >;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function proposal(value: unknown): value is Proposal {
  return (
    object(value) &&
    ['network', 'candidate'].every((key) => typeof value[key] === 'string') &&
    ['epoch', 'term', 'priority', 'issuedAt', 'expiresAt'].every((key) => Number.isSafeInteger(value[key]))
  );
}
function lease(value: unknown): value is Lease {
  return (
    proposal(value) &&
    'votes' in value &&
    Array.isArray(value.votes) &&
    value.votes.every(
      (vote: unknown) =>
        proposal(vote) &&
        'voter' in vote &&
        typeof vote.voter === 'string' &&
        'signature' in vote &&
        typeof vote.signature === 'string',
    )
  );
}

/** One instance per network. C6 publication and C9 fencing have separate durable boundaries. */
export async function createNodeNetwork(ports: NodeNetworkPorts) {
  let database: Awaited<ReturnType<PoSqliteService['open']>> | undefined;
  try {
    database = await ports.sqlite.open(ports.databaseFile, BACKGROUND_CONTEXT);
    return await buildNodeNetwork(ports, database);
  } catch (error) {
    if (database) await database.close();
    throw error instanceof Error ? error : new Error('Network setup failed', { cause: error });
  }
}

async function buildNodeNetwork(ports: NodeNetworkPorts, database: Awaited<ReturnType<PoSqliteService['open']>>) {
  await database.exec(
    'CREATE TABLE IF NOT EXISTS po_network_roster (network TEXT PRIMARY KEY, state_json TEXT NOT NULL)',
  );
  await database.exec(
    'CREATE TABLE IF NOT EXISTS po_network_lease (network TEXT PRIMARY KEY, lease_json TEXT NOT NULL)',
  );
  await database.exec(
    'CREATE TABLE IF NOT EXISTS po_network_nonce (host TEXT NOT NULL, nonce TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(host, nonce))',
  );
  await database.exec(
    'CREATE TABLE IF NOT EXISTS po_network_genesis (network TEXT PRIMARY KEY, envelope_json TEXT NOT NULL)',
  );
  const saved = await database.get<{ state_json: string }>(
    'SELECT state_json FROM po_network_roster WHERE network = ?',
    ports.networkId,
  );
  let roster: NetworkRosterState & { syncedAt?: number; snapshot?: FederationRoster; voterChange?: 'pending-quorum' } =
    saved ? JSON.parse(saved.state_json) : initialRosterState(ports.networkId);
  let unlinked = false;
  const fresh = () => !unlinked && rosterAuthorityFresh(roster.syncedAt, ports.now());
  const authorityRoster = () => (fresh() ? roster : { ...roster, hosts: [], members: [] });
  const genesisRow = await database.get<{ envelope_json: string }>(
    'SELECT envelope_json FROM po_network_genesis WHERE network = ?',
    ports.networkId,
  );
  let genesisEnvelope: SignedFederationEnvelope<FederationRoster, 'po/roster/v1'> | undefined = genesisRow
    ? JSON.parse(genesisRow.envelope_json)
    : undefined;
  const directory = await createCapabilityDirectory(database);
  let ownManifest: FederationEnvelope<'po/capabilities/v1'> | undefined;
  let composition = '';
  let observedRevision: string | number | undefined;
  let lastManifestCheck = -Infinity;
  let publishedTo = '';
  const manifests = new Map<string, FederationCapabilities>();
  const manifestKeys = new Map<string, string>();
  // ponytail: unavailable display provenance survives this process only; persist it with the directory for restart continuity.
  const knownHosts = new Map(roster.hosts.map((host) => [host.hostId, host]));
  async function remember(envelope: unknown) {
    const payload = await verifyCapabilityManifest(envelope, roster, ports.now());
    if (!fresh() || !payload) return false;
    const previous = manifests.get(payload.hostId);
    if (!previous || previous.issuedAt <= payload.issuedAt) {
      manifests.set(payload.hostId, payload);
      manifestKeys.set(payload.hostId, roster.hosts.find((host) => host.hostId === payload.hostId)!.publicKey);
    }
    return true;
  }
  async function remote(hostId: string, operation: string, input?: unknown, signal?: AbortSignal): Promise<unknown> {
    if (!fresh()) return undefined;
    const host = roster.hosts.find((entry) => entry.hostId === hostId);
    const origins = hostOrigins(host?.endpoints ?? [], host && ports.tailcat?.origin(host.hostId));
    if (!origins.length || !ports.fetch || !ports.signHost) return undefined;
    const send = ports.fetch;
    const method = operation === 'capabilities' ? 'GET' : 'POST';
    const path = `/api/networks/${encodeURIComponent(ports.networkId)}/network/${operation}`;
    const body = method === 'GET' ? undefined : JSON.stringify(input);
    const issuedAt = ports.now();
    const payload = {
      networkId: ports.networkId,
      hostId: ports.hostId,
      destination: hostId,
      method,
      path,
      bodyHash: federationDigest(body ?? '', cliHost.webSecurityCrypto),
      nonce: crypto.randomUUID(),
      issuedAt,
      expiresAt: issuedAt + 60_000,
    };
    const proof = { tag: 'po/host-request/v1', payload, signature: ports.signHost(federationEnvelopeFields(payload)) };
    try {
      const response = await fetchFirstOrigin(origins, (origin) =>
        send(new URL(path, origin), {
          method,
          body,
          redirect: 'manual',
          signal: signal ?? AbortSignal.timeout(5000),
          headers: { 'x-po-host-proof': JSON.stringify(proof) },
        }),
      );
      return response.ok ? response.json() : undefined;
    } catch {
      // Directory and peer discovery are advisory. Keep the last verified state while a host is unreachable.
      return undefined;
    }
  }
  let refreshing: Promise<void> | undefined;
  function refreshCapabilities(): Promise<void> {
    return (refreshing ??= refreshCapabilityState().finally(() => {
      refreshing = undefined;
    }));
  }
  async function refreshCapabilityState() {
    if (!ports.capabilities || !ports.signCapabilities) return;
    if (
      !ownManifest ||
      observedRevision !== ports.capabilityRevision?.() ||
      ports.now() - lastManifestCheck >= 600_000
    ) {
      const loaded = await ports.capabilities();
      const fingerprint = JSON.stringify(loaded);
      if (!ownManifest || fingerprint !== composition || ownManifest.payload.expiresAt - ports.now() < 3600_000) {
        ownManifest = ports.signCapabilities(
          createCapabilityManifest({ ...loaded, hostId: ports.hostId, networkId: ports.networkId, now: ports.now() }),
        );
        composition = fingerprint;
        publishedTo = '';
      }
      observedRevision = ports.capabilityRevision?.();
      lastManifestCheck = ports.now();
    }
    if (!ownManifest) return;
    await remember(ownManifest);
    const elected = await coordinator();
    if (!elected) return;
    const destination = `${elected.candidate}:${elected.term}:${ownManifest.payload.issuedAt}`;
    if (destination !== publishedTo) {
      const accepted =
        elected.candidate === ports.hostId
          ? await directory.publish(ownManifest, roster, ports.now())
          : await remote(elected.candidate, 'directory.publish', ownManifest);
      if (accepted) publishedTo = destination;
    }
    const entries =
      elected.candidate === ports.hostId
        ? await directory.read(roster, ports.now())
        : await remote(elected.candidate, 'directory.read', { networkId: ports.networkId });
    if (Array.isArray(entries)) for (const envelope of entries) await remember(envelope);
  }
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(work: () => Promise<T>): Promise<T> {
    const result = queue.then(work);
    queue = result.catch(() => undefined);
    return result;
  }
  const anchored = () =>
    !!roster.snapshot &&
    verifiedGenesis(
      genesisEnvelope,
      roster.snapshot,
      ports.trust.issuerPublicKey,
      ports.now(),
      cliHost.webSecurityCrypto,
    );
  let votingReady = false;
  const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
  const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
  const modPow = (base: bigint, exponent: bigint, modulus: bigint): bigint => {
    let result = 1n;
    let b = ((base % modulus) + modulus) % modulus;
    let e = exponent;
    while (e > 0n) {
      if (e & 1n) result = (result * b) % modulus;
      e >>= 1n;
      b = (b * b) % modulus;
    }
    return result;
  };
  const bigintTo32Bytes = (value: bigint): Uint8Array => {
    const out = new Uint8Array(32);
    let current = value;
    for (let i = 31; i >= 0; i -= 1) {
      out[i] = Number(current & 0xffn);
      current >>= 8n;
    }
    return out;
  };
  function decodeKey(key: string): { kty: 'EC'; crv: 'P-256'; x: string; y: string } | null {
    try {
      const der = Result.getOrThrow(Base64Url.decode(key));
      if (!cliHost.hostCrypto.isP256Spki(der)) return null;
      if (der.byteLength === 91 && der[26] === 0x04) {
        return {
          kty: 'EC',
          crv: 'P-256',
          x: Base64Url.encode(der.subarray(27, 59)),
          y: Base64Url.encode(der.subarray(59, 91)),
        };
      }
      if (der.byteLength === 59 && (der[26] === 0x02 || der[26] === 0x03)) {
        const xBytes = der.subarray(27, 59);
        let x = 0n;
        for (const byte of xBytes) x = (x << 8n) | BigInt(byte);
        const ySquared = (x * x * x - 3n * x + P256_B) % P256_P;
        let y = modPow(ySquared, (P256_P + 1n) >> 2n, P256_P);
        if ((y & 1n) !== BigInt(der[26] & 1)) y = P256_P - y;
        return {
          kty: 'EC',
          crv: 'P-256',
          x: Base64Url.encode(xBytes),
          y: Base64Url.encode(bigintTo32Bytes(y)),
        };
      }
      return null;
    } catch {
      return null;
    }
  }
  const storage = await createSqliteElectionStorage(database, (network) => {
    const seed = genesisEnvelope?.payload;
    const state = seed && genesisState(seed, roster.hosts, decodeKey);
    if (network !== ports.networkId || !state || !anchored()) throw new Error('Trusted C9 genesis unavailable');
    return state;
  });
  const electionState = () => storage.transact(ports.networkId, (state) => ({ state, result: structuredClone(state) }));
  const voters = async () => {
    try {
      if (!anchored()) return [];
      const committed = committedVoters(await electionState());
      // An issuer's initial snapshot has no preceding history. A later join must replay first.
      if (roster.epoch === 1 || (committed.length === 1 && committed[0] === ports.hostId)) votingReady = true;
      return committed;
    } catch {
      return [];
    }
  };
  const configuration = createConfigurationService({
    network: ports.networkId,
    hostId: ports.hostId,
    storage,
    timing: ports.timing,
    now: () => ports.now(),
    trustedKey: (hostId) => {
      const key = fresh() ? roster.hosts.find((host) => host.hostId === hostId)?.publicKey : undefined;
      return key ? decodeKey(key) : null;
    },
    sign: async (tag, fields) => {
      if (!ports.signConfiguration || (tag !== 'po/roster-promise/v1' && tag !== 'po/roster-vote/v1'))
        throw new Error('Configuration signer unavailable');
      return ports.signConfiguration(tag, fields);
    },
    verify: async (key, _tag, bytes, signature) => {
      try {
        const sig = Result.getOrThrow(Base64Url.decode(signature));
        const cryptoKey = await globalThis.crypto.subtle.importKey(
          'jwk',
          key,
          { name: 'ECDSA', namedCurve: 'P-256' },
          false,
          ['verify'],
        );
        const sigBuf = sig.buffer.slice(sig.byteOffset, sig.byteOffset + sig.byteLength) as ArrayBuffer;
        const dataBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        return await globalThis.crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, cryptoKey, sigBuf, dataBuf);
      } catch {
        return false;
      }
    },
    verifyOwner: (change, authorization) => ports.verifyOwner?.(change, authorization) ?? Promise.resolve(false),
    send: (hostId, operation, input) =>
      hostId === ports.hostId ? handlers(true)(operation, input) : remote(hostId, operation, input),
    activated: async () => {
      await database.run('DELETE FROM po_network_lease WHERE network = ?', ports.networkId);
      relay?.close();
      relay = undefined;
      relayHost = undefined;
      retryAt = 0;
      await gateway.refresh();
      publishedTo = '';
      if (ports.campaign?.() !== false) await elect();
      await maintainRelay();
      await refreshCapabilities();
    },
  });
  const verifyVote = (vote: Vote) => {
    const key = roster.hosts.find((host) => host.hostId === vote.voter)?.publicKey;
    return (
      !!key &&
      verifyDeviceSignature(key, VOTE_TAG, voteFields(vote).map(String), vote.signature, cliHost.webSecurityCrypto)
    );
  };
  async function vote(input: Proposal) {
    if (
      !fresh() ||
      !(await voters()).includes(ports.hostId) ||
      !votingReady ||
      !roster.hosts.some((host) => host.hostId === ports.hostId)
    )
      return null;
    if (!roster.hosts.some((host) => host.hostId === input.candidate)) return null;
    const granted = await storage.transact(ports.networkId, (state) =>
      grantVote(state, ports.hostId, input, ports.now(), ports.timing),
    );
    return granted ? { ...granted, signature: ports.signVote(voteFields(granted)) } : null;
  }
  async function acceptLease(input: Lease) {
    if (!fresh() || !votingReady || !anchored()) return false;
    const admitted = await storage.mutate(
      ports.networkId,
      input,
      ports.now(),
      ports.timing,
      verifyVote,
      async (transaction) => {
        await transaction.run(
          'INSERT OR REPLACE INTO po_network_lease VALUES (?, ?)',
          ports.networkId,
          JSON.stringify(input),
        );
      },
    );
    if (admitted) {
      await maintainRelay();
      await gateway.refresh();
      publishedTo = '';
      await refreshCapabilities();
    }
    return admitted;
  }
  async function coordinator(): Promise<Lease | undefined> {
    if (!fresh()) return undefined;
    const row = await database.get<{ lease_json: string }>(
      'SELECT lease_json FROM po_network_lease WHERE network = ?',
      ports.networkId,
    );
    if (!row || !(await voters()).length || !votingReady) return undefined;
    const current: Lease = JSON.parse(row.lease_json);
    return storage.transact(ports.networkId, (state) => ({
      state,
      result: validLease(state, current, ports.now(), ports.timing, verifyVote) ? current : undefined,
    }));
  }
  async function elect() {
    if (!fresh()) return undefined;
    const committed = await voters();
    if (!votingReady || !committed.includes(ports.hostId) || !roster.hosts.some((host) => host.hostId === ports.hostId))
      return undefined;
    const now = ports.now();
    const current = await coordinator();
    if (current) return current;
    const input = await storage.transact(ports.networkId, (state) => ({
      state,
      result: {
        network: ports.networkId,
        epoch: committedEpoch(state),
        term: state.term + 1,
        candidate: ports.hostId,
        priority: 0,
        issuedAt: now,
        expiresAt: now + ports.timing.maxLeaseMs,
      },
    }));
    const votes: Vote[] = [];
    for (const host of roster.hosts.filter((entry) => committed.includes(entry.hostId))) {
      try {
        const answer = host.hostId === ports.hostId ? await vote(input) : await ports.requestVote?.(host.hostId, input);
        if (answer) votes.push(answer);
      } catch {
        /* Unavailable voters never count toward quorum. */
      }
    }
    const certificate: Lease = { ...input, votes };
    return (await acceptLease(certificate)) ? certificate : undefined;
  }
  async function rememberGenesis(envelope: SignedFederationEnvelope<FederationRoster, 'po/roster/v1'>) {
    if (
      !roster.snapshot ||
      !verifiedGenesis(
        envelope,
        roster.snapshot,
        ports.trust.issuerPublicKey,
        ports.now(),
        cliHost.webSecurityCrypto,
      ) ||
      !genesisState(envelope.payload, roster.hosts, decodeKey)
    )
      return false;
    const saved = await database.get<{ envelope_json: string }>(
      'INSERT OR IGNORE INTO po_network_genesis VALUES (?, ?) RETURNING envelope_json',
      ports.networkId,
      JSON.stringify(envelope),
    );
    if (!saved) return false;
    genesisEnvelope = structuredClone(envelope);
    votingReady = false;
    return true;
  }
  async function discoverGenesis() {
    if (
      genesisEnvelope ||
      (await database.get('SELECT network FROM po_network_voter WHERE network = ?', ports.networkId))
    )
      return;
    for (const host of roster.hosts) {
      if (host.hostId === ports.hostId) continue;
      try {
        const envelope = await remote(host.hostId, 'configuration.genesis', { network: ports.networkId });
        if (await rememberGenesis(envelope as SignedFederationEnvelope<FederationRoster, 'po/roster/v1'>)) return;
      } catch {
        /* Untrusted genesis replies never create election authority. */
      }
    }
  }
  async function seedRoster(envelope: SignedFederationEnvelope<FederationRoster, 'po/roster/v1'>) {
    if (!genesisEnvelope && genesisVoters(envelope.payload)) {
      const existing = await database.get('SELECT network FROM po_network_voter WHERE network = ?', ports.networkId);
      if (!existing) await rememberGenesis(envelope);
    }
  }
  async function catchUp() {
    await discoverGenesis();
    try {
      const committed = await voters();
      for (const id of committed) {
        if (id === ports.hostId) continue;
        try {
          if (await configuration.catchUp(id)) {
            votingReady = true;
            return;
          }
        } catch {
          /* A missing peer never grants voting authority. */
        }
      }
    } catch {
      /* No authoritative genesis: direct links remain available. */
    }
  }
  async function apply(envelope: SignedFederationEnvelope<FederationRoster, 'po/roster/v1'>) {
    if (
      envelope?.payload?.deletedAt !== undefined &&
      envelope.payload.networkId === ports.networkId &&
      envelope.payload.epoch > roster.epoch &&
      Number.isSafeInteger(envelope.payload.deletedAt) &&
      !envelope.payload.members.length &&
      !envelope.payload.hosts.length &&
      verifyEnvelope(ports.trust.issuerPublicKey, 'po/roster/v1', envelope, ports.now(), cliHost.webSecurityCrypto)
    ) {
      await unlinkNetwork();
      await ports.unlink?.('org-deleted');
      return roster;
    }
    return serial(async () => {
      if (unlinked) throw new Error('Network unlinked');
      const applied = applyRoster(roster, envelope, ports.trust, ports.now(), cliHost.webSecurityCrypto);
      const next = applied && {
        ...applied,
        voterChange: roster.voterChange,
        syncedAt: Math.min(ports.now(), envelope.payload.issuedAt),
        snapshot: envelope.payload,
      };
      if (!next) throw new Error('Roster refused');
      const activeVoters = await voters();
      if (activeVoters.some((id) => !next.hosts.some((host) => host.hostId === id)))
        next.voterChange = 'pending-quorum';
      await database.run(
        'INSERT OR REPLACE INTO po_network_roster VALUES (?, ?)',
        ports.networkId,
        JSON.stringify(next),
      );
      roster = next;
      if (!anchored()) votingReady = false;
      for (const host of roster.hosts) knownHosts.set(host.hostId, host);
      await seedRoster(envelope);
      await gateway.refresh();
      for (const hostId of channels.keys())
        if (!roster.hosts.some((host) => host.hostId === hostId && !next.rekeyedHostIds.includes(hostId)))
          channels.delete(hostId);
      await maintainRelay();
      await catchUp();
      // Never overwrite an established C9 voter configuration from a C6 snapshot.
      if (ports.campaign?.() !== false && (await voters()).includes(ports.hostId)) await elect();
      return roster;
    });
  }
  const channels = new Map<string, RosterPeerChannel>();
  const linkPorts = {
    crypto: cliHost.webSecurityCrypto,
    ...ports.peer,
    hostId: ports.hostId,
    now: () => ports.now(),
    roster: () => ({ networkId: roster.networkId, epoch: roster.epoch, hosts: authorityRoster().hosts }),
  };
  const peer = createRosterPeerLink(linkPorts);
  // This link only accepts a verified, single-use signed ephemeral offer from
  // the current roster. It never grants application authority or exposes a token.
  const relayPeer = createRosterPeerLink({
    ...linkPorts,
    authorize: async (challenge, hostId, networkId) =>
      networkId === ports.networkId && fresh() && admitNonce(hostId, 'relay:' + challenge, ports.now() + 90_000),
  });
  const network: Pick<typeof peer, 'connect' | 'accept'> = {
    async connect(hostId, token, exchange) {
      const channel = await peer.connect(hostId, token, exchange);
      channels.set(hostId, channel);
      return channel;
    },
    async accept(proof, token) {
      const accepted = await peer.accept(proof, token);
      channels.set(proof.payload.hostId, accepted.channel);
      return accepted;
    },
  };
  let relay: ReturnType<typeof connectNetworkRelay> | undefined;
  let relayHost: string | undefined;
  let relayKey: string | undefined;
  let attempts = 0;
  let retryAt = 0;
  let candidateIndex = 0;
  async function maintainRelay() {
    const elected = roster.epoch ? await coordinator() : undefined;
    const self = authorityRoster().hosts.find((host) => host.hostId === ports.hostId);
    const committed = roster.epoch ? await voters() : [];
    const candidates = roster.hosts.filter(
      (host) =>
        committed.includes(host.hostId) && host.hostId !== ports.hostId && hostOrigins(host.endpoints).length > 0,
    );
    const needsRelay = roster.hosts.some((host) => host.hostId !== ports.hostId && !hostOrigins(host.endpoints).length);
    if (!ports.relay || !self || (ports.relay.publicOrigin() && !needsRelay) || !candidates.length) {
      relay?.close();
      relay = undefined;
      relayHost = undefined;
      attempts = 0;
      retryAt = 0;
      return;
    }
    if (relay?.alive() && candidates.some((host) => host.hostId === relayHost && host.publicKey === relayKey)) {
      if (relay.admitted()) {
        attempts = 0;
        retryAt = 0;
      }
      return;
    }
    // A revoked or rotated gateway is closed immediately, even during backoff.
    relay?.close();
    if (ports.now() < retryAt) return;
    const known = attempts === 0 ? candidates.find((host) => host.hostId === elected?.candidate) : undefined;
    const candidate = known ?? candidates[candidateIndex % candidates.length];
    candidateIndex = (candidates.indexOf(candidate) + 1) % candidates.length;
    relayHost = candidate.hostId;
    relayKey = candidate.publicKey;
    const origins = hostOrigins(candidate.endpoints);
    // Each retry moves to the candidate's next endpoint, so an unreachable first address does not pin the relay.
    const origin = origins[attempts % origins.length];
    const backoff = 1_000 * 2 ** Math.min(attempts++, 9);
    retryAt = ports.now() + Math.min(300_000, Math.max(1_000, Math.round(backoff * (0.75 + Math.random() * 0.5))));
    const url = new URL(`/api/networks/${encodeURIComponent(ports.networkId)}/relay`, origin);
    url.protocol = 'wss:';
    const gatewayKey = candidate.publicKey;
    relay = connectNetworkRelay({
      ...ports.relay,
      crypto: cliHost.webSecurityCrypto,
      socket: ports.relay.socket ?? ((socketUrl, options) => new cliHost.drivers.WebSocket(socketUrl, options)),
      sleep: (ms, signal) => cliHost.sleep(ms, signal),
      logWarning: (message, error) => cliHost.run(Effect.logWarning(message, error)),
      url: url.toString(),
      networkId: ports.networkId,
      hostId: ports.hostId,
      gatewayHostId: candidate.hostId,
      now: () => ports.now(),
      acceptLease: async (value) => lease(value) && acceptLease(value),
      current: () =>
        fresh() &&
        roster.hosts.some((host) => host.hostId === ports.hostId) &&
        committed.includes(candidate.hostId) &&
        roster.hosts.some((host) => host.hostId === candidate.hostId && host.publicKey === gatewayKey),
      channels,
      peer: relayPeer,
      epoch: () => roster.epoch,
      hostKey: (hostId) => authorityRoster().hosts.find((host) => host.hostId === hostId)?.publicKey,
    });
  }
  const gateway = createNetworkGateway({
    networkId: ports.networkId,
    hostId: ports.hostId,
    now: () => ports.now(),
    roster: authorityRoster,
    maxClockSkewMs: ports.timing.maxClockSkewMs,
    coordinator,
  });
  function handlers(authorized: boolean) {
    const authorize = async () => authorized && fresh();
    return createNetworkRouter({
      'directory.publish': {
        validate: (value): value is NetworkOperations['directory.publish'] =>
          object(value) && value.tag === 'po/capabilities/v1',
        authorize,
        handle: (value) => directory.publish(value, roster, ports.now()),
      },
      'directory.read': {
        validate: (value): value is NetworkOperations['directory.read'] =>
          object(value) && value.networkId === ports.networkId,
        authorize,
        handle: () => directory.read(roster, ports.now()),
      },
      'roster.read': {
        validate: (value): value is NetworkOperations['roster.read'] =>
          object(value) && value.networkId === ports.networkId,
        authorize,
        handle: async () => roster,
      },
      'roster.apply': {
        validate: (value): value is NetworkOperations['roster.apply'] =>
          object(value) &&
          value.tag === 'po/roster/v1' &&
          object(value.payload) &&
          value.payload.networkId === ports.networkId,
        authorize,
        handle: apply,
      },
      'configuration.genesis': {
        validate: configurationValidators['configuration.genesis'],
        authorize,
        handle: async (input) => (input.network === ports.networkId && anchored() ? (genesisEnvelope ?? null) : null),
      },
      'configuration.promise': {
        validate: configurationValidators['configuration.promise'],
        authorize,
        handle: async (input) =>
          (await voters()).includes(ports.hostId) &&
          votingReady &&
          roster.hosts.some((host) => host.hostId === ports.hostId)
            ? configuration.promise(input)
            : null,
      },
      'configuration.accept': {
        validate: configurationValidators['configuration.accept'],
        authorize,
        handle: async (input) =>
          (await voters()).includes(ports.hostId) &&
          votingReady &&
          roster.hosts.some((host) => host.hostId === ports.hostId)
            ? configuration.accept(input)
            : null,
      },
      'configuration.activate': {
        validate: configurationValidators['configuration.activate'],
        authorize,
        handle: (input) => configuration.activate(input),
      },
      'configuration.history': {
        validate: configurationValidators['configuration.history'],
        authorize,
        handle: (input) => configuration.history(input),
      },
      'coordinator.vote': { validate: proposal, authorize, handle: vote },
      'coordinator.lease': { validate: lease, authorize, handle: acceptLease },
      'coordinator.mutate': {
        validate: (value): value is NetworkOperations['coordinator.mutate'] =>
          object(value) &&
          lease(value.lease) &&
          typeof value.operation === 'string' &&
          ports.mutations.has(value.operation) &&
          ports.mutations.get(value.operation)!.validate(value.input),
        authorize,
        handle: async (input) =>
          votingReady &&
          anchored() &&
          storage.mutate(ports.networkId, input.lease, ports.now(), ports.timing, verifyVote, (transaction) =>
            ports.mutations.get(input.operation)!.apply(transaction, input.input),
          ),
      },
    });
  }
  async function admitNonce(hostId: string, nonce: string, expiresAt: number) {
    return database.transaction(async (transaction) => {
      await transaction.run('DELETE FROM po_network_nonce WHERE expires_at < ?', ports.now());
      return !!(await transaction.get(
        'INSERT INTO po_network_nonce VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING nonce',
        hostId,
        nonce,
        expiresAt,
      ));
    });
  }
  async function authorizeHostOperation(request: Request, operation: string): Promise<boolean> {
    if (!fresh()) return false;
    if (
      ![
        'roster.read',
        'configuration.genesis',
        'configuration.promise',
        'configuration.accept',
        'configuration.activate',
        'configuration.history',
        'coordinator.vote',
        'coordinator.lease',
        'directory.discover',
        'directory.publish',
        'directory.read',
        'capabilities',
        'tailcat.exchange',
      ].includes(operation)
    )
      return false;
    try {
      const envelope = JSON.parse(request.headers.get('x-po-host-proof') ?? 'null');
      const host = roster.hosts.find((entry) => entry.hostId === envelope?.payload?.hostId);
      if (
        !host ||
        (operation === 'directory.discover' && !directoryHost(host.hostId)) ||
        ([
          'coordinator.vote',
          'coordinator.lease',
          'configuration.promise',
          'configuration.accept',
          'configuration.activate',
        ].includes(operation) &&
          !(await voters()).includes(host.hostId))
      )
        return false;
      if (
        !verifyHostProof(
          host.publicKey,
          envelope,
          {
            networkId: ports.networkId,
            hostId: host.hostId,
            destination: ports.hostId,
            method: request.method,
            path: new URL(request.url).pathname,
            bodyHash: federationDigest(await request.text(), cliHost.webSecurityCrypto),
          },
          ports.now(),
          cliHost.webSecurityCrypto,
        )
      )
        return false;
      return admitNonce(host.hostId, envelope.payload.nonce, envelope.payload.expiresAt);
    } catch {
      return false;
    }
  }
  const maxHostBodyBytes = 8 * 1024 * 1024;
  function gatewayTarget(method: string, path: string) {
    return (
      (method === 'GET' && path === '/api/plugins/gateway/catalog') ||
      (method === 'POST' && path === '/api/plugins/gateway/calls') ||
      // Same-owner computers link their sessions without the phone. The package still gates messages on shared groups.
      (method === 'POST' && path === '/api/plugins/session-peer/control')
    );
  }
  // Issuer-enrolled Cloud can discover the owner's explicitly grouped sessions only.
  // Never extend this exception to tailcat, messaging or provider selection.
  function directoryResponse(callerHost: string, input: unknown): Response {
    if (
      closing ||
      !directoryHost(callerHost) ||
      !fresh() ||
      !object(input) ||
      input.kind !== 'sessions' ||
      typeof input.workspaceId !== 'string' ||
      !Array.isArray(input.groupIds) ||
      input.groupIds.length > 64 ||
      input.groupIds.some((id) => typeof id !== 'string' || !/^g[a-f0-9]{64}$/u.test(id))
    )
      return Response.json({ sessions: [] });
    const groups = new Set(input.groupIds);
    const sessions = (ports.directorySessions?.() ?? [])
      .filter((row) => row.workspaceId === input.workspaceId && row.groupIds.some((id) => groups.has(id)))
      .slice(0, 256)
      .map(({ sessionId, name }) => ({ sessionId, name }));
    return Response.json({ sessions }, { headers: { 'cache-control': 'no-store' } });
  }
  function directoryHost(hostId: string) {
    if (!fresh() || hostId === ports.hostId || roster.hostTrust?.[ports.hostId] !== 'device-pinned') return false;
    if (sameOwnerHost(hostId)) return true;
    const self = roster.hosts.find((host) => host.hostId === ports.hostId);
    const peer = roster.hosts.find((host) => host.hostId === hostId);
    return (
      roster.hostTrust?.[hostId] === 'issuer-cloud' &&
      self &&
      peer &&
      self.owner.issuer === peer.owner.issuer &&
      self.owner.subject === peer.owner.subject
    );
  }
  function sameOwnerHost(hostId: string) {
    if (!fresh()) return undefined;
    const self = roster.hosts.find((host) => host.hostId === ports.hostId);
    const host = roster.hosts.find((host) => host.hostId === hostId);
    return self &&
      host &&
      roster.hostTrust?.[ports.hostId] === 'device-pinned' &&
      roster.hostTrust?.[hostId] === 'device-pinned' &&
      self.owner.issuer === host.owner.issuer &&
      self.owner.subject === host.owner.subject
      ? host
      : undefined;
  }
  async function boundedHostBody(request: Request): Promise<string | undefined> {
    const reader = request.clone().body?.getReader();
    if (!reader) return '';
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > maxHostBodyBytes) {
          void reader.cancel();
          return undefined;
        }
        chunks.push(chunk.value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new TextDecoder().decode(bytes);
    } finally {
      reader.releaseLock();
    }
  }
  const hostRequests = {
    hosts: () =>
      roster.hosts
        .filter((host) => sameOwnerHost(host.hostId) && host.hostId !== ports.hostId)
        .map((host) => ({
          hostId: host.hostId,
          https: hostOrigins(host.endpoints).length > 0,
        })),
    async fetch(
      hostId: string,
      request: { method: string; path: string; body?: string; signal?: AbortSignal },
    ): Promise<Response | undefined> {
      const host = sameOwnerHost(hostId);
      const origins = hostOrigins(host?.endpoints ?? [], host && ports.tailcat?.origin(host.hostId));
      const send = ports.fetch;
      if (
        !origins.length ||
        !send ||
        !ports.signHost ||
        !gatewayTarget(request.method, request.path) ||
        (request.method === 'GET' && request.body !== undefined) ||
        new TextEncoder().encode(request.body ?? '').byteLength > maxHostBodyBytes
      )
        return undefined;
      const issuedAt = ports.now();
      const payload = {
        networkId: ports.networkId,
        hostId: ports.hostId,
        destination: hostId,
        method: request.method,
        path: request.path,
        bodyHash: federationDigest(request.body ?? '', cliHost.webSecurityCrypto),
        nonce: crypto.randomUUID(),
        issuedAt,
        expiresAt: issuedAt + 60_000,
      };
      try {
        const proof = JSON.stringify({
          tag: 'po/host-request/v1',
          payload,
          signature: ports.signHost(federationEnvelopeFields(payload)),
        });
        const signal = request.signal ?? AbortSignal.timeout(10_000);
        return await fetchFirstOrigin(origins, (origin) =>
          send(new URL(request.path, origin), {
            method: request.method,
            body: request.body,
            signal,
            redirect: 'manual',
            headers: { 'content-type': 'application/json', 'x-po-host-proof': proof },
          }),
        );
      } catch {
        return undefined;
      }
    },
    async verify(request: Request, pathPrefix: string): Promise<{ hostId: string } | undefined> {
      const url = new URL(request.url);
      // A package may only verify routes under its own mount, with or without the trailing slash.
      if (
        url.pathname.slice(0, url.pathname.lastIndexOf('/')) !== pathPrefix.replace(/\/$/u, '') ||
        url.search ||
        !gatewayTarget(request.method, url.pathname)
      )
        return undefined;
      try {
        const envelope = JSON.parse(request.headers.get('x-po-host-proof') ?? 'null');
        const host = sameOwnerHost(envelope?.payload?.hostId);
        const p = envelope?.payload;
        if (
          !host ||
          !p ||
          !Number.isSafeInteger(p.issuedAt) ||
          !Number.isSafeInteger(p.expiresAt) ||
          p.expiresAt <= p.issuedAt ||
          p.expiresAt - p.issuedAt > 60_000
        )
          return undefined;
        const body = await boundedHostBody(request);
        if (
          body === undefined ||
          sameOwnerHost(host.hostId)?.publicKey !== host.publicKey ||
          !verifyHostProof(
            host.publicKey,
            envelope,
            {
              networkId: ports.networkId,
              hostId: host.hostId,
              destination: ports.hostId,
              method: request.method,
              path: url.pathname,
              bodyHash: federationDigest(body, cliHost.webSecurityCrypto),
            },
            ports.now(),
            cliHost.webSecurityCrypto,
          )
        )
          return undefined;
        return (await admitNonce(host.hostId, p.nonce, p.expiresAt)) ? { hostId: host.hostId } : undefined;
      } catch {
        return undefined;
      }
    },
  };
  function answerTailcat(hostId: string, input: unknown) {
    if (!object(input) || typeof input.nodeKey !== 'string' || typeof input.exchangeKey !== 'string') return undefined;
    const address = ports.tailcat?.admit(hostId, input.nodeKey);
    const sealed = address === undefined ? undefined : sealTailcatRoute(input.exchangeKey, address);
    if (!sealed || !ports.signHost) return undefined;
    const issuedAt = ports.now();
    const payload = {
      networkId: ports.networkId,
      hostId: ports.hostId,
      destination: hostId,
      method: TAILCAT_ANSWER_METHOD,
      path: TAILCAT_EXCHANGE_PATH,
      bodyHash: federationDigest(`${sealed.key}.${sealed.iv}.${sealed.data}`, cliHost.webSecurityCrypto),
      // Bound to the requester's one-use exchange key, so an answer for one swap is refused by every other.
      nonce: federationDigest(input.exchangeKey, cliHost.webSecurityCrypto),
      issuedAt,
      expiresAt: issuedAt + 60_000,
    };
    return {
      sealed,
      proof: { tag: 'po/host-request/v1', payload, signature: ports.signHost(federationEnvelopeFields(payload)) },
    };
  }
  const nextTailcatSwap = new Map<string, number>();
  let tailcatSwapping: Promise<void> | undefined;
  /**
   * Swaps tailcat addresses with each same-owner peer over its https origins: this host's client key goes out in a
   * signed request, the peer's address comes back sealed to a one-use key and signed by the peer's roster key.
   */
  async function swapTailcat(tailcat: FederationTailcatPeers) {
    const peers = roster.hosts.filter((host) => host.hostId !== ports.hostId && sameOwnerHost(host.hostId));
    tailcat.retain(new Set(peers.map((host) => host.hostId)));
    const nodeKey = peers.length ? await tailcat.nodeKey() : undefined;
    if (nodeKey === undefined) return;
    for (const host of peers) {
      if (ports.now() < (nextTailcatSwap.get(host.hostId) ?? 0)) continue;
      nextTailcatSwap.set(host.hostId, ports.now() + TAILCAT_RETRY_MS);
      const exchange = tailcatExchangeKey();
      const answer = await remote(host.hostId, 'tailcat.exchange', { nodeKey, exchangeKey: exchange.publicKey });
      const sealed = object(answer) && object(answer.sealed) ? answer.sealed : undefined;
      if (
        !object(answer) ||
        !sealed ||
        sameOwnerHost(host.hostId)?.publicKey !== host.publicKey ||
        !verifyHostProof(
          host.publicKey,
          answer.proof,
          {
            networkId: ports.networkId,
            hostId: host.hostId,
            destination: ports.hostId,
            method: TAILCAT_ANSWER_METHOD,
            path: TAILCAT_EXCHANGE_PATH,
            nonce: federationDigest(exchange.publicKey, cliHost.webSecurityCrypto),
            bodyHash: federationDigest(
              `${String(sealed.key)}.${String(sealed.iv)}.${String(sealed.data)}`,
              cliHost.webSecurityCrypto,
            ),
          },
          ports.now(),
          cliHost.webSecurityCrypto,
        )
      )
        continue;
      const address = exchange.open(sealed);
      if (address !== undefined && (await tailcat.connect(host.hostId, address)))
        nextTailcatSwap.set(host.hostId, ports.now() + TAILCAT_REFRESH_MS);
    }
  }
  function refreshTailcat() {
    const tailcat = ports.tailcat;
    if (!tailcat || tailcatSwapping) return;
    tailcatSwapping = swapTailcat(tailcat)
      .catch(() => {
        ports.onNotice?.('Tailcat address exchange failed. Peer connections can still use HTTPS.');
      })
      .finally(() => {
        tailcatSwapping = undefined;
      });
  }
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let pollActive: Promise<void> | undefined;
  const stopPolling = async () => {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
    await pollActive;
  };
  let polling = false;
  let closing: Promise<void> | undefined;
  let syncing: Promise<NetworkRosterState> | undefined;
  async function unlinkNetwork() {
    unlinked = true;
    peer?.close();
    relayPeer.close();
    channels.clear();
    ports.tailcat?.retain(new Set());
    relay?.close();
    gateway.close();
    await queue;
    await database.exec(
      'DELETE FROM po_network_roster; DELETE FROM po_network_lease; DELETE FROM po_network_genesis; DELETE FROM po_network_nonce; DELETE FROM po_network_voter; DELETE FROM po_network_capabilities;',
    );
    roster = initialRosterState(ports.networkId);
  }
  async function syncRoster() {
    if (!ports.fetchRoster) throw new Error('Roster credentials unavailable');
    const envelope = await ports.fetchRoster();
    if (unlinked) throw new Error('Network unlinked');
    if (envelope?.payload?.epoch === roster.epoch) {
      const refreshed = applyRoster(
        { ...roster, epoch: roster.epoch - 1, term: -1 },
        envelope,
        ports.trust,
        ports.now(),
        cliHost.webSecurityCrypto,
      );
      const sameLegacy =
        refreshed &&
        JSON.stringify(refreshed.members) === JSON.stringify(roster.members) &&
        JSON.stringify(refreshed.hosts) === JSON.stringify(roster.hosts) &&
        JSON.stringify(refreshed.tombstones) === JSON.stringify(roster.tombstones);
      if (
        (!roster.snapshot && !sameLegacy) ||
        !refreshed ||
        (roster.snapshot &&
          JSON.stringify({
            ...roster.snapshot,
            issuedAt: envelope.payload.issuedAt,
            expiresAt: envelope.payload.expiresAt,
          }) !== JSON.stringify(envelope.payload))
      )
        throw new Error('Conflicting roster epoch');
      // Membership may be identical while local pins or issuer enrollment have changed.
      const next = {
        ...roster,
        hosts: refreshed.hosts,
        hostTrust: refreshed.hostTrust,
        suspended: refreshed.suspended,
        syncedAt: Math.min(ports.now(), envelope.payload.issuedAt),
        snapshot: envelope.payload,
      };
      await database.run(
        'INSERT OR REPLACE INTO po_network_roster VALUES (?, ?)',
        ports.networkId,
        JSON.stringify(next),
      );
      roster = next;
      for (const id of channels.keys()) if (!roster.hosts.some((h) => h.hostId === id)) channels.delete(id);
      await seedRoster(envelope);
      await catchUp();
      await maintainRelay();
      await gateway.refresh();
      if (ports.campaign?.() !== false && (await voters()).includes(ports.hostId)) await elect();
      await refreshCapabilities();
      refreshTailcat();
      return roster;
    }
    const applied = await apply(envelope);
    await refreshCapabilities();
    refreshTailcat();
    return applied;
  }
  return {
    network,
    directoryResponse,
    sessionDirectory: createFederatedDirectory({
      sources(sessionId) {
        if (closing || !fresh()) return [];
        const caller = ports.directorySessions?.().find((row) => row.sessionId === sessionId);
        if (!caller) return [];
        const { workspaceId, groupIds } = caller;
        return roster.hosts.flatMap((host) => {
          if (!directoryHost(host.hostId)) return [];
          return [
            {
              networkId: ports.networkId,
              hostId: host.hostId,
              workspaceId,
              generation: JSON.stringify([
                host.owner,
                host.publicKey,
                host.enrollmentGeneration,
                roster.epoch,
                caller.createdAt,
                groupIds,
              ]),
              read: async (signal: AbortSignal) => {
                const input = { kind: 'sessions' as const, workspaceId, groupIds };
                if (hostOrigins(host.endpoints, ports.tailcat?.origin(host.hostId)).length)
                  return remote(host.hostId, 'directory.discover', input, signal);
                return ports.discoverDirectory?.(
                  host.hostId,
                  { sessionId, parentGeneration: Date.parse(caller.createdAt), input },
                  signal,
                );
              },
            },
          ];
        });
      },
    }),
    hostRequests,
    async candidates(workspaceId: string, owner: FederationPrincipal, consents: readonly FederationProviderConsent[]) {
      await refreshCapabilities();
      return consentCandidates({
        manifests,
        roster: authorityRoster(),
        consents,
        workspaceId,
        owner,
        now: ports.now(),
      });
    },
    rosterHostIds: () => authorityRoster().hosts.map((host) => host.hostId),
    roster: () =>
      fresh()
        ? {
            hosts: roster.hosts.map(({ hostId, owner, enrollmentGeneration }) => ({
              issuerCloud: roster.hostTrust?.[hostId] === 'issuer-cloud',
              hostId,
              owner,
              enrollmentGeneration,
            })),
            expiresAt: roster.syncedAt! + FEDERATION_FRESHNESS.roster,
          }
        : undefined,
    async manifest(hostId: string) {
      await refreshCapabilities();
      const value = manifests.get(hostId);
      return fresh() &&
        value &&
        roster.hosts.some((host) => host.hostId === hostId && host.publicKey === manifestKeys.get(hostId)) &&
        ports.now() < value.expiresAt - 30_000
        ? value
        : undefined;
    },
    async providers(workspaceId: string, owner: FederationPrincipal, consents: readonly FederationProviderConsent[]) {
      await refreshCapabilities();
      for (const host of roster.hosts) {
        const value = manifests.get(host.hostId);
        if (
          host.hostId !== ports.hostId &&
          sameOwnerHost(host.hostId) &&
          host.owner.issuer === owner.issuer &&
          host.owner.subject === owner.subject &&
          (!value || ports.now() > value.expiresAt - 30_000)
        ) {
          try {
            await remember(await remote(host.hostId, 'capabilities'));
          } catch {
            // Retain the last verified manifest so expiry remains visible as unavailable.
          }
        }
      }
      return effectiveProviders({
        workspaceId,
        owner,
        localHostId: ports.hostId,
        local: manifests.get(ports.hostId),
        roster: { hosts: [...knownHosts.values()], hostTrust: roster.hostTrust ?? {} },
        manifests,
        consents,
        now: ports.now(),
      }).map((provider) => {
        if (provider.provenance === 'local') return provider;
        const host = roster.hosts.find((host) => host.hostId === provider.hostId);
        if (!host || host.publicKey !== manifestKeys.get(provider.hostId))
          return { ...provider, status: 'unavailable' as const, reason: 'host-removed' as const };
        if (!fresh()) return { ...provider, status: 'unavailable' as const, reason: 'roster-stale' as const };
        return provider;
      });
    },
    relayRetryState: () => ({ attempts, retryAt, admitted: relay?.admitted() ?? false }),
    acceptRelay: (socket: Parameters<typeof gateway.accept>[0], url: URL) => gateway.accept(socket, url),
    snapshot: () => roster,
    async recordPendingVoterChange() {
      roster = { ...roster, voterChange: 'pending-quorum' };
      await database.run(
        'INSERT OR REPLACE INTO po_network_roster VALUES (?, ?)',
        ports.networkId,
        JSON.stringify(roster),
      );
    },
    requestRelay: (...args: Parameters<NonNullable<typeof relay>['request']>) =>
      relay?.request(...args) ?? Promise.reject(new Error('Relay unavailable')),
    sendRelay: (frame: Parameters<NonNullable<typeof relay>['send']>[0]) => fresh() && (relay?.send(frame) ?? false),
    apply,
    configuration,
    elect,
    coordinator,
    async authorizeHost(token: string, hostId: string, networkId: string): Promise<boolean> {
      if (!fresh()) return false;
      try {
        const envelope = JSON.parse(token);
        const payload = envelope.payload;
        const host = roster.hosts.find((entry) => entry.hostId === hostId);
        if (
          !host ||
          networkId !== ports.networkId ||
          payload.networkId !== networkId ||
          payload.hostId !== hostId ||
          payload.destination !== ports.hostId ||
          payload.method !== 'LINK' ||
          payload.path !== '/api/network-link' ||
          typeof payload.nonce !== 'string' ||
          !payload.nonce ||
          !verifyEnvelope(host.publicKey, 'po/host-request/v1', envelope, ports.now(), cliHost.webSecurityCrypto)
        )
          return false;
        return admitNonce(hostId, payload.nonce, payload.expiresAt);
      } catch {
        return false;
      }
    },
    hostKey(hostId: string) {
      return authorityRoster().hosts.find((host) => host.hostId === hostId)?.publicKey;
    },
    async request(request: Request): Promise<Response | undefined> {
      const pathname = new URL(request.url).pathname;
      const path = parsePoResourcePath(pathname);
      const network = path.status === 'ok' && path.resource.kind === 'network' ? path.resource : undefined;
      const nested = network && /^\/network\/([^/]+)$/u.exec(network.rest);
      if (nested && network?.networkId !== ports.networkId)
        return Response.json({ error: 'Network not found' }, { status: 404 });
      const match = nested ?? /^\/api\/network\/([^/]+)$/.exec(pathname);
      if (!match) return undefined;
      if (request.method !== (match[1] === 'capabilities' ? 'GET' : 'POST'))
        return Response.json({ error: 'Method refused' }, { status: 405 });
      try {
        if (!fresh()) return Response.json({ error: 'Roster authority unavailable' }, { status: 401 });
        if (match[1] === 'directory.discover') {
          // The host proof attests the calling session's live groups, never another person's identity.
          const authority = roster;
          if (new URL(request.url).search || !(await authorizeHostOperation(request.clone(), match[1])))
            return Response.json({ error: 'Network proof refused' }, { status: 401 });
          const input: unknown = await request.json();
          if (authority !== roster) return Response.json({ sessions: [] });
          return directoryResponse(JSON.parse(request.headers.get('x-po-host-proof')!).payload.hostId, input);
        }
        if (match[1] === 'voters') {
          if (request.headers.has('x-po-host-proof') || !(await ports.verifyOwnerRequest?.(request.clone())))
            return Response.json({ error: 'Owner proof required' }, { status: 403 });
          const body: unknown = await request.json();
          if (!object(body) || !object(body.change) || typeof body.authorization !== 'string')
            return Response.json({ error: 'Invalid voter change' }, { status: 400 });
          const change = { ...body.change, signature: body.authorization };
          if (!isVoterAuthorization(change) || !(await ports.verifyOwner?.(change, body.authorization)))
            return Response.json({ error: 'Voter authorization refused' }, { status: 403 });
          if (!votingReady || !(await voters()).includes(ports.hostId))
            return Response.json({ error: 'Voting configuration unavailable' }, { status: 409 });
          return Response.json(await configuration.propose(change));
        }
        if (
          (match[1].startsWith('configuration.') ||
            ['directory.publish', 'directory.read', 'capabilities', 'tailcat.exchange'].includes(match[1])) &&
          !request.headers.has('x-po-host-proof')
        )
          return Response.json({ error: 'Host proof required' }, { status: 401 });
        const authorized = request.headers.has('x-po-host-proof')
          ? await authorizeHostOperation(request.clone(), match[1])
          : !!(await ports.verify(request.clone()));
        if (!authorized) return Response.json({ error: 'Network proof refused' }, { status: 401 });
        if (
          ((match[1].startsWith('configuration.') && match[1] !== 'configuration.genesis') ||
            match[1].startsWith('coordinator.')) &&
          !(await voters()).length
        )
          return Response.json({ error: 'Trusted C9 genesis unavailable' }, { status: 409 });
        if (match[1] === 'capabilities') {
          await refreshCapabilities();
          return ownManifest
            ? Response.json(ownManifest)
            : Response.json({ error: 'Manifest unavailable' }, { status: 503 });
        }
        if (match[1].startsWith('directory.')) {
          if ((await coordinator())?.candidate !== ports.hostId)
            return Response.json({ error: 'Not active gateway' }, { status: 409 });
          if (!request.headers.has('x-po-host-proof'))
            return Response.json({ error: 'Host proof required' }, { status: 401 });
          if (match[1] === 'directory.read') {
            const input = await request.json();
            if (!object(input) || input.networkId !== ports.networkId)
              return Response.json({ error: 'Network not found' }, { status: 404 });
            return Response.json(await directory.read(roster, ports.now()));
          }
          if (match[1] === 'directory.publish') {
            const envelope = await request.json();
            const proof = JSON.parse(request.headers.get('x-po-host-proof')!);
            if (!object(envelope) || !object(envelope.payload) || proof.payload.hostId !== envelope.payload.hostId)
              return Response.json({ error: 'Manifest host mismatch' }, { status: 403 });
            const accepted = await directory.publish(envelope, roster, ports.now());
            if (accepted) await remember(envelope);
            return Response.json(accepted);
          }
        }
        if (match[1] === 'tailcat.exchange') {
          const caller = sameOwnerHost(JSON.parse(request.headers.get('x-po-host-proof')!).payload.hostId);
          const answer = caller ? answerTailcat(caller.hostId, await request.json()) : undefined;
          return answer ? Response.json(answer) : Response.json({ error: 'Tailcat unavailable' }, { status: 404 });
        }
        return Response.json(await handlers(true)(match[1], await request.json()));
      } catch {
        return Response.json({ error: 'Network operation refused' }, { status: 403 });
      }
    },
    sync(): Promise<NetworkRosterState> {
      if (closing || unlinked) return Promise.reject(new Error(unlinked ? 'Network unlinked' : 'Network closed'));
      return (syncing ??= syncRoster().finally(() => {
        syncing = undefined;
      }));
    },
    startPolling(intervalMs = 30_000, onError: (error: unknown) => void) {
      if (polling || closing || unlinked) return;
      polling = true;
      let unavailableReported = false;
      const maintain = async () => {
        try {
          await catchUp();
          if ((await voters()).length && votingReady) await configuration.tick();
          else if (!unavailableReported) {
            unavailableReported = true;
            onError(new NonVotingNotice());
          }
          if (!unlinked) await this.sync();
        } catch (error) {
          if (!fresh()) {
            channels.clear();
            await maintainRelay();
            await gateway.refresh();
          }
          onError(error);
        }
        if (!unlinked) await refreshCapabilities();
      };
      const schedule = () => {
        if (unlinked || closing) return;
        pollTimer = setTimeout(() => {
          pollTimer = undefined;
          if (unlinked || closing) return;
          // SQLite and roster RPCs already admitted must settle before closing the database.
          pollActive = maintain()
            .catch(onError)
            .finally(() => {
              pollActive = undefined;
              schedule();
            });
        }, intervalMs);
      };
      schedule();
    },
    unlink: unlinkNetwork,
    close() {
      return (closing ??= (async () => {
        await stopPolling();
        peer?.close();
        relayPeer.close();
        relay?.close();
        gateway.close();
        await Promise.allSettled([syncing]);
        await queue;
        try {
          await refreshing;
          await tailcatSwapping;
        } finally {
          await database.close();
        }
      })());
    },
  };
}
