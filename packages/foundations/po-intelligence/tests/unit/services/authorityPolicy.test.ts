import { createHash } from 'node:crypto';

import {
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceInspectionHandle,
  type ProvenancedIntelligenceItem,
} from '@agimon-ai/po-core/intelligence';
import { describe, expect, it } from 'vitest';

import {
  assertInspectionHandleAuthority,
  buildIntelligenceAuthorityContext,
  canonicalAuthorityPayload,
  checkForkContextForDestination,
  createAuthorityPolicy,
  deriveCorrelatedAuthority,
  evaluatePreInferenceBarrier,
  IntelligenceAuthorityError,
  intersectPermittedDestinations,
  isDestinationAllowedForAudience,
  isOrganizationalDestination,
  mostRestrictiveAudience,
  restrictAudience,
  sameAuthorityPartition,
  sha256Hex,
  validateAuthorityContext,
} from '../../../src/exports';

const NOW = '2026-12-21T01:00:00.000Z';
const FUTURE = '2026-12-21T02:00:00.000Z';
const PAST = '2026-12-21T00:30:00.000Z';

function makePersonalAuthority(overrides?: { sessionGeneration?: string; permittedDestinations?: readonly string[] }) {
  const base = buildIntelligenceAuthorityContext({
    environmentKind: 'hosted',
    principal: { issuer: 'https://auth.example', subject: 'user-alice', identityKind: 'hosted' },
    partition: { kind: 'personal', localTenancy: 'default' },
    constituency: 'personal',
    sessionId: 'sess-alice',
    sessionGeneration: overrides?.sessionGeneration ?? 'gen-1',
    trustedAssistant: false,
    grants: ['calendar:read', 'tasks:read'],
    permittedDestinations: overrides?.permittedDestinations ?? ['private:placeholder'],
  });
  return buildIntelligenceAuthorityContext({
    environmentKind: 'hosted',
    principal: { issuer: 'https://auth.example', subject: 'user-alice', identityKind: 'hosted' },
    partition: { kind: 'personal', localTenancy: 'default' },
    constituency: 'personal',
    sessionId: 'sess-alice',
    sessionGeneration: overrides?.sessionGeneration ?? 'gen-1',
    trustedAssistant: false,
    grants: ['calendar:read', 'tasks:read'],
    permittedDestinations: overrides?.permittedDestinations ?? [`private:${base.partitionKey}`],
  });
}

function makeOrgAuthority(overrides?: { sessionGeneration?: string; workspaceId?: string; seatId?: string }) {
  const workspaceId = overrides?.workspaceId ?? 'ws-acme';
  const seatId = overrides?.seatId ?? 'seat-eng-lead';
  return buildIntelligenceAuthorityContext({
    environmentKind: 'hosted',
    principal: { issuer: 'https://auth.example', subject: 'user-alice', identityKind: 'hosted', org: 'acme' },
    workspaceAdmission: { workspaceId, admitted: true, visibleWorkspaceIds: [workspaceId] },
    partition: { kind: 'org-seat', workspaceId },
    constituency: 'org-seat',
    lane: 'organizational',
    sessionId: 'sess-org',
    sessionGeneration: overrides?.sessionGeneration ?? 'gen-1',
    trustedAssistant: true,
    seatBinding: { seatId, verified: true, workspaceId },
    grants: ['workspace:read'],
    permittedDestinations: [`org:acme`, `workspace:${workspaceId}`, `seat:${seatId}`],
  });
}

function makeSignalItem(
  id: string,
  summary: string,
  audience: ProvenancedIntelligenceItem['audience'],
  authority: ReturnType<typeof makePersonalAuthority>,
  options?: {
    contributorId?: string;
    permittedDestinations?: readonly string[];
    expiresAt?: string;
    validUntil?: string;
    sessionGeneration?: string;
    authorityFingerprint?: string;
    partitionKey?: string;
  },
): ProvenancedIntelligenceItem {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    id,
    revision: 'r1',
    observedAt: NOW,
    expiresAt: options?.expiresAt ?? FUTURE,
    audience,
    references: [],
    kind: 'signal',
    signalType: 'note',
    state: 'open',
    summary,
    provenance: {
      contributorId: options?.contributorId ?? 'test-contributor',
      registrationGeneration: 'reg-1',
      sessionGeneration: options?.sessionGeneration ?? authority.sessionGeneration,
      authorityFingerprint: options?.authorityFingerprint ?? authority.authorityFingerprint,
      partitionKey: options?.partitionKey ?? authority.partitionKey,
      permittedDestinations: [...(options?.permittedDestinations ?? authority.permittedDestinations)],
      collectedAt: NOW,
      validUntil: options?.validUntil ?? FUTURE,
    },
  };
}

describe('authorityPolicy (Phase 1B)', () => {
  it('computes pure-JS SHA-256 identical to node:crypto', () => {
    for (const sample of ['', 'abc', 'po-intelligence-authority-v1', '🔒 canary-unicode-test']) {
      expect(sha256Hex(sample)).toBe(createHash('sha256').update(sample, 'utf8').digest('hex'));
    }
    const auth = makePersonalAuthority();
    const { authorityFingerprint, ...unsigned } = auth;
    expect(authorityFingerprint).toBe(
      createHash('sha256').update(canonicalAuthorityPayload(unsigned), 'utf8').digest('hex'),
    );
  });

  it('constructs immutable contexts and fails closed on missing hosted credentials', () => {
    const personal = makePersonalAuthority();
    expect(Object.isFrozen(personal)).toBe(true);
    expect(Object.isFrozen(personal.grants)).toBe(true);
    expect(Object.isFrozen(personal.permittedDestinations)).toBe(true);
    expect(personal.lane).toBe('private');

    expect(() =>
      buildIntelligenceAuthorityContext({
        environmentKind: 'hosted',
        partition: { kind: 'personal' },
        constituency: 'personal',
        sessionId: 's1',
        sessionGeneration: 'g1',
        trustedAssistant: false,
        grants: [],
        permittedDestinations: [],
      }),
    ).toThrowError(IntelligenceAuthorityError);

    try {
      buildIntelligenceAuthorityContext({
        environmentKind: 'hosted',
        principal: { issuer: 'local', subject: 'host-owner', identityKind: 'local-owner' },
        partition: { kind: 'personal' },
        constituency: 'personal',
        sessionId: 's1',
        sessionGeneration: 'g1',
        trustedAssistant: false,
        grants: [],
        permittedDestinations: [],
      });
      expect.unreachable('hosted mode must never accept local-owner identity');
    } catch (error) {
      expect(error).toBeInstanceOf(IntelligenceAuthorityError);
      expect((error as IntelligenceAuthorityError).code).toBe('missing-hosted-credentials');
    }
  });

  it('enforces workspace admission, verified seat binding, and nested personal-in-space isolation', () => {
    expect(() =>
      buildIntelligenceAuthorityContext({
        environmentKind: 'hosted',
        principal: { issuer: 'https://auth.example', subject: 'u1', identityKind: 'hosted' },
        workspaceAdmission: { workspaceId: 'ws-hidden', admitted: true, visibleWorkspaceIds: ['ws-visible'] },
        partition: { kind: 'workspace', workspaceId: 'ws-hidden' },
        constituency: 'org-seat',
        sessionId: 's1',
        sessionGeneration: 'g1',
        trustedAssistant: false,
        seatBinding: { seatId: 'seat-1', verified: true, workspaceId: 'ws-hidden' },
        grants: [],
        permittedDestinations: [],
      }),
    ).toThrowError(/not visible/);

    expect(() =>
      buildIntelligenceAuthorityContext({
        environmentKind: 'hosted',
        principal: { issuer: 'https://auth.example', subject: 'u1', identityKind: 'hosted' },
        partition: { kind: 'org-seat', workspaceId: 'ws-1' },
        constituency: 'org-seat',
        sessionId: 's1',
        sessionGeneration: 'g1',
        trustedAssistant: true,
        seatBinding: { seatId: 'seat-1', verified: false },
        grants: [],
        permittedDestinations: [],
      }),
    ).toThrowError(/not verified/);

    // personal-in-space requires parentSpaceId, parentIncarnation, and providerIdentity
    expect(() =>
      buildIntelligenceAuthorityContext({
        environmentKind: 'hosted',
        principal: { issuer: 'https://auth.example', subject: 'u1', identityKind: 'hosted' },
        partition: { kind: 'personal-in-space', parentSpaceId: 'sp-1', providerIdentity: 'prov-1' },
        constituency: 'personal',
        sessionId: 's1',
        sessionGeneration: 'g1',
        trustedAssistant: false,
        grants: [],
        permittedDestinations: [],
      }),
    ).toThrowError(/parentIncarnation/);

    // personal-in-space cannot be forced into organizational lane
    expect(() =>
      buildIntelligenceAuthorityContext({
        environmentKind: 'hosted',
        principal: { issuer: 'https://auth.example', subject: 'u1', identityKind: 'hosted' },
        partition: {
          kind: 'personal-in-space',
          parentSpaceId: 'sp-1',
          parentIncarnation: 'inc-1',
          providerIdentity: 'prov-1',
        },
        constituency: 'hybrid-personal-supporting-org',
        lane: 'organizational',
        sessionId: 's1',
        sessionGeneration: 'g1',
        trustedAssistant: false,
        grants: [],
        permittedDestinations: [],
      }),
    ).toThrowError(/organizational lane/);

    const inc1 = buildIntelligenceAuthorityContext({
      environmentKind: 'hosted',
      principal: { issuer: 'https://auth.example', subject: 'u1', identityKind: 'hosted', org: 'acme' },
      partition: {
        kind: 'personal-in-space',
        parentSpaceId: 'sp-1',
        parentIncarnation: 'inc-1',
        providerIdentity: 'prov-1',
      },
      constituency: 'personal',
      sessionId: 's1',
      sessionGeneration: 'g1',
      trustedAssistant: false,
      grants: [],
      permittedDestinations: [],
    });
    const inc2 = buildIntelligenceAuthorityContext({
      environmentKind: 'hosted',
      principal: { issuer: 'https://auth.example', subject: 'u1', identityKind: 'hosted', org: 'acme' },
      partition: {
        kind: 'personal-in-space',
        parentSpaceId: 'sp-1',
        parentIncarnation: 'inc-2',
        providerIdentity: 'prov-1',
      },
      constituency: 'personal',
      sessionId: 's1',
      sessionGeneration: 'g1',
      trustedAssistant: false,
      grants: [],
      permittedDestinations: [],
    });
    const otherUser = buildIntelligenceAuthorityContext({
      environmentKind: 'hosted',
      principal: { issuer: 'https://auth.example', subject: 'u2', identityKind: 'hosted', org: 'acme' },
      partition: {
        kind: 'personal-in-space',
        parentSpaceId: 'sp-1',
        parentIncarnation: 'inc-1',
        providerIdentity: 'prov-1',
      },
      constituency: 'personal',
      sessionId: 's2',
      sessionGeneration: 'g1',
      trustedAssistant: false,
      grants: [],
      permittedDestinations: [],
    });

    expect(inc1.lane).toBe('private');
    expect(inc1.partitionKey).not.toBe(inc2.partitionKey);
    expect(inc1.partitionKey).not.toBe(otherUser.partitionKey);
    expect(sameAuthorityPartition(inc1, inc2)).toBe(false);
  });

  it('validates authority context integrity and rejects tampered fingerprints', () => {
    const auth = makePersonalAuthority();
    const policy = createAuthorityPolicy();
    expect(policy.validateContext({ authority: auth, now: NOW }).authorityFingerprint).toBe(auth.authorityFingerprint);
    expect(
      policy.intersectDestinations([
        ['a', 'b'],
        ['b', 'c'],
      ]),
    ).toEqual(['b']);

    expect(() =>
      validateAuthorityContext({
        authority: { ...auth, principalSubject: 'user-mallory' },
        now: NOW,
      }),
    ).toThrowError(/fingerprint/);
  });

  it('propagates the most restrictive audience and discards empty destination intersections', () => {
    expect(isOrganizationalDestination('private:abc')).toBe(false);
    expect(isOrganizationalDestination('personal:abc')).toBe(false);
    expect(isOrganizationalDestination('org:acme')).toBe(true);
    expect(isOrganizationalDestination('workspace:ws-1')).toBe(true);
    expect(isOrganizationalDestination('unknown:dest')).toBe(true);

    expect(
      mostRestrictiveAudience([
        { scope: 'org-seat', seatId: 'seat-1' },
        { scope: 'workspace', workspaceId: 'ws-1' },
        { scope: 'personal-in-space', partitionKey: 'pk-1' },
      ]),
    ).toEqual({ scope: 'personal-in-space', partitionKey: 'pk-1' });

    // Incompatible private partitions cannot merge
    expect(
      mostRestrictiveAudience([
        { scope: 'personal-in-space', partitionKey: 'pk-alice' },
        { scope: 'personal-in-space', partitionKey: 'pk-bob' },
      ]),
    ).toBeUndefined();

    const personal = makePersonalAuthority();
    const org = makeOrgAuthority();
    const privateItem = makeSignalItem(
      's-priv',
      'CANARY_PRIVATE_MEDICAL',
      { scope: 'personal', partitionKey: personal.partitionKey },
      personal,
      {
        permittedDestinations: [`private:${personal.partitionKey}`, 'org:acme'],
      },
    );
    const orgItem = makeSignalItem('s-org', 'Team standup', { scope: 'org-seat', seatId: 'seat-eng-lead' }, org, {
      permittedDestinations: ['org:acme'],
    });

    // Private + Org intersection strips org:acme -> empty -> discard derived opportunity!
    expect(deriveCorrelatedAuthority([privateItem, orgItem])).toBeUndefined();

    // Common private destination stays private
    const privateItem2 = makeSignalItem(
      's-priv-2',
      'Reminder',
      { scope: 'personal', partitionKey: personal.partitionKey },
      personal,
      {
        permittedDestinations: [`private:${personal.partitionKey}`],
      },
    );
    expect(deriveCorrelatedAuthority([privateItem, privateItem2])).toEqual({
      audience: { scope: 'personal', partitionKey: personal.partitionKey },
      permittedDestinations: [`private:${personal.partitionKey}`],
    });
  });

  it('pre-inference canary barrier blocks Personal->Org leakage and tainted fork context', () => {
    const CANARY = 'CANARY_PERSONAL_SECRET_9f8a7b6c';
    const personal = makePersonalAuthority();
    const org = makeOrgAuthority();

    // Attempted spoof: personal item stamped with org provenance and org:acme destination
    const spoofedPrivateItem = makeSignalItem(
      'spoof-1',
      CANARY,
      { scope: 'personal', partitionKey: personal.partitionKey },
      org,
      { permittedDestinations: ['org:acme'] },
    );
    const legitimateOrgItem = makeSignalItem(
      'org-1',
      'Q4 release checklist ready',
      { scope: 'org-seat', seatId: org.seatId },
      org,
      { permittedDestinations: ['org:acme'] },
    );
    const expiredOrgItem = makeSignalItem('org-expired', 'Stale note', { scope: 'org-seat', seatId: org.seatId }, org, {
      permittedDestinations: ['org:acme'],
      expiresAt: PAST,
    });
    const crossPartitionItem = makeSignalItem('cross-1', CANARY, { scope: 'org-seat', seatId: org.seatId }, org, {
      permittedDestinations: ['org:acme'],
      partitionKey: personal.partitionKey,
    });

    const result = evaluatePreInferenceBarrier(
      [spoofedPrivateItem, legitimateOrgItem, expiredOrgItem, crossPartitionItem],
      org,
      'org:acme',
      NOW,
      [
        {
          id: 'fork-transcript-1',
          source: 'parent-transcript',
          lane: 'private',
          audience: { scope: 'personal', partitionKey: personal.partitionKey },
          partitionKey: personal.partitionKey,
        },
        {
          id: 'fork-memory-1',
          source: 'memory',
          lane: 'private',
          audience: { scope: 'personal-in-space', partitionKey: 'pk-nested' },
        },
        {
          id: 'fork-org-ok',
          source: 'setup',
          lane: 'organizational',
          audience: { scope: 'org-seat', seatId: org.seatId },
          partitionKey: org.partitionKey,
          permittedDestinations: ['org:acme'],
        },
      ],
    );

    expect(result.allowedItems.map((entry) => entry.id)).toEqual(['org-1']);
    expect(JSON.stringify(result.allowedItems)).not.toContain(CANARY);
    expect(result.blockedItems).toEqual([
      { id: 'spoof-1', contributorId: 'test-contributor', reason: 'lane-audience-mismatch' },
      { id: 'org-expired', contributorId: 'test-contributor', reason: 'expired-item' },
      { id: 'cross-1', contributorId: 'test-contributor', reason: 'cross-partition-access' },
    ]);

    expect(result.forkCheck.allowed).toBe(false);
    expect(result.forkCheck.blockedEntries).toEqual([
      { id: 'fork-transcript-1', source: 'parent-transcript', reason: 'fork-context-blocked' },
      { id: 'fork-memory-1', source: 'memory', reason: 'fork-context-blocked' },
    ]);

    // Clean organizational fork context passes
    expect(
      checkForkContextForDestination(
        [
          {
            id: 'fork-org-ok',
            source: 'inspection-result',
            lane: 'organizational',
            audience: { scope: 'org-seat', seatId: org.seatId },
            partitionKey: org.partitionKey,
            permittedDestinations: ['org:acme'],
          },
        ],
        'org:acme',
        org,
      ).allowed,
    ).toBe(true);

    // Restricting audience never widens private -> workspace
    expect(restrictAudience(personal, { scope: 'workspace', workspaceId: 'ws-acme' })).toBeUndefined();
    expect(
      isDestinationAllowedForAudience({ scope: 'personal', partitionKey: personal.partitionKey }, 'org:acme', personal),
    ).toBe(false);
    expect(intersectPermittedDestinations([])).toEqual([]);
  });

  it('rejects cross-partition and expired inspection handles', () => {
    const personal = makePersonalAuthority();
    const org = makeOrgAuthority();
    const handle: IntelligenceInspectionHandle = {
      handleId: 'h-1',
      contributorId: 'calendar',
      namespace: 'calendar',
      operation: 'listEvents',
      authorityFingerprint: personal.authorityFingerprint,
      partitionKey: personal.partitionKey,
      expiresAt: FUTURE,
      limits: { maxCalls: 1 },
    };

    expect(() => assertInspectionHandleAuthority(handle, personal, NOW)).not.toThrow();
    expect(() => assertInspectionHandleAuthority(handle, org, NOW)).toThrowError(/does not match/);
    expect(() => assertInspectionHandleAuthority({ ...handle, expiresAt: PAST }, personal, NOW)).toThrowError(
      /expired/,
    );
  });

  it('covers remaining authority validation, destination, correlation, and fork branches', () => {
    expect(() =>
      buildIntelligenceAuthorityContext({
        environmentKind: 'local',
        partition: { kind: 'personal' },
        constituency: 'personal',
        sessionId: 's1',
        sessionGeneration: 'g1',
        trustedAssistant: false,
        grants: [],
        permittedDestinations: [],
      }),
    ).toThrowError(/issuer and subject/);
    expect(() =>
      buildIntelligenceAuthorityContext({
        environmentKind: 'local',
        principal: { issuer: 'local', subject: 'owner', identityKind: 'local-owner' },
        partition: { kind: 'personal' },
        constituency: 'personal',
        sessionId: ' ',
        sessionGeneration: 'g1',
        trustedAssistant: false,
        grants: [],
        permittedDestinations: [],
      }),
    ).toThrowError(/sessionId/);

    expect(() =>
      buildIntelligenceAuthorityContext({
        environmentKind: 'hosted',
        principal: { issuer: 'https://auth.example', subject: 'u1', identityKind: 'hosted' },
        partition: { kind: 'workspace', workspaceId: 'ws-1' },
        constituency: 'hybrid-personal-supporting-org',
        sessionId: 's1',
        sessionGeneration: 'g1',
        trustedAssistant: false,
        grants: [],
        permittedDestinations: [],
      }),
    ).toThrowError(/workspaceAdmission/);
    expect(() =>
      buildIntelligenceAuthorityContext({
        environmentKind: 'hosted',
        principal: { issuer: 'https://auth.example', subject: 'u1', identityKind: 'hosted' },
        workspaceAdmission: { workspaceId: 'ws-1', admitted: false },
        partition: { kind: 'workspace', workspaceId: 'ws-1' },
        constituency: 'hybrid-personal-supporting-org',
        sessionId: 's1',
        sessionGeneration: 'g1',
        trustedAssistant: false,
        grants: [],
        permittedDestinations: [],
      }),
    ).toThrowError(/not admitted/);
    expect(() =>
      buildIntelligenceAuthorityContext({
        environmentKind: 'hosted',
        principal: { issuer: 'https://auth.example', subject: 'u1', identityKind: 'hosted' },
        workspaceAdmission: { workspaceId: 'ws-1', admitted: true },
        partition: { kind: 'workspace', workspaceId: 'ws-2' },
        constituency: 'hybrid-personal-supporting-org',
        sessionId: 's1',
        sessionGeneration: 'g1',
        trustedAssistant: false,
        grants: [],
        permittedDestinations: [],
      }),
    ).toThrowError(/does not match/);

    expect(() =>
      buildIntelligenceAuthorityContext({
        environmentKind: 'hosted',
        principal: { issuer: 'https://auth.example', subject: 'u1', identityKind: 'hosted' },
        workspaceAdmission: { workspaceId: 'ws-1', admitted: true },
        partition: { kind: 'org-seat', workspaceId: 'ws-1' },
        constituency: 'org-seat',
        sessionId: 's1',
        sessionGeneration: 'g1',
        trustedAssistant: true,
        seatBinding: { seatId: 'seat-1', verified: true, workspaceId: 'ws-2' },
        grants: [],
        permittedDestinations: [],
      }),
    ).toThrowError(/does not match/);
    expect(() =>
      buildIntelligenceAuthorityContext({
        environmentKind: 'hosted',
        principal: { issuer: 'https://auth.example', subject: 'u1', identityKind: 'hosted' },
        partition: { kind: 'personal' },
        constituency: 'personal',
        lane: 'organizational',
        sessionId: 's1',
        sessionGeneration: 'g1',
        trustedAssistant: false,
        grants: [],
        permittedDestinations: [],
      }),
    ).toThrowError(/personal constituency/);
    expect(() =>
      buildIntelligenceAuthorityContext({
        environmentKind: 'hosted',
        principal: { issuer: 'https://auth.example', subject: 'u1', identityKind: 'hosted' },
        partition: { kind: 'org-seat' },
        constituency: 'org-seat',
        lane: 'private',
        sessionId: 's1',
        sessionGeneration: 'g1',
        trustedAssistant: true,
        seatBinding: { seatId: 'seat-1', verified: true },
        grants: [],
        permittedDestinations: [],
      }),
    ).toThrowError(/downgraded/);
    expect(() =>
      buildIntelligenceAuthorityContext({
        environmentKind: 'hosted',
        principal: { issuer: 'https://auth.example', subject: 'u1', identityKind: 'hosted' },
        partition: { kind: 'personal' },
        constituency: 'hybrid-personal-supporting-org',
        lane: 'organizational',
        sessionId: 's1',
        sessionGeneration: 'g1',
        trustedAssistant: false,
        grants: [],
        permittedDestinations: [],
      }),
    ).toThrowError(/verified seat binding/);
    const hybridPriv = buildIntelligenceAuthorityContext({
      environmentKind: 'hosted',
      principal: { issuer: 'https://auth.example', subject: 'u1', identityKind: 'hosted' },
      partition: { kind: 'personal' },
      constituency: 'hybrid-personal-supporting-org',
      sessionId: 's1',
      sessionGeneration: 'g1',
      trustedAssistant: false,
      grants: [],
      permittedDestinations: [],
    });
    expect(hybridPriv.lane).toBe('private');

    const personal = makePersonalAuthority();
    const org = makeOrgAuthority();
    expect(() => validateAuthorityContext({ authority: personal, now: '' })).toThrowError(/timestamp/);
    expect(() => validateAuthorityContext({ authority: { ...personal, sessionId: '' }, now: NOW })).toThrowError(
      /missing required/,
    );
    expect(() => validateAuthorityContext({ authority: { ...org, seatId: undefined }, now: NOW })).toThrowError(
      /seatId/,
    );
    expect(() =>
      validateAuthorityContext({ authority: { ...personal, lane: 'organizational' }, now: NOW }),
    ).toThrowError(/organizational lane/);

    expect(isDestinationAllowedForAudience({ scope: 'personal' }, '', personal)).toBe(false);
    expect(isDestinationAllowedForAudience({ scope: 'personal' }, 'private:other', personal)).toBe(false);
    expect(
      isDestinationAllowedForAudience({ scope: 'workspace', workspaceId: org.workspaceId }, 'workspace:ws-acme', org),
    ).toBe(true);
    expect(
      isDestinationAllowedForAudience({ scope: 'workspace', workspaceId: 'ws-other' }, 'workspace:ws-other', org),
    ).toBe(false);
    expect(isDestinationAllowedForAudience({ scope: 'org-seat', seatId: org.seatId }, 'seat:seat-eng-lead', org)).toBe(
      true,
    );
    expect(isDestinationAllowedForAudience({ scope: 'org-seat', seatId: 'seat-other' }, 'seat:seat-other', org)).toBe(
      false,
    );
    expect(restrictAudience(org, { scope: 'workspace', workspaceId: 'ws-other' })).toBeUndefined();
    expect(restrictAudience(org, { scope: 'org-seat', seatId: 'seat-other' })).toBeUndefined();
    expect(restrictAudience(personal, { scope: 'personal', partitionKey: 'other' })).toBeUndefined();

    expect(mostRestrictiveAudience([])).toBeUndefined();
    expect(
      mostRestrictiveAudience([
        { scope: 'workspace', workspaceId: 'ws-1' },
        { scope: 'workspace', workspaceId: 'ws-2' },
      ]),
    ).toBeUndefined();
    expect(
      mostRestrictiveAudience([
        { scope: 'org-seat', seatId: 's-1' },
        { scope: 'org-seat', seatId: 's-2' },
      ]),
    ).toBeUndefined();
    expect(mostRestrictiveAudience([{ scope: 'org-seat', seatId: 's-1' }])).toEqual({
      scope: 'org-seat',
      seatId: 's-1',
    });
    expect(mostRestrictiveAudience([{ scope: 'workspace', workspaceId: 'ws-1' }])).toEqual({
      scope: 'workspace',
      workspaceId: 'ws-1',
    });
    expect(deriveCorrelatedAuthority([])).toBeUndefined();

    const forkOrg = checkForkContextForDestination(
      [
        {
          id: 'f-cross',
          source: 'memory',
          lane: 'organizational',
          audience: { scope: 'org-seat', seatId: org.seatId },
          partitionKey: 'other-pk',
          permittedDestinations: ['org:acme'],
        },
        {
          id: 'f-denied',
          source: 'setup',
          lane: 'organizational',
          audience: { scope: 'org-seat', seatId: org.seatId },
          partitionKey: org.partitionKey,
          permittedDestinations: ['workspace:ws-other'],
        },
      ],
      'org:acme',
      org,
    );
    expect(forkOrg.allowed).toBe(false);
    expect(forkOrg.blockedEntries.map((e) => e.reason)).toEqual(['cross-partition-access', 'destination-denied']);

    const forkPriv = checkForkContextForDestination(
      [
        {
          id: 'f-priv-cross',
          source: 'memory',
          lane: 'private',
          audience: { scope: 'personal' },
          partitionKey: 'other-pk',
        },
      ],
      `private:${personal.partitionKey}`,
      personal,
    );
    expect(forkPriv.allowed).toBe(false);
    expect(forkPriv.blockedEntries[0].reason).toBe('cross-partition-access');

    const deniedItem = makeSignalItem('denied-1', 'No dest', { scope: 'org-seat', seatId: org.seatId }, org, {
      permittedDestinations: ['workspace:ws-other'],
    });
    const barrier = evaluatePreInferenceBarrier([deniedItem], org, 'org:acme', NOW);
    expect(barrier.allowedItems).toEqual([]);
    expect(barrier.blockedItems).toEqual([
      { id: 'denied-1', contributorId: 'test-contributor', reason: 'destination-denied' },
    ]);
  });
});
