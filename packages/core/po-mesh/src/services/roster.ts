import { FEDERATION_FRESHNESS, type SignedFederationEnvelope } from '@agimon-ai/po-web-security';
import {
  resolveWebSecurityCrypto,
  verifyEnvelope,
  type WebSecurityCryptoInput,
  type WebSecurityCryptoService,
} from '@agimon-ai/po-web-security/deviceProof';

import type {
  FederationPrincipal,
  FederationRoster,
  FederationRosterHost,
  FederationRosterChange,
} from '../schemas/federation';
import { federationEnrollmentGeneration } from '../schemas/federation';

export type HostTrust = 'device-pinned' | 'issuer-cloud' | 'issuer-member' | 'quarantined';

export interface NetworkRosterState {
  /** Local verdicts only. Quarantined records are never published in hosts. */
  hostTrust?: Record<string, HostTrust>;
  /** Preserve prior verified bindings while a key is unavailable, without routing to them. */
  suspended?: FederationRosterHost[];
  networkId: string;
  epoch: number;
  deletedAt?: number;
  /** C6 removal never bypasses the committed C9 quorum. */
  voterChange?: 'pending-quorum';
  members: FederationRoster['members'];
  hosts: FederationRosterHost[];
  tombstones: string[];
  /** Greatest refused enrollment for each stable host ID. Legacy tombstones mean generation 1. */
  removedEnrollments?: { hostId: string; generation: number }[];
  term: number;
  termChurnCount: number;
  termChurn: boolean;
  termChangesAt: number[];
}

export interface RosterTrust {
  issuerPublicKey: string;
  /** Deployment policy. Without mixed-roster policy, legacy callers still require pins. */
  cloud?: { hostId: string; issuer: string; origin: string };
  /** Independently authenticated enrollment, never a device pin. */
  memberDevice?(
    hostId: string,
    person: FederationPrincipal,
    keyId: string,
    roster: FederationRoster,
  ): string | undefined;
  /** Local pin, never a key supplied by the incoming roster or issuer. */
  pinnedDevice(hostId: string, person: FederationPrincipal, keyId: string): string | undefined;
}

export interface RosterEnrollment {
  networkId: string;
  epoch: number;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
  devices: (FederationPrincipal & { keyId: string; publicKey: string })[];
}

/** Separate issuer proof bound to this host's fresh request, never a key from the host record. */
export function verifyRosterEnrollment(
  entry: SignedFederationEnvelope<RosterEnrollment, 'po/roster/v1'>,
  issuerPublicKey: string,
  request: { networkId: string; nonce: string; epoch: number; issuer: string },
  now: number,
  crypto: WebSecurityCryptoInput,
): NonNullable<RosterTrust['memberDevice']> {
  const p = entry.payload;
  if (
    !verifyEnvelope(issuerPublicKey, 'po/roster/v1', entry, now, crypto) ||
    !rosterAuthorityFresh(p.issuedAt, now) ||
    p.networkId !== request.networkId ||
    p.nonce !== request.nonce ||
    p.epoch !== request.epoch ||
    !Array.isArray(p.devices)
  )
    throw new Error('Invalid roster enrollment proof');
  const keys = new Map<string, string>();
  for (const device of p.devices) {
    const id = JSON.stringify([device.subject, device.keyId]);
    if (
      device.issuer !== request.issuer ||
      typeof device.subject !== 'string' ||
      !device.subject ||
      typeof device.keyId !== 'string' ||
      !device.keyId ||
      device.keyId === 'issuer-roster' ||
      typeof device.publicKey !== 'string' ||
      !device.publicKey ||
      keys.has(id)
    )
      throw new Error('Invalid roster enrollment device');
    keys.set(id, device.publicKey);
  }
  return (_, person, keyId, roster) =>
    person.issuer === request.issuer && roster.networkId === p.networkId && roster.epoch === p.epoch
      ? keys.get(JSON.stringify([person.subject, keyId]))
      : undefined;
}

/** Last successful issuer sync is authority only inside the bounded offline window. */
export function rosterAuthorityFresh(syncedAt: number | undefined, now: number): boolean {
  return (
    syncedAt !== undefined &&
    Number.isSafeInteger(syncedAt) &&
    syncedAt >= 0 &&
    Number.isSafeInteger(now) &&
    now >= 0 &&
    syncedAt <= now + FEDERATION_FRESHNESS.clockSkew &&
    now - syncedAt < FEDERATION_FRESHNESS.roster
  );
}

/** Durable roster decisions use the issuer snapshot for freshness, not record expiry.
 * ponytail: a compromised still-pinned owner key can backdate records until it is unpinned.
 */
function verifyRosterRecord(
  key: string,
  entry: SignedFederationEnvelope<FederationRosterHost | FederationRosterChange, 'po/roster/v1'>,
  now: number,
  crypto: WebSecurityCryptoService,
): boolean {
  const { issuedAt, expiresAt } = entry.payload;
  return (
    Number.isSafeInteger(issuedAt) &&
    Number.isSafeInteger(expiresAt) &&
    issuedAt <= now + FEDERATION_FRESHNESS.clockSkew &&
    expiresAt >= issuedAt &&
    verifyEnvelope(key, 'po/roster/v1', entry, Math.min(now, expiresAt - FEDERATION_FRESHNESS.clockSkew - 1), crypto)
  );
}

export function initialRosterState(networkId: string): NetworkRosterState {
  if (!networkId) throw new Error('Invalid network');
  return {
    networkId,
    epoch: 0,
    members: [],
    hosts: [],
    tombstones: [],
    term: 0,
    termChurnCount: 0,
    termChurn: false,
    termChangesAt: [],
  };
}

function samePerson(a: FederationPrincipal, b: FederationPrincipal): boolean {
  return a.issuer === b.issuer && a.subject === b.subject;
}

/** Pure, fail-closed C6 application. Persist the returned state before publishing it.
 * Missing members remove their hosts even if an issuer includes an old host entry.
 * Tombstones permanently fence an enrollment, never rotate the stable host ID.
 */
export function applyRoster(
  state: NetworkRosterState,
  envelope: SignedFederationEnvelope<FederationRoster, 'po/roster/v1'>,
  trust: RosterTrust,
  now: number,
  crypto: WebSecurityCryptoInput,
): (NetworkRosterState & { rekeyedHostIds: string[] }) | undefined {
  const service = resolveWebSecurityCrypto(crypto);
  try {
    if (!verifyEnvelope(trust.issuerPublicKey, 'po/roster/v1', envelope, now, service)) return undefined;
    const roster = envelope.payload;
    if (
      roster.networkId !== state.networkId ||
      !rosterAuthorityFresh(roster.issuedAt, now) ||
      !Number.isSafeInteger(roster.epoch) ||
      roster.epoch <= state.epoch ||
      !Array.isArray(roster.members) ||
      !Array.isArray(roster.hosts) ||
      !Array.isArray(roster.changes) ||
      (roster.deletedAt !== undefined &&
        (!Number.isSafeInteger(roster.deletedAt) ||
          roster.deletedAt < 0 ||
          roster.deletedAt > now + FEDERATION_FRESHNESS.clockSkew ||
          roster.members.length !== 0 ||
          roster.hosts.length !== 0)) ||
      (state.deletedAt !== undefined && roster.deletedAt !== state.deletedAt)
    )
      return undefined;
    const memberIds = new Set<string>();
    for (const member of roster.members) {
      if (
        typeof member.principal.issuer !== 'string' ||
        !member.principal.issuer ||
        typeof member.principal.subject !== 'string' ||
        !member.principal.subject ||
        !['owner', 'admin', 'member'].includes(member.role)
      )
        return undefined;
      const id = JSON.stringify([member.principal.issuer, member.principal.subject]);
      if (memberIds.has(id)) return undefined;
      memberIds.add(id);
    }
    const removed = new Map(
      state.removedEnrollments?.map((row) => [row.hostId, row.generation]) ??
        state.tombstones.map((hostId) => [hostId, 1]),
    );
    const refused = (host: FederationRosterHost) =>
      federationEnrollmentGeneration(host.enrollmentGeneration) <= (removed.get(host.hostId) ?? 0);
    const hosts: FederationRosterHost[] = [];
    const seen = new Map<string, FederationRosterHost>();
    const verdicts = new Map<string, HostTrust>();
    const suspended: FederationRosterHost[] = [];
    for (const entry of roster.hosts) {
      const host = entry.payload;
      if (
        typeof host.hostId !== 'string' ||
        !host.hostId ||
        typeof host.deviceKeyId !== 'string' ||
        !host.deviceKeyId ||
        seen.has(host.hostId) ||
        !federationEnrollmentGeneration(host.enrollmentGeneration) ||
        refused(host) ||
        host.networkId !== state.networkId ||
        typeof host.publicKey !== 'string' ||
        !host.publicKey ||
        typeof host.voter !== 'boolean' ||
        typeof host.owner.issuer !== 'string' ||
        !host.owner.issuer ||
        typeof host.owner.subject !== 'string' ||
        !host.owner.subject ||
        entry.tag !== 'po/roster/v1' ||
        typeof entry.signature !== 'string' ||
        !entry.signature ||
        !Number.isSafeInteger(host.issuedAt) ||
        host.issuedAt < 0 ||
        !Number.isSafeInteger(host.expiresAt) ||
        host.expiresAt < host.issuedAt ||
        host.issuedAt > now + FEDERATION_FRESHNESS.clockSkew ||
        !Array.isArray(host.endpoints) ||
        !host.endpoints.every((endpoint) => typeof endpoint === 'string')
      )
        return undefined;
      seen.set(host.hostId, host);
      const { cloud } = trust;
      let key: string | undefined;
      let tier: HostTrust;
      if (host.deviceKeyId === 'issuer-roster' || host.hostId === cloud?.hostId) {
        if (
          !cloud ||
          host.deviceKeyId !== 'issuer-roster' ||
          host.hostId !== cloud.hostId ||
          host.owner.issuer !== cloud.issuer ||
          host.endpoints.length !== 1 ||
          host.endpoints[0] !== cloud.origin ||
          new URL(cloud.origin).protocol !== 'https:' ||
          new URL(cloud.origin).origin !== cloud.origin
        )
          return undefined;
        key = trust.issuerPublicKey;
        tier = 'issuer-cloud';
      } else {
        key = trust.pinnedDevice(host.hostId, host.owner, host.deviceKeyId);
        tier = 'device-pinned';
        if (!key) {
          if (!cloud && !trust.memberDevice) return undefined;
          key = trust.memberDevice?.(host.hostId, host.owner, host.deviceKeyId, roster);
          tier = key ? 'issuer-member' : 'quarantined';
        }
      }
      if (key && !verifyRosterRecord(key, entry, now, service)) return undefined;
      if (!roster.members.some((m) => samePerson(m.principal, host.owner))) continue;
      verdicts.set(host.hostId, tier);
      if (tier !== 'quarantined') hosts.push(structuredClone(host));
    }
    let term = state.term;
    let count = state.termChurnCount;
    const termChangesAt = state.termChangesAt.filter((time) => time > now - 60_000);
    const voterChanges = new Set<string>();
    const evictions = new Set<string>();
    const seenVoterChanges = new Set<string>();
    for (const entry of roster.changes) {
      const change = entry.payload;
      const host =
        hosts.find((h) => h.hostId === change.hostId) ??
        state.hosts.find((h) => h.hostId === change.hostId) ??
        state.suspended?.find((h) => h.hostId === change.hostId);
      if (
        change.networkId !== state.networkId ||
        typeof change.hostId !== 'string' ||
        !change.hostId ||
        !Number.isSafeInteger(change.epoch) ||
        change.epoch < 1 ||
        change.epoch > roster.epoch ||
        !federationEnrollmentGeneration(change.enrollmentGeneration)
      )
        return undefined;
      if (change.change.kind === 'term') {
        if (
          !host ||
          !hosts.includes(host) ||
          change.epoch !== roster.epoch ||
          change.signerKeyId !== host.hostId ||
          !host.voter ||
          !verifyEnvelope(host.publicKey, 'po/roster/v1', entry, now, service) ||
          !Number.isSafeInteger(change.change.term) ||
          change.change.term <= term
        )
          return undefined;
        term = change.change.term;
        count++;
        termChangesAt.push(now);
      } else {
        const candidates =
          change.change.kind === 'evict'
            ? [...new Set([change.hostId, ...state.hosts.map((h) => h.hostId), ...hosts.map((h) => h.hostId)])]
            : [change.hostId];
        const authorized = roster.members
          .filter(
            (m) =>
              m.role === 'owner' || (change.change.kind === 'evict' && !!host && samePerson(m.principal, host.owner)),
          )
          .some((m) =>
            (m.role === 'owner' ? candidates : [change.hostId]).some((hostId) => {
              if (change.signerKeyId === 'issuer-roster') return false;
              const key =
                trust.pinnedDevice(hostId, m.principal, change.signerKeyId) ??
                trust.memberDevice?.(hostId, m.principal, change.signerKeyId, roster);
              return !!key && verifyRosterRecord(key, entry, now, service);
            }),
          );
        if (!authorized) {
          // An unverifiable eviction of a wholly unknown host has no effect.
          // The issuer can already withhold history. Do not block a new joiner.
          if (change.change.kind === 'evict' && !host) continue;
          return undefined;
        }
        if (change.change.kind === 'evict') {
          const generation = federationEnrollmentGeneration(change.enrollmentGeneration);
          const id = JSON.stringify([change.hostId, generation]);
          if (evictions.has(id)) return undefined;
          evictions.add(id);
          removed.set(change.hostId, Math.max(removed.get(change.hostId) ?? 0, generation));
        } else if (change.change.kind === 'voter' && typeof change.change.voter === 'boolean') {
          if (seenVoterChanges.has(change.hostId)) return undefined;
          seenVoterChanges.add(change.hostId);
          if (change.epoch <= state.epoch) continue;
          voterChanges.add(change.hostId);
          const next = hosts.find((h) => h.hostId === change.hostId);
          if (!next || next.voter !== change.change.voter) return undefined;
        } else return undefined;
      }
    }
    for (const old of [...state.hosts, ...(state.suspended ?? [])]) {
      if (verdicts.get(old.hostId) === 'quarantined' && !refused(old)) {
        const candidate = seen.get(old.hostId)!;
        if (
          !samePerson(candidate.owner, old.owner) ||
          federationEnrollmentGeneration(candidate.enrollmentGeneration) !==
            federationEnrollmentGeneration(old.enrollmentGeneration)
        )
          return undefined;
        suspended.push(structuredClone(old));
        continue;
      }
      const next = hosts.find((h) => h.hostId === old.hostId);
      const removedPerson = !roster.members.some((m) => samePerson(m.principal, old.owner));
      if (next && !samePerson(next.owner, old.owner)) return undefined;
      if (next && next.voter !== old.voter && !voterChanges.has(old.hostId)) return undefined;
      if (
        next &&
        federationEnrollmentGeneration(next.enrollmentGeneration) !==
          federationEnrollmentGeneration(old.enrollmentGeneration) &&
        !refused(old)
      )
        return undefined;
      if (!next) {
        if (!removedPerson && !refused(old)) return undefined;
        removed.set(
          old.hostId,
          Math.max(removed.get(old.hostId) ?? 0, federationEnrollmentGeneration(old.enrollmentGeneration)),
        );
      }
    }
    return {
      rekeyedHostIds: hosts
        .filter((host) =>
          state.hosts.some(
            (old) =>
              old.hostId === host.hostId &&
              (old.publicKey !== host.publicKey ||
                federationEnrollmentGeneration(old.enrollmentGeneration) !==
                  federationEnrollmentGeneration(host.enrollmentGeneration)),
          ),
        )
        .filter((host) => !refused(host))
        .map((host) => host.hostId),
      networkId: state.networkId,
      epoch: roster.epoch,
      ...(roster.deletedAt !== undefined ? { deletedAt: roster.deletedAt } : {}),
      members: structuredClone(roster.members),
      hosts: hosts.filter((host) => !refused(host)),
      hostTrust: Object.fromEntries([...verdicts].filter(([id]) => !refused(seen.get(id)!))),
      ...(suspended.length ? { suspended } : {}),
      tombstones: [...removed.keys()].filter(
        (hostId) => !hosts.some((host) => host.hostId === hostId && !refused(host)),
      ),
      removedEnrollments: [...removed].map(([hostId, generation]) => ({ hostId, generation })),
      term,
      termChurnCount: count,
      termChurn: termChangesAt.length >= 3,
      termChangesAt,
    };
  } catch {
    // Malformed untrusted JSON is a refusal, never a partial application.
    return undefined;
  }
}
