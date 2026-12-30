import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { FEDERATION_FRESHNESS, type FederationTag, type FederationValidity } from '@agimon-ai/po-web-security';
import { signEnvelope as rawSignEnvelope } from '@agimon-ai/po-web-security/deviceProof';

const signEnvelope = <T extends FederationValidity, Tag extends FederationTag>(
  k: Parameters<typeof rawSignEnvelope<T, Tag>>[0],
  tag: Tag,
  value: T,
) => rawSignEnvelope(k, tag, value, NodeWebSecurityCryptoLive);
import { describe, expect, it } from 'vitest';

import type { FederationCapabilities, FederationProviderConsent, FederationGrant } from '../src/schemas/federation';
import { splitConsentOperations } from '../src/schemas/federation';
import {
  validCapabilityOperations,
  consentCandidates,
  validateConsentGrants,
  createCapabilityDirectory,
  createCapabilityManifest,
  effectiveProviders,
  verifyCapabilityManifest,
} from '../src/services/capabilities.js';
import { rosterAuthorityFresh } from '../src/services/roster.js';

const now = 100_000;
const owner = { issuer: 'issuer', subject: 'owner' };
const foreign = { issuer: 'issuer', subject: 'other' };
const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const publicKey = key.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
const roster = { networkId: 'n', hosts: [{ hostId: 'b', publicKey }] };
const pkg = {
  name: 'calendar',
  version: '1',
  contractFingerprint: 'a'.repeat(64),
  operations: [{ scope: 'workspace' as const, names: ['list', 'create'] }],
};
function manifest(overrides: Partial<FederationCapabilities> = {}) {
  return {
    ...createCapabilityManifest({
      hostId: 'b',
      networkId: 'n',
      packages: [pkg],
      templates: [{ id: 'advanced', fingerprint: 'b'.repeat(64) }],
      now,
    }),
    ...overrides,
  };
}
const sign = (payload = manifest()) => signEnvelope(key.privateKey, 'po/capabilities/v1', payload);
function providers(
  options: {
    foreign?: boolean;
    consents?: FederationProviderConsent[];
    manifest?: FederationCapabilities;
    missing?: boolean;
    local?: FederationCapabilities;
    now?: number;
  } = {},
) {
  return effectiveProviders({
    workspaceId: 'w',
    owner,
    localHostId: 'a',
    local: options.local,
    roster: { hosts: [{ hostId: 'b', owner: options.foreign ? foreign : owner }] },
    manifests: options.missing ? new Map() : new Map([['b', options.manifest ?? manifest()]]),
    consents: options.consents ?? [],
    now: options.now ?? now,
  });
}
const consent: FederationProviderConsent = {
  workspaceId: 'w',
  providerHostId: 'b',
  packageName: 'calendar',
  owner,
  grants: [],
  createdAt: now,
  expiresAt: now + 100_000,
};

describe('C7 manifests', () => {
  it('preserves web plugin fingerprints and refuses tampering or malformed advertisements', async () => {
    const webPlugins = [{ packageName: 'calendar', pluginId: 'calendar', fingerprint: 'c'.repeat(64) }];
    const m = createCapabilityManifest({
      hostId: 'b',
      networkId: 'n',
      packages: [pkg],
      templates: [],
      webPlugins,
      now,
    });
    const envelope = sign(m);
    expect(await verifyCapabilityManifest(envelope, roster, now)).toEqual(m);
    webPlugins[0].fingerprint = 'd'.repeat(64);
    expect(m.webPlugins?.[0].fingerprint).toBe('c'.repeat(64));
    expect(await verifyCapabilityManifest({ ...envelope, payload: { ...m, webPlugins } }, roster, now)).toBeUndefined();
    for (const invalid of [
      [{ ...webPlugins[0], fingerprint: '' }],
      [{ ...webPlugins[0], pluginId: '' }],
      [webPlugins[0], webPlugins[0]],
    ]) {
      expect(await verifyCapabilityManifest(sign({ ...m, webPlugins: invalid }), roster, now)).toBeUndefined();
    }
  });
  it('creates a detached 24-hour manifest and verifies a real host signature', async () => {
    const m = manifest();
    expect(m.expiresAt - m.issuedAt).toBe(86_400_000);
    expect(await verifyCapabilityManifest(sign(m), roster, now)).toEqual(m);
    const deadline = m.expiresAt - FEDERATION_FRESHNESS.clockSkew;
    expect(await verifyCapabilityManifest(sign(m), roster, deadline - 1)).toEqual(m);
    expect(await verifyCapabilityManifest(sign(m), roster, deadline)).toBeUndefined();
    expect(await verifyCapabilityManifest(sign(m), roster, deadline + 1)).toBeUndefined();
  });
  it('never promotes a signed manifest past caller roster freshness or a host tombstone', async () => {
    const envelope = sign();
    // Adapters gate roster-derived authority before using the advisory C7 verifier.
    const admit = async (syncedAt: number | undefined, at: number, current = roster) =>
      rosterAuthorityFresh(syncedAt, at) ? verifyCapabilityManifest(envelope, current, at) : undefined;
    const deadline = now + FEDERATION_FRESHNESS.roster;
    expect(await admit(now, deadline - 1)).toBeDefined();
    expect(await admit(now, deadline)).toBeUndefined();
    expect(await admit(now, deadline + 1)).toBeUndefined();
    expect(await admit(undefined, now)).toBeUndefined();
    expect(await admit(now, now, { ...roster, hosts: [] })).toBeUndefined();
    const expiredAt = manifest().expiresAt - FEDERATION_FRESHNESS.clockSkew;
    expect(await admit(expiredAt, expiredAt)).toBeUndefined();
  });
  it('rejects wrong tag, signature, current rekeyed host, eviction and network', async () => {
    const envelope = sign();
    const wrong = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const wrongKey = wrong.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
    expect(await verifyCapabilityManifest({ ...envelope, tag: 'po/grant/v1' }, roster, now)).toBeUndefined();
    expect(
      await verifyCapabilityManifest(signEnvelope(wrong.privateKey, 'po/capabilities/v1', manifest()), roster, now),
    ).toBeUndefined();
    expect(
      await verifyCapabilityManifest(envelope, { ...roster, hosts: [{ hostId: 'b', publicKey: wrongKey }] }, now),
    ).toBeUndefined();
    expect(await verifyCapabilityManifest(envelope, { ...roster, hosts: [] }, now)).toBeUndefined();
    expect(await verifyCapabilityManifest(envelope, { ...roster, networkId: 'other' }, now)).toBeUndefined();
  });
  it.each([
    { issuedAt: now + 30_001 },
    { issuedAt: 0, expiresAt: now },
    { expiresAt: now + 86_400_001 },
    { packages: [{ ...pkg, operations: [{ scope: 'workspace' as const, names: ['Bad'] }] }] },
    {
      packages: [
        {
          ...pkg,
          operations: [{ scope: 'workspace' as const, names: Array.from({ length: 65 }, (_, i) => `op${i}`) }],
        },
      ],
    },
    { packages: [{ ...pkg, contractFingerprint: 'invalid' }] },
  ])('rejects malformed or stale payload %j', async (override) => {
    expect(await verifyCapabilityManifest(sign(manifest(override)), roster, now)).toBeUndefined();
  });
  it('rejects arbitrary malformed JSON without throwing', async () => {
    for (const value of [null, {}, [], { payload: null }, { ...sign(), signature: 'bad' }])
      expect(await verifyCapabilityManifest(value, roster, now)).toBeUndefined();
  });
});

describe('effective providers', () => {
  it('offers hub B calendar to hub A workspace for the same owner', () => {
    expect(providers()).toMatchObject([
      { hostId: 'b', packageName: 'calendar', provenance: 'own', status: 'available' },
    ]);
  });
  it('requires matching owner/workspace consent for foreign hosts, and shows expired consent', () => {
    expect(providers({ foreign: true })).toEqual([]);
    expect(providers({ foreign: true, consents: [{ ...consent, workspaceId: 'other' }] })).toEqual([]);
    expect(providers({ foreign: true, consents: [{ ...consent, owner: foreign }] })).toEqual([]);
    expect(providers({ foreign: true, consents: [consent] })).toMatchObject([
      { provenance: 'consented', status: 'available' },
    ]);
    expect(providers({ foreign: true, consents: [consent], now: consent.expiresAt })).toMatchObject([
      { status: 'unavailable', reason: 'consent-expired' },
    ]);
  });
  it('retains last-known package names after manifest expiry', () => {
    expect(providers({ now: manifest().expiresAt })).toMatchObject([
      { packageName: 'calendar', status: 'unavailable', reason: 'manifest-expired' },
    ]);
  });
  it('omits never-seen own packages but retains missing consent-derived providers', () => {
    expect(providers({ missing: true })).toEqual([]);
    expect(providers({ missing: true, foreign: true, consents: [consent] })).toMatchObject([
      { packageName: 'calendar', operations: [], status: 'unavailable', reason: 'manifest-missing' },
    ]);
  });
  it('local packages win and returned operations are detached', () => {
    const local = manifest({ hostId: 'a' });
    const result = providers({ local });
    expect(result).toHaveLength(1);
    expect(result[0].provenance).toBe('local');
    result[0].operations[0].names.push('update');
    expect(local.packages[0].operations[0].names).toEqual(['list', 'create']);
  });
  it('sorts local, own, consented then host and package deterministically', () => {
    const result = effectiveProviders({
      workspaceId: 'w',
      owner,
      localHostId: 'a',
      local: manifest({ hostId: 'a', packages: [{ ...pkg, name: 'local' }] }),
      roster: {
        hosts: [
          { hostId: 'z', owner },
          { hostId: 'b', owner },
          { hostId: 'c', owner: foreign },
        ],
      },
      manifests: new Map([
        ['z', manifest({ hostId: 'z' })],
        ['b', manifest()],
        ['c', manifest({ hostId: 'c' })],
      ]),
      consents: [{ ...consent, providerHostId: 'c' }],
      now,
    });
    expect(result.map((p) => [p.provenance, p.hostId])).toEqual([
      ['local', 'a'],
      ['own', 'b'],
      ['own', 'z'],
      ['consented', 'c'],
    ]);
  });
});

describe('capability directory SQLite', () => {
  it('publishes newer only, survives recreation, isolates networks and rechecks expiry/current roster', async () => {
    const path = mkdtempSync(join(tmpdir(), 'po-capabilities-'));
    const platform = createNodePlatform();
    const database = await platform.sqlite.open(join(path, 'network.sqlite'), BACKGROUND_CONTEXT);
    try {
      const directory = await createCapabilityDirectory(database);
      const envelope = sign();
      expect(await directory.publish(envelope, roster, now)).toBe(true);
      expect(await directory.publish(sign(), roster, now)).toBe(false);
      expect(await directory.publish(sign(manifest({ issuedAt: now - 1 })), roster, now)).toBe(false);
      expect(await directory.publish({ ...sign(), signature: 'bad' }, roster, now)).toBe(false);
      expect(await (await createCapabilityDirectory(database)).read(roster, now)).toEqual([envelope]);
      expect(await directory.read({ ...roster, networkId: 'other' }, now)).toEqual([]);
      expect(await directory.read({ ...roster, hosts: [] }, now)).toEqual([]);
      expect(await directory.read({ ...roster, hosts: [{ hostId: 'b', publicKey: 'rekeyed' }] }, now)).toEqual([]);
      expect(await directory.read(roster, manifest().expiresAt)).toEqual([]);
      const newer = sign(manifest({ issuedAt: now + 1 }));
      expect(await directory.publish(newer, roster, now)).toBe(true);
      expect(await directory.read(roster, now)).toEqual([newer]);
    } finally {
      await database.close();
      rmSync(path, { recursive: true, force: true });
    }
  });
});

describe('consent helpers', () => {
  const grant: FederationGrant = {
    issuer: owner.issuer,
    subject: owner.subject,
    grantId: 'g',
    deviceKeyId: 'd',
    networkId: 'n',
    workspaceId: 'w',
    callingHostId: 'a',
    targetHostId: 'b',
    operations: ['list'],
    constraints: { package: 'calendar' },
    notBefore: now,
    issuedAt: now,
    expiresAt: now + 100_000,
    redelegable: false,
  };
  const write: FederationGrant = { ...grant, grantId: 'write', operations: ['create'], expiresAt: now + 90_000 };
  const input = { packageName: 'calendar', allowlist: ['list', 'get', 'history', 'create', 'update'] };
  it('splits unique sorted read/write sets deterministically', () => {
    expect(splitConsentOperations(['update', 'list', 'create', 'list', 'history', 'get'])).toEqual({
      read: ['get', 'history', 'list'],
      write: ['create', 'update'],
    });
  });
  it('requires one nonempty read grant and one nonempty write grant and returns minimum expiry', () => {
    expect(validateConsentGrants([grant, write], input)).toEqual({ ok: true, expiresAt: write.expiresAt });
    expect(validateConsentGrants([write, grant], input).ok).toBe(true);
    expect(validateConsentGrants([grant], input)).toEqual({ ok: false, error: 'invalid-grant-count' });
    for (const operations of [[], ['create', 'list'], ['unknown'], ['create', 'create'], ['list'], ['get']]) {
      expect(validateConsentGrants([grant, { ...write, operations }], input)).toEqual({
        ok: false,
        error: 'invalid-operations',
      });
    }
  });
  it('splits typed calendar route ids into read and write grants and refuses mixed grants', () => {
    const read = ['calendar.workspace.list', 'calendar.workspace.get', 'calendar.workspace.history'];
    const writes = ['calendar.workspace.create', 'calendar.workspace.update', 'calendar.workspace.action'];
    const typedInput = { ...input, allowlist: [...read, ...writes] };
    expect(
      validateConsentGrants(
        [
          { ...grant, operations: read },
          { ...write, operations: writes },
        ],
        typedInput,
      ),
    ).toEqual({ ok: true, expiresAt: write.expiresAt });
    expect(
      validateConsentGrants(
        [
          { ...grant, operations: [read[0], writes[0]] },
          { ...write, operations: [writes[1]] },
        ],
        typedInput,
      ),
    ).toEqual({ ok: false, error: 'invalid-operations' });
    expect(validateConsentGrants([grant, write], input).ok).toBe(true);
  });

  it('binds both signed grants to the package and same principal/host/workspace scope', () => {
    for (const constraints of [{}, { package: 'other' }] as FederationGrant['constraints'][]) {
      expect(validateConsentGrants([grant, { ...write, constraints }], input)).toEqual({
        ok: false,
        error: 'package-mismatch',
      });
    }
    for (const field of [
      'issuer',
      'subject',
      'networkId',
      'deviceKeyId',
      'callingHostId',
      'targetHostId',
      'workspaceId',
    ]) {
      expect(validateConsentGrants([grant, { ...write, [field]: 'different' }], input)).toEqual({
        ok: false,
        error: 'scope-mismatch',
      });
    }
  });
  it('offers only fresh foreign workspace packages not currently consented', () => {
    const input = {
      manifests: new Map([['b', manifest()]]),
      roster: { hosts: [{ hostId: 'b', owner: foreign }] },
      consents: [],
      workspaceId: 'w',
      owner,
      now,
    };
    expect(consentCandidates(input)).toEqual([
      {
        hostId: 'b',
        packageName: 'calendar',
        version: '1',
        operations: ['create', 'list'],
        manifestExpiresAt: manifest().expiresAt,
      },
    ]);
    expect(consentCandidates({ ...input, roster: { hosts: [{ hostId: 'b', owner }] } })).toEqual([]);
    expect(consentCandidates({ ...input, roster: { hosts: [] } })).toEqual([]);
    expect(consentCandidates({ ...input, now: manifest().expiresAt })).toEqual([]);
    expect(consentCandidates({ ...input, consents: [consent] })).toEqual([]);
    expect(consentCandidates({ ...input, consents: [{ ...consent, expiresAt: now }] })).toHaveLength(1);
    expect(
      consentCandidates({
        ...input,
        manifests: new Map([
          ['b', manifest({ packages: [{ ...pkg, operations: [{ scope: 'host', names: ['list'] }] }] })],
        ]),
      }),
    ).toEqual([]);
  });
});

it('refuses retired global capability scopes rather than translating them', () => {
  expect(validCapabilityOperations([{ scope: 'global', names: ['list'] }])).toBe(false);
  expect(validCapabilityOperations([{ scope: 'host', names: ['list'] }])).toBe(true);
});

describe('classified provider trust', () => {
  const input = {
    owner,
    workspaceId: 'w',
    localHostId: 'a',
    local: undefined,
    now,
    manifests: new Map([['b', manifest()]]),
    consents: [],
    roster: { hosts: [{ hostId: 'b', owner }] },
  };
  it.each(['issuer-member', 'issuer-cloud'] as const)('requires C5 for same-person %s', (tier) => {
    const classified = { ...input, roster: { ...input.roster, hostTrust: { b: tier } } };
    expect(effectiveProviders(classified)).toEqual([]);
    expect(consentCandidates(classified)).toMatchObject([{ hostId: 'b', packageName: 'calendar' }]);
    const granted = { ...classified, consents: [consent] };
    expect(effectiveProviders(granted)).toMatchObject([{ provenance: 'consented', status: 'available' }]);
    expect(consentCandidates(granted)).toEqual([]);
  });
  it('requires an explicit pin once classified and excludes quarantined or missing verdicts', () => {
    expect(
      effectiveProviders({ ...input, roster: { ...input.roster, hostTrust: { b: 'device-pinned' } } }),
    ).toMatchObject([{ provenance: 'own' }]);
    const excluded: Record<string, 'quarantined'>[] = [{}, { b: 'quarantined' }];
    for (const hostTrust of excluded) {
      const classified = { ...input, roster: { ...input.roster, hostTrust } };
      expect(effectiveProviders({ ...classified, consents: [consent] })).toEqual([]);
      expect(consentCandidates(classified)).toEqual([]);
    }
  });
});
