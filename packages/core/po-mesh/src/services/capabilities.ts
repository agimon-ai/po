import { FEDERATION_FRESHNESS, federationEnvelopeFields, verifyAttestation } from '@agimon-ai/po-web-security/browser';
import { Effect } from 'effect';

import { MeshStorageError } from '../dataTypes/meshErrors.js';
import type {
  FederationCapabilities,
  FederationConsentCandidate,
  FederationGrant,
  FederationEnvelope,
  FederationPrincipal,
  FederationProvider,
  FederationProviderConsent,
} from '../schemas/federation';
import {
  FEDERATION_OPERATION_SCOPES,
  normalizeFederationOperations,
  splitConsentOperations,
} from '../schemas/federation';
import { runStorage, type NetworkDatabase } from './durableElection.js';

export interface CapabilityRoster {
  networkId: string;
  /** Current, non-evicted hosts only. */
  hosts: { hostId: string; publicKey: string }[];
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}
function fingerprint(value: unknown): boolean {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

/** Shared allowlist shape check. Package builders log and drop invalid declarations. */
export function validCapabilityOperations(
  value: unknown,
): value is FederationCapabilities['packages'][number]['operations'] {
  if (!Array.isArray(value) || value.length > 3) return false;
  const scopes = new Set<string>();
  return value.every((operation: unknown) => {
    if (!record(operation) || !FEDERATION_OPERATION_SCOPES.includes(String(operation.scope))) return false;
    const scope = String(operation.scope);
    if (scopes.has(scope)) return false;
    scopes.add(scope);
    return (
      Array.isArray(operation.names) &&
      operation.names.length <= 64 &&
      operation.names.every((name: unknown) => typeof name === 'string' && /^[a-z][a-z0-9.-]{0,63}$/.test(name)) &&
      new Set(operation.names).size === operation.names.length
    );
  });
}

export function createCapabilityManifest(input: {
  hostId: string;
  networkId: string;
  packages: FederationCapabilities['packages'];
  templates: FederationCapabilities['templates'];
  webPlugins?: FederationCapabilities['webPlugins'];
  now: number;
}): FederationCapabilities {
  return structuredClone({
    hostId: input.hostId,
    networkId: input.networkId,
    packages: input.packages,
    templates: input.templates,
    ...(input.webPlugins === undefined ? {} : { webPlugins: input.webPlugins }),
    issuedAt: input.now,
    expiresAt: input.now + FEDERATION_FRESHNESS.manifest,
  });
}

/** Advisory only. Always binds the signature to the current roster key. */
export async function verifyCapabilityManifest(
  envelope: unknown,
  roster: CapabilityRoster,
  now: number,
): Promise<FederationCapabilities | undefined> {
  try {
    if (
      !record(envelope) ||
      Object.keys(envelope).sort().join(',') !== 'payload,signature,tag' ||
      envelope.tag !== 'po/capabilities/v1' ||
      !record(envelope.payload) ||
      typeof envelope.signature !== 'string'
    )
      return undefined;
    const p = envelope.payload;
    if (
      !text(p.hostId) ||
      p.networkId !== roster.networkId ||
      !Array.isArray(p.packages) ||
      !Array.isArray(p.templates)
    )
      return undefined;
    const host = roster.hosts.find((h) => h.hostId === p.hostId);
    if (
      !host ||
      ![now, p.issuedAt, p.expiresAt].every((v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)
    )
      return undefined;
    const payload = p as unknown as FederationCapabilities;
    if (
      payload.expiresAt <= payload.issuedAt ||
      payload.expiresAt - payload.issuedAt > FEDERATION_FRESHNESS.manifest ||
      payload.issuedAt > now + FEDERATION_FRESHNESS.clockSkew ||
      now >= payload.expiresAt - FEDERATION_FRESHNESS.clockSkew ||
      (p.notBefore !== undefined &&
        (typeof p.notBefore !== 'number' ||
          !Number.isSafeInteger(p.notBefore) ||
          p.notBefore < payload.issuedAt ||
          p.notBefore >= payload.expiresAt ||
          now < p.notBefore))
    )
      return undefined;
    const names = new Set<string>();
    for (const pkg of p.packages) {
      if (
        !record(pkg) ||
        !text(pkg.name) ||
        names.has(pkg.name) ||
        !text(pkg.version) ||
        !fingerprint(pkg.contractFingerprint) ||
        !validCapabilityOperations(pkg.operations)
      )
        return undefined;
      names.add(pkg.name);
    }
    if (p.webPlugins !== undefined) {
      if (!Array.isArray(p.webPlugins) || p.webPlugins.length > 1024) return undefined;
      const pluginPackages = new Set<string>();
      for (const plugin of p.webPlugins) {
        if (
          !record(plugin) ||
          !text(plugin.packageName) ||
          !text(plugin.pluginId) ||
          !fingerprint(plugin.fingerprint) ||
          pluginPackages.has(plugin.packageName)
        )
          return undefined;
        pluginPackages.add(plugin.packageName);
      }
    }
    const ids = new Set<string>();
    for (const template of p.templates) {
      if (!record(template) || !text(template.id) || ids.has(template.id) || !fingerprint(template.fingerprint))
        return undefined;
      ids.add(template.id);
    }
    if (
      !(await verifyAttestation(
        host.publicKey,
        'po/capabilities/v1',
        federationEnvelopeFields(payload),
        envelope.signature,
      ))
    )
      return undefined;
    return structuredClone({
      ...payload,
      packages: payload.packages.map((pkg) => ({ ...pkg, operations: normalizeFederationOperations(pkg.operations) })),
    });
  } catch {
    // Untrusted JSON, invalid keys and signatures fail closed.
    return undefined;
  }
}

interface ProviderRoster {
  hosts: { hostId: string; owner: FederationPrincipal }[];
  hostTrust?: import('./roster.js').NetworkRosterState['hostTrust'];
}

// Legacy snapshots predate trust tiers. A classified roster must explicitly pin an own device.
function providerTrust(roster: ProviderRoster, host: ProviderRoster['hosts'][number], owner: FederationPrincipal) {
  const tier = roster.hostTrust?.[host.hostId];
  if (roster.hostTrust !== undefined && tier !== 'device-pinned' && tier !== 'issuer-member' && tier !== 'issuer-cloud')
    return 'excluded';
  return samePerson(host.owner, owner) && (!tier || tier === 'device-pinned') ? 'own' : 'consent';
}

function samePerson(a: FederationPrincipal, b: FederationPrincipal): boolean {
  return a.issuer === b.issuer && a.subject === b.subject;
}

/** Pure provider selection, never an operation authorization decision. */
export function effectiveProviders(input: {
  workspaceId: string;
  owner: FederationPrincipal;
  localHostId: string;
  local: FederationCapabilities | undefined;
  roster: ProviderRoster;
  manifests: ReadonlyMap<string, FederationCapabilities>;
  consents: readonly FederationProviderConsent[];
  now: number;
}): FederationProvider[] {
  const result: FederationProvider[] = [];
  const localNames = new Set(input.local?.packages.map((p) => p.name));
  function add(
    hostId: string,
    manifest: FederationCapabilities | undefined,
    packageName: string,
    provenance: FederationProvider['provenance'],
    consent?: FederationProviderConsent,
  ) {
    if (provenance !== 'local' && localNames.has(packageName)) return;
    const pkg = manifest?.packages.find((p) => p.name === packageName);
    const reason =
      consent && input.now >= consent.expiresAt - FEDERATION_FRESHNESS.clockSkew
        ? 'consent-expired'
        : !manifest || !pkg
          ? 'manifest-missing'
          : input.now >= manifest.expiresAt - FEDERATION_FRESHNESS.clockSkew
            ? 'manifest-expired'
            : undefined;
    result.push({
      hostId,
      packageName,
      version: pkg?.version ?? '',
      operations: structuredClone(pkg?.operations ?? []),
      provenance,
      status: reason ? 'unavailable' : 'available',
      ...(reason ? { reason } : {}),
      ...(manifest ? { expiresAt: manifest.expiresAt } : {}),
    });
  }
  for (const pkg of input.local?.packages ?? []) add(input.localHostId, input.local, pkg.name, 'local');
  for (const host of input.roster.hosts) {
    if (host.hostId === input.localHostId) continue;
    const manifest = input.manifests.get(host.hostId);
    const trust = providerTrust(input.roster, host, input.owner);
    if (trust === 'excluded') continue;
    if (trust === 'own') {
      for (const pkg of manifest?.packages ?? []) add(host.hostId, manifest, pkg.name, 'own');
    } else {
      const consents = input.consents.filter(
        (c) =>
          c.workspaceId === input.workspaceId && c.providerHostId === host.hostId && samePerson(c.owner, input.owner),
      );
      const byPackage = new Map<string, FederationProviderConsent>();
      for (const consent of consents) {
        const previous = byPackage.get(consent.packageName);
        if (!previous || consent.createdAt > previous.createdAt) byPackage.set(consent.packageName, consent);
      }
      for (const consent of byPackage.values()) add(host.hostId, manifest, consent.packageName, 'consented', consent);
    }
  }
  const rank = { local: 0, own: 1, consented: 2 };
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return result.sort(
    (a, b) =>
      rank[a.provenance] - rank[b.provenance] || compare(a.hostId, b.hostId) || compare(a.packageName, b.packageName),
  );
}

/** Uses the same injected SQLite port as durable election, on Node or a DO. */
export const openCapabilityDirectory = Effect.fnUntraced(function* (storage: NetworkDatabase) {
  yield* Effect.tryPromise({
    try: () =>
      storage.exec(
        'CREATE TABLE IF NOT EXISTS po_network_capabilities (network TEXT NOT NULL, host TEXT NOT NULL, issued_at INTEGER NOT NULL, envelope_json TEXT NOT NULL, PRIMARY KEY (network, host))',
      ),
    catch: (cause) => new MeshStorageError({ cause }),
  }).pipe(Effect.uninterruptible);
  const directory = {
    async publish(envelope: unknown, roster: CapabilityRoster, now: number): Promise<boolean> {
      const payload = await verifyCapabilityManifest(envelope, roster, now);
      if (!payload) return false;
      return storage.transaction(async (transaction) => {
        const previous = await transaction.get<{ issued_at: number }>(
          'SELECT issued_at FROM po_network_capabilities WHERE network = ? AND host = ?',
          roster.networkId,
          payload.hostId,
        );
        if (previous && previous.issued_at >= payload.issuedAt) return false;
        await transaction.run(
          'INSERT OR REPLACE INTO po_network_capabilities (network, host, issued_at, envelope_json) VALUES (?, ?, ?, ?)',
          roster.networkId,
          payload.hostId,
          payload.issuedAt,
          JSON.stringify(envelope),
        );
        return true;
      });
    },
    async read(roster: CapabilityRoster, now: number): Promise<FederationEnvelope<'po/capabilities/v1'>[]> {
      const rows = await storage.all<{ envelope_json: string }>(
        'SELECT envelope_json FROM po_network_capabilities WHERE network = ? ORDER BY host',
        roster.networkId,
      );
      const result: FederationEnvelope<'po/capabilities/v1'>[] = [];
      for (const row of rows) {
        // Invalid, expired, evicted and rekeyed rows are never returned.
        let envelope: unknown;
        try {
          envelope = JSON.parse(row.envelope_json);
        } catch {
          continue;
        }
        if (await verifyCapabilityManifest(envelope, roster, now))
          result.push(envelope as FederationEnvelope<'po/capabilities/v1'>);
      }
      return result;
    },
  };
  return {
    publish: (...args: Parameters<typeof directory.publish>) =>
      Effect.tryPromise({
        try: () => directory.publish(...args),
        catch: (cause) => new MeshStorageError({ cause }),
      }).pipe(Effect.uninterruptible),
    read: (...args: Parameters<typeof directory.read>) =>
      Effect.tryPromise({
        try: () => directory.read(...args),
        catch: (cause) => new MeshStorageError({ cause }),
      }),
  };
});

export async function createCapabilityDirectory(storage: NetworkDatabase) {
  const directory = await runStorage(openCapabilityDirectory(storage));
  return {
    publish: (...args: Parameters<typeof directory.publish>) => runStorage(directory.publish(...args)),
    read: (...args: Parameters<typeof directory.read>) => runStorage(directory.read(...args)),
  };
}

/** Signature, device pin, expected request scope and G8 freshness remain adapter checks. */
export function validateConsentGrants(
  grants: readonly FederationGrant[],
  input: {
    packageName: string;
    allowlist: readonly string[];
  },
):
  | { ok: true; expiresAt: number }
  | { ok: false; error: 'invalid-grant-count' | 'invalid-operations' | 'scope-mismatch' | 'package-mismatch' } {
  if (grants.length !== 2) return { ok: false, error: 'invalid-grant-count' };
  const [first, second] = grants;
  if (grants.some((g) => !g.constraints || g.constraints.package !== input.packageName))
    return { ok: false, error: 'package-mismatch' };
  const fields = [
    'issuer',
    'subject',
    'networkId',
    'deviceKeyId',
    'callingHostId',
    'targetHostId',
    'workspaceId',
  ] as const;
  if (
    fields.some((field) => !text(first[field]) || first[field] !== second[field]) ||
    grants.some((g) => g.redelegable !== false)
  )
    return { ok: false, error: 'scope-mismatch' };
  const sets: ('read' | 'write')[] = [];
  const used = new Set<string>();
  for (const grant of grants) {
    if (!Array.isArray(grant.operations) || !grant.operations.length || !Number.isSafeInteger(grant.expiresAt))
      return { ok: false, error: 'invalid-operations' };
    for (const name of grant.operations) {
      if (!input.allowlist.includes(name) || used.has(name)) return { ok: false, error: 'invalid-operations' };
      used.add(name);
    }
    const split = splitConsentOperations(grant.operations);
    if (split.read.length && split.write.length) return { ok: false, error: 'invalid-operations' };
    sets.push(split.read.length ? 'read' : 'write');
  }
  if (sets[0] === sets[1]) return { ok: false, error: 'invalid-operations' };
  return { ok: true, expiresAt: Math.min(first.expiresAt, second.expiresAt) };
}

/** Already verified manifests only; no UI or operation authority is conferred. */
export function consentCandidates(input: {
  manifests: ReadonlyMap<string, FederationCapabilities>;
  roster: ProviderRoster;
  consents: readonly FederationProviderConsent[];
  workspaceId: string;
  owner: FederationPrincipal;
  now: number;
}): FederationConsentCandidate[] {
  const result: FederationConsentCandidate[] = [];
  for (const host of input.roster.hosts) {
    if (providerTrust(input.roster, host, input.owner) !== 'consent') continue;
    const manifest = input.manifests.get(host.hostId);
    if (!manifest || input.now >= manifest.expiresAt - FEDERATION_FRESHNESS.clockSkew) continue;
    for (const pkg of manifest.packages) {
      const names = pkg.operations.find((o) => o.scope === 'workspace')?.names;
      if (
        !names?.length ||
        input.consents.some(
          (c) =>
            c.workspaceId === input.workspaceId &&
            c.providerHostId === host.hostId &&
            c.packageName === pkg.name &&
            samePerson(c.owner, input.owner) &&
            input.now < c.expiresAt - FEDERATION_FRESHNESS.clockSkew,
        )
      )
        continue;
      result.push({
        hostId: host.hostId,
        packageName: pkg.name,
        version: pkg.version,
        operations: [...new Set(names)].sort(),
        manifestExpiresAt: manifest.expiresAt,
      });
    }
  }
  return result.sort((a, b) =>
    a.hostId < b.hostId
      ? -1
      : a.hostId > b.hostId
        ? 1
        : a.packageName < b.packageName
          ? -1
          : a.packageName > b.packageName
            ? 1
            : 0,
  );
}
