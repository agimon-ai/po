import {
  PO_INTELLIGENCE_CONTRACT,
  validateIntelligenceDeltaBatch,
  type IntelligenceAuthorityContext,
  type IntelligenceCollectContext,
  type IntelligenceContributorDefinition,
  type IntelligenceDirection,
  type IntelligenceGuidance,
  type IntelligenceSuppression,
  type PoIntelligenceService,
} from '@agimon-ai/po-core/intelligence';
import { describe, expect, it, vi } from 'vitest';

import {
  createProfileIntelligenceContributor,
  createProfileSessionTenancyVerifier,
  MAX_PROFILE_INTELLIGENCE_PAYLOAD_BYTES,
  MAX_PROFILE_INTELLIGENCE_RENDERED_CHARS,
  MAX_PROFILE_INTELLIGENCE_SIGNALS,
  PROFILE_INTELLIGENCE_CONTRIBUTOR_ID,
  PROFILE_INTELLIGENCE_NAMESPACE,
} from '../../../src/services/intelligenceContribution';
import type { ProfileRuntimeSnapshot } from '../../../src/services/profileRuntime/type';
import type { MemberProfilePersona, OrgProfilePin, TenantProfiles } from '../../../src/services/profileTenancy/type';

const NOW = '2026-12-21T01:00:00.000Z';

function makeAuthority(overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  return {
    principalIssuer: 'local',
    principalSubject: 'owner',
    identityKind: 'local-owner',
    constituency: 'personal',
    lane: 'private',
    partitionKey: 'pk:personal:owner',
    sessionId: 'sess-1',
    sessionGeneration: 'gen-1',
    trustedAssistant: false,
    grants: [],
    permittedDestinations: ['session:sess-1'],
    authorityFingerprint: 'fp-personal-1',
    ...overrides,
  };
}

function makeOrgAuthority(overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  return makeAuthority({
    principalIssuer: 'https://auth.example.com',
    principalSubject: 'alice',
    identityKind: 'hosted',
    constituency: 'org-seat',
    lane: 'organizational',
    partitionKey: 'pk:org:acme:seat:eng-lead',
    workspaceId: 'ws-acme',
    seatId: 'seat-eng-lead',
    authorityFingerprint: 'fp-org-1',
    ...overrides,
  });
}

function makeContext(overrides: Partial<IntelligenceCollectContext> = {}): IntelligenceCollectContext {
  return {
    authority: makeAuthority(),
    now: NOW,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<ProfileRuntimeSnapshot> = {}): ProfileRuntimeSnapshot {
  return {
    profileName: 'builder',
    generation: 1,
    playbookHash: 'abcdef1234567890abcdef1234567890',
    signal: new AbortController().signal,
    env: { SECRET_ENV_SHOULD_NOT_LEAK: 'super-secret-value' },
    secrets: {
      API_TOKEN: {
        vault: { namespace: 'secrets', key: 'token' },
        purposes: ['browser'],
        allowedOrigins: ['https://example.com'],
      },
    },
    settings: {
      preset: 'default',
      domains: ['code', 'ops'],
      wake: { periodMs: 1_800_000, prompt: 'Check priority blockers first' },
      routines: [
        {
          id: 'daily-review',
          objective: 'Ship daily summary',
          checks: ['Verify open PRs'],
          kpis: [{ id: 'summaries', action: 'post summary', target: 1, window: 'daily', timezone: 'UTC' }],
        },
      ],
      objectives: [
        {
          id: 'obj-weekly-deploys',
          measure: 'Ship daily summary',
          unit: 'deploys',
          target: 5,
          doneCondition: '5 verified releases',
          requiredEvidence: 'release receipt',
          window: { period: 'weekly', timeZone: 'UTC' },
        },
        {
          id: 'obj-deadline',
          measure: 'Complete audit',
          unit: 'reports',
          target: 1,
          doneCondition: 'audit published',
          requiredEvidence: 'signed report',
          deadline: '2026-12-31T23:59:59.000Z',
        },
      ],
    },
    ...overrides,
  };
}

function makeOrgPin(overrides: Partial<OrgProfilePin> = {}): OrgProfilePin {
  return {
    ref: { scope: 'org', id: 'eng-lead' },
    version: 3,
    personaPrompt: 'Org persona text (must not leak raw)',
    routines: [
      {
        id: 'org-daily-triage',
        objective: 'Triage team incidents',
        checks: ['Check P1 queue'],
      },
    ],
    objectives: [
      {
        id: 'org-sla',
        measure: 'Incident SLA',
        unit: 'percent',
        target: 99,
        doneCondition: '99% ack under 15m',
        requiredEvidence: 'sla report',
        window: { period: 'daily', timeZone: 'UTC' },
      },
    ],
    ...overrides,
  };
}

function makeMemberPersona(id = 'builder'): MemberProfilePersona {
  return {
    ref: { scope: 'member', id },
    personaPrompt: 'Member private persona',
  };
}

function makeTenancyStub(
  overrides: Partial<Pick<TenantProfiles, 'pinOrg' | 'readMember'>> = {},
): Pick<TenantProfiles, 'pinOrg' | 'readMember'> {
  return {
    pinOrg: vi.fn(async () => makeOrgPin()),
    readMember: vi.fn(async (_actor, id) => makeMemberPersona(id)),
    ...overrides,
  };
}

describe('createProfileIntelligenceContributor', () => {
  it('emits valid personal direction and guidance items with verified tenancy without leaking env or secrets', async () => {
    const contributor = createProfileIntelligenceContributor({
      readApplied: () => makeSnapshot(),
      verifyTenancy: (snapshot) => ({
        scope: 'personal',
        profileName: snapshot.profileName ?? '',
      }),
    });

    expect(contributor.id).toBe(PROFILE_INTELLIGENCE_CONTRIBUTOR_ID);
    expect(contributor.families).toEqual(['direction', 'guidance', 'suppression']);
    expect(contributor.supportsDelta).toBe(true);

    const batch = await contributor.collect(makeContext());
    expect(() => validateIntelligenceDeltaBatch(batch)).not.toThrow();
    expect(batch.items).toHaveLength(4);
    expect(batch.isDelta).toBe(false);
    expect(batch.nextCursor).toBeDefined();

    const serialized = JSON.stringify(batch);
    expect(serialized).not.toContain('super-secret-value');
    expect(serialized).not.toContain('SECRET_ENV_SHOULD_NOT_LEAK');
    expect(serialized).not.toContain('API_TOKEN');

    const routine = batch.items.find(
      (item): item is IntelligenceDirection =>
        item.kind === 'direction' && item.objectiveRef.resourceType === 'profile-routine',
    );
    const weeklyObj = batch.items.find(
      (item): item is IntelligenceDirection =>
        item.kind === 'direction' && item.objectiveRef.resourceId === 'obj-weekly-deploys',
    );
    const deadlineObj = batch.items.find(
      (item): item is IntelligenceDirection =>
        item.kind === 'direction' && item.objectiveRef.resourceId === 'obj-deadline',
    );
    const guidance = batch.items.find((item): item is IntelligenceGuidance => item.kind === 'guidance');

    // Strict objective identity: routine and objective remain separate even with identical title prose.
    expect(routine?.objectiveRef.namespace).toBe(PROFILE_INTELLIGENCE_NAMESPACE);
    expect(routine?.objectiveRef.resourceId).toBe('daily-review');
    expect(weeklyObj?.objectiveRef.resourceType).toBe('profile-objective');
    expect(weeklyObj?.window?.label).toBe('weekly (UTC)');
    expect(deadlineObj?.window?.endAt).toBe('2026-12-31T23:59:59.000Z');
    expect(routine?.correlationKeys).toContainEqual({
      namespace: 'po-profile',
      kind: 'direction-scope',
      value: 'personal',
    });
    expect(guidance?.text).toContain('[personal]');
    expect(guidance?.text).toContain('Check priority blockers first');
  });

  it('fails closed when verifyTenancy is absent, even for org:-prefixed profile names (#48 gap)', async () => {
    const orgPrefixed = createProfileIntelligenceContributor({
      readApplied: () => makeSnapshot({ profileName: 'org:eng-lead' }),
    });
    const orgAttempt = await orgPrefixed.collect(makeContext({ authority: makeOrgAuthority() }));
    expect(orgAttempt.items).toEqual([]);

    const personalAttempt = await createProfileIntelligenceContributor({
      readApplied: () => makeSnapshot({ profileName: 'builder' }),
    }).collect(makeContext());
    expect(personalAttempt.items).toEqual([]);
  });

  it('emits verified org-seat directions solely from pinOrg projection and blocks private canaries', async () => {
    const pin = makeOrgPin();
    const contributor = createProfileIntelligenceContributor({
      readApplied: () =>
        makeSnapshot({
          profileName: 'org:eng-lead',
          settings: {
            preset: 'private-preset-canary',
            domains: ['private-domain-canary'],
            wake: { periodMs: 60_000, prompt: 'PRIVATE_WAKE_CANARY' },
            routines: [
              {
                id: 'private-routine-canary',
                objective: 'PRIVATE_ROUTINE_CANARY',
                checks: [],
              },
            ],
            objectives: [
              {
                id: 'private-objective-canary',
                measure: 'PRIVATE_OBJECTIVE_CANARY',
                unit: 'items',
                target: 1,
                doneCondition: 'never leak',
                requiredEvidence: 'none',
                window: { period: 'daily', timeZone: 'UTC' },
              },
            ],
          },
        }),
      verifyTenancy: () => ({
        scope: 'org-seat',
        profileName: 'org:eng-lead',
        orgProfileId: pin.ref.id,
        org: 'acme',
        version: pin.version,
        workspaceId: 'ws-acme',
        sessionId: 'sess-1',
        seatId: 'seat-eng-lead',
        routines: pin.routines,
        objectives: pin.objectives,
      }),
    });

    const batch = await contributor.collect(makeContext({ authority: makeOrgAuthority() }));
    expect(() => validateIntelligenceDeltaBatch(batch)).not.toThrow();
    expect(batch.items).toHaveLength(2);

    const serialized = JSON.stringify(batch);
    expect(serialized).not.toContain('PRIVATE_WAKE_CANARY');
    expect(serialized).not.toContain('PRIVATE_ROUTINE_CANARY');
    expect(serialized).not.toContain('PRIVATE_OBJECTIVE_CANARY');
    expect(serialized).not.toContain('private-preset-canary');
    expect(serialized).not.toContain('private-domain-canary');
    expect(serialized).not.toContain('must not leak raw');

    for (const item of batch.items) {
      expect(item.revision).toContain('#pin3');
      expect(item.audience).toEqual({
        scope: 'org-seat',
        partitionKey: 'pk:org:acme:seat:eng-lead',
        seatId: 'seat-eng-lead',
        workspaceId: 'ws-acme',
      });
      expect(item.correlationKeys).toContainEqual({
        namespace: 'po-profile',
        kind: 'direction-scope',
        value: 'org-seat',
      });
    }
    const obj = batch.items.find(
      (item): item is IntelligenceDirection =>
        item.kind === 'direction' && item.objectiveRef.resourceType === 'profile-objective',
    );
    expect(obj?.window?.label).toBe('daily (UTC)');
  });

  it('supports workspace-scoped org-seat audience and personal-in-space audience', async () => {
    const orgContributor = createProfileIntelligenceContributor({
      readApplied: () => makeSnapshot({ profileName: 'org:eng-lead' }),
      verifyTenancy: () => ({
        scope: 'org-seat',
        profileName: 'org:eng-lead',
        orgProfileId: 'eng-lead',
        version: 1,
        workspaceId: 'ws-acme',
        sessionId: 'sess-1',
        routines: [{ id: 'r1', objective: 'Run triage', checks: [] }],
      }),
    });
    const wsBatch = await orgContributor.collect(makeContext({ authority: makeOrgAuthority({ seatId: undefined }) }));
    expect(wsBatch.items[0]?.audience).toEqual({
      scope: 'workspace',
      partitionKey: 'pk:org:acme:seat:eng-lead',
      workspaceId: 'ws-acme',
    });

    const personalContributor = createProfileIntelligenceContributor({
      readApplied: () => makeSnapshot({ profileName: 'builder' }),
      verifyTenancy: () => ({ scope: 'personal', profileName: 'builder' }),
    });
    const inSpaceBatch = await personalContributor.collect(
      makeContext({
        authority: makeAuthority({
          workspaceId: 'ws-shared',
          parentSpaceId: 'space-1',
        }),
      }),
    );
    expect(inSpaceBatch.items[0]?.audience).toEqual({
      scope: 'personal-in-space',
      partitionKey: 'pk:personal:owner',
      workspaceId: 'ws-shared',
    });
  });

  it('isolates personal profiles from org lane, org-seat from personal constituency, and rejects mismatched tenancy', async () => {
    const personal = createProfileIntelligenceContributor({
      readApplied: () => makeSnapshot({ profileName: 'personal-dev' }),
      verifyTenancy: () => ({ scope: 'personal', profileName: 'personal-dev' }),
    });
    const leakedToOrg = await personal.collect(
      makeContext({
        authority: makeAuthority({
          constituency: 'hybrid-personal-supporting-org',
          lane: 'organizational',
          partitionKey: 'pk:org:acme',
          workspaceId: 'ws-acme',
          seatId: 'seat-1',
        }),
      }),
    );
    expect(leakedToOrg.items).toEqual([]);

    const orgSeat = createProfileIntelligenceContributor({
      readApplied: () => makeSnapshot({ profileName: 'org:eng-lead' }),
      verifyTenancy: () => ({
        scope: 'org-seat',
        profileName: 'org:eng-lead',
        orgProfileId: 'eng-lead',
        version: 1,
        workspaceId: 'ws-acme',
        sessionId: 'sess-1',
        seatId: 'seat-eng-lead',
        routines: [{ id: 'r1', objective: 'Lead sync', checks: [] }],
      }),
    });
    expect(
      (await orgSeat.collect(makeContext({ authority: makeAuthority({ partitionKey: 'pk:personal:alice' }) }))).items,
    ).toEqual([]);
    expect(
      (await orgSeat.collect(makeContext({ authority: makeOrgAuthority({ seatId: 'seat-other' }) }))).items,
    ).toEqual([]);
    expect(
      (await orgSeat.collect(makeContext({ authority: makeOrgAuthority({ workspaceId: 'ws-other' }) }))).items,
    ).toEqual([]);
    expect(
      (await orgSeat.collect(makeContext({ authority: makeOrgAuthority({ sessionId: 'sess-other' }) }))).items,
    ).toEqual([]);

    // Unbound org-seat without seatId or workspaceId fails closed.
    const unbound = await createProfileIntelligenceContributor({
      readApplied: () => makeSnapshot({ profileName: 'org:eng-lead' }),
      verifyTenancy: () => ({
        scope: 'org-seat',
        profileName: 'org:eng-lead',
        orgProfileId: 'eng-lead',
        version: 1,
        workspaceId: 'ws-acme',
        sessionId: 'sess-1',
      }),
    }).collect(
      makeContext({
        authority: makeOrgAuthority({ workspaceId: undefined, seatId: undefined }),
      }),
    );
    expect(unbound.items).toEqual([]);

    // Mismatched profileName, principalIssuer, principalSubject, invalid version, and verifier throw all fail closed.
    const badName = await createProfileIntelligenceContributor({
      readApplied: () => makeSnapshot({ profileName: 'builder' }),
      verifyTenancy: () => ({ scope: 'personal', profileName: 'other' }),
    }).collect(makeContext());
    expect(badName.items).toEqual([]);

    const badIssuer = await createProfileIntelligenceContributor({
      readApplied: () => makeSnapshot({ profileName: 'builder' }),
      verifyTenancy: () => ({ scope: 'personal', profileName: 'builder', principalIssuer: 'wrong' }),
    }).collect(makeContext());
    expect(badIssuer.items).toEqual([]);

    const badSubject = await createProfileIntelligenceContributor({
      readApplied: () => makeSnapshot({ profileName: 'builder' }),
      verifyTenancy: () => ({ scope: 'personal', profileName: 'builder', principalSubject: 'wrong' }),
    }).collect(makeContext());
    expect(badSubject.items).toEqual([]);

    const badVersion = await createProfileIntelligenceContributor({
      readApplied: () => makeSnapshot({ profileName: 'org:eng-lead' }),
      verifyTenancy: () => ({
        scope: 'org-seat',
        profileName: 'org:eng-lead',
        orgProfileId: 'eng-lead',
        version: 0,
        workspaceId: 'ws-acme',
        sessionId: 'sess-1',
      }),
    }).collect(makeContext({ authority: makeOrgAuthority() }));
    expect(badVersion.items).toEqual([]);

    const throwing = await createProfileIntelligenceContributor({
      readApplied: () => makeSnapshot({ profileName: 'builder' }),
      verifyTenancy: async () => {
        throw new Error('authority down');
      },
    }).collect(makeContext());
    expect(throwing.items).toEqual([]);

    // Spoofed org: prefix verified as personal stays strictly personal and cannot enter org lane.
    const spoofedPersonal = createProfileIntelligenceContributor({
      readApplied: () => makeSnapshot({ profileName: 'org:spoofed' }),
      verifyTenancy: () => ({ scope: 'personal', profileName: 'org:spoofed' }),
    });
    expect((await spoofedPersonal.collect(makeContext({ authority: makeOrgAuthority() }))).items).toEqual([]);
    const privateSpoofed = await spoofedPersonal.collect(makeContext());
    expect(
      privateSpoofed.items.every((item) =>
        item.correlationKeys?.some((k) => k.kind === 'direction-scope' && k.value === 'personal'),
      ),
    ).toBe(true);
  });

  it('supports delta steady-state, revision supersession, removedIds, and profile clearing', async () => {
    let current: ProfileRuntimeSnapshot | undefined = makeSnapshot({ generation: 1 });
    const contributor = createProfileIntelligenceContributor({
      readApplied: () => current,
      verifyTenancy: (snapshot) => ({ scope: 'personal', profileName: snapshot.profileName ?? '' }),
    });

    const first = await contributor.collect(makeContext());
    expect(first.nextCursor).toBeDefined();

    // Unchanged generation returns empty delta and preserves cursor.
    const unchanged = await contributor.collect(makeContext({ cursor: first.nextCursor }));
    expect(unchanged.items).toEqual([]);
    expect(unchanged.isDelta).toBe(true);
    expect(unchanged.nextCursor).toBe(first.nextCursor);

    // Generation change with dropped objective emits supersession + removedIds.
    current = makeSnapshot({
      generation: 2,
      settings: {
        routines: [
          {
            id: 'daily-review',
            objective: 'Ship daily summary v2',
            checks: ['Verify open PRs'],
          },
        ],
      },
    });
    const superseded = await contributor.collect(makeContext({ cursor: first.nextCursor }));
    expect(() => validateIntelligenceDeltaBatch(superseded)).not.toThrow();
    const suppression = superseded.items.find((item): item is IntelligenceSuppression => item.kind === 'suppression');
    expect(suppression?.reason).toBe('not-actionable');
    expect(suppression?.targetRefs[0]?.revision).toBe('builder@g1#abcdef123456');
    expect(suppression?.invalidatedBy?.[0]?.revision).toBe('builder@g2#abcdef123456');
    expect(superseded.removedIds).toContain('po-profile:direction:objective:personal:builder:obj-weekly-deploys');
    expect(superseded.removedIds).toContain('po-profile:direction:objective:personal:builder:obj-deadline');

    // Clearing applied profile withdraws prior items and emits supersession.
    current = undefined;
    const cleared = await contributor.collect(makeContext({ cursor: superseded.nextCursor }));
    expect(() => validateIntelligenceDeltaBatch(cleared)).not.toThrow();
    expect(cleared.items.some((item) => item.kind === 'suppression')).toBe(true);
    expect(cleared.removedIds?.length).toBeGreaterThan(0);
  });

  it('ignores cursors from a different partition/lane/seat or malformed cursors', async () => {
    const contributor = createProfileIntelligenceContributor({
      readApplied: () => makeSnapshot({ profileName: 'builder', generation: 1 }),
      verifyTenancy: (snapshot) => ({ scope: 'personal', profileName: snapshot.profileName ?? '' }),
    });
    const aliceBatch = await contributor.collect(
      makeContext({ authority: makeAuthority({ partitionKey: 'pk:personal:alice' }) }),
    );
    const bobBatch = await contributor.collect(
      makeContext({
        authority: makeAuthority({ partitionKey: 'pk:personal:bob' }),
        cursor: aliceBatch.nextCursor,
      }),
    );
    expect(bobBatch.removedIds).toEqual([]);
    expect(bobBatch.items.some((item) => item.kind === 'suppression')).toBe(false);
    expect(bobBatch.items.every((item) => item.audience.partitionKey === 'pk:personal:bob')).toBe(true);

    const malformed = await contributor.collect(makeContext({ cursor: '{not-json' }));
    expect(malformed.removedIds).toEqual([]);
    expect(malformed.isDelta).toBe(false);

    const badItems = await contributor.collect(
      makeContext({
        cursor: JSON.stringify({
          v: 1,
          partitionKey: 'pk:personal:owner',
          lane: 'private',
          revision: 'r1',
          profileName: 'builder',
          generation: 1,
          directionScope: 'personal',
          itemIds: [123],
        }),
      }),
    );
    expect(badItems.removedIds).toEqual([]);
  });

  it('fails closed on aborted signal, aborted snapshot, and mid-flight snapshot mutation', async () => {
    const controller = new AbortController();
    controller.abort('cancelled');
    const contributor = createProfileIntelligenceContributor({
      readApplied: () => makeSnapshot(),
      verifyTenancy: (snapshot) => ({ scope: 'personal', profileName: snapshot.profileName ?? '' }),
    });
    await expect(contributor.collect(makeContext({ signal: controller.signal }))).rejects.toThrow('cancelled');

    const abortedSnapshot = new AbortController();
    abortedSnapshot.abort();
    const stale = createProfileIntelligenceContributor({
      readApplied: () => makeSnapshot({ signal: abortedSnapshot.signal }),
      verifyTenancy: (snapshot) => ({ scope: 'personal', profileName: snapshot.profileName ?? '' }),
    });
    expect((await stale.collect(makeContext())).items).toEqual([]);

    // Generation mutates while awaiting verifyTenancy.
    let current = makeSnapshot({ generation: 1 });
    const racing = createProfileIntelligenceContributor({
      readApplied: () => current,
      verifyTenancy: async (snapshot) => {
        current = makeSnapshot({ generation: 2 });
        return { scope: 'personal', profileName: snapshot.profileName ?? '' };
      },
    });
    expect((await racing.collect(makeContext())).items).toEqual([]);
  });

  it('handles production binding via createProfileSessionTenancyVerifier for hosted and local hosts', async () => {
    const lifecycle = new AbortController();

    // 1. Hosted org-seat verified via pinOrg
    const pinOrg = vi.fn(async () => makeOrgPin());
    const readMember = vi.fn(async (_actor: unknown, id: string) => makeMemberPersona(id));
    const hostedOrgVerifier = createProfileSessionTenancyVerifier({
      readTenancy: () => makeTenancyStub({ pinOrg, readMember }),
      readStarter: () => ({ issuer: 'https://auth.example.com', subject: 'alice', org: 'acme' }),
      readAppliedOwner: () => undefined,
      readWorkspaceId: () => 'ws-acme',
      readSessionId: () => 'sess-1',
      signal: lifecycle.signal,
    });
    const hostedOrg = await hostedOrgVerifier(
      makeSnapshot({ profileName: 'org:eng-lead' }),
      makeContext({ authority: makeOrgAuthority() }),
    );
    expect(pinOrg).toHaveBeenCalledWith(
      { issuer: 'https://auth.example.com', subject: 'alice', org: 'acme' },
      'ws-acme',
      'sess-1',
      'eng-lead',
      'read',
    );
    expect(hostedOrg?.scope).toBe('org-seat');

    // 2. Spoofed org: prefix in hosted session where pinOrg fails MUST NOT fall back to readMember
    const rejectingPinOrg = vi.fn(async () => {
      throw new Error('not pinned');
    });
    const spoofedHostedContributor = createProfileIntelligenceContributor({
      readApplied: () => makeSnapshot({ profileName: 'org:spoofed' }),
      verifyTenancy: createProfileSessionTenancyVerifier({
        readTenancy: () => makeTenancyStub({ pinOrg: rejectingPinOrg, readMember }),
        readStarter: () => ({ issuer: 'https://auth.example.com', subject: 'alice', org: 'acme' }),
        readAppliedOwner: () => undefined,
        readWorkspaceId: () => 'ws-acme',
        readSessionId: () => 'sess-1',
        signal: lifecycle.signal,
      }),
    });
    const spoofedHosted = await spoofedHostedContributor.collect(
      makeContext({
        authority: makeAuthority({
          principalIssuer: 'https://auth.example.com',
          principalSubject: 'alice',
          identityKind: 'hosted',
          workspaceId: 'ws-acme',
        }),
      }),
    );
    expect(spoofedHosted.items).toEqual([]);
    expect(readMember).not.toHaveBeenCalled();

    // 3. Hosted member personal profile verified via readMember
    const hostedPersonalVerifier = createProfileSessionTenancyVerifier({
      readTenancy: () => makeTenancyStub({ pinOrg, readMember }),
      readStarter: () => ({ issuer: 'https://auth.example.com', subject: 'alice', org: 'acme' }),
      readAppliedOwner: () => undefined,
      readWorkspaceId: () => 'ws-acme',
      readSessionId: () => 'sess-1',
      signal: lifecycle.signal,
    });
    const hostedPersonal = await hostedPersonalVerifier(
      makeSnapshot({ profileName: 'builder' }),
      makeContext({
        authority: makeAuthority({
          principalIssuer: 'https://auth.example.com',
          principalSubject: 'alice',
          identityKind: 'hosted',
        }),
      }),
    );
    expect(hostedPersonal).toEqual({
      scope: 'personal',
      profileName: 'builder',
      principalIssuer: 'https://auth.example.com',
      principalSubject: 'alice',
    });

    // 4. Local host (no tenancy contract): proven local-owner succeeds; org: prefix & unproven owner fail closed
    const localVerifier = createProfileSessionTenancyVerifier({
      readTenancy: () => undefined,
      readStarter: () => undefined,
      readAppliedOwner: () => ({ name: 'builder', origin: 'personal' }),
      readWorkspaceId: () => undefined,
      readSessionId: () => 'sess-1',
      signal: lifecycle.signal,
    });
    expect(await localVerifier(makeSnapshot({ profileName: 'builder' }), makeContext())).toEqual({
      scope: 'personal',
      profileName: 'builder',
      principalIssuer: 'local',
      principalSubject: 'owner',
    });
    expect(await localVerifier(makeSnapshot({ profileName: 'org:spoofed' }), makeContext())).toBeUndefined();
    expect(
      await localVerifier(makeSnapshot({ profileName: 'builder' }), makeContext({ authority: makeOrgAuthority() })),
    ).toBeUndefined();

    // Aborted lifecycle signal fails closed
    lifecycle.abort();
    expect(await localVerifier(makeSnapshot({ profileName: 'builder' }), makeContext())).toBeUndefined();
  });

  it('handles absent foundation, scoped registration, and clean disposal', () => {
    // Simulate serverScope.follow lifecycle.
    let activeCleanup: (() => void) | undefined;
    let listener: ((service: PoIntelligenceService) => (() => void) | void) | undefined;
    const follow = (contract: unknown, fn: (service: PoIntelligenceService) => (() => void) | void) => {
      expect(contract).toBe(PO_INTELLIGENCE_CONTRACT);
      listener = fn;
      return () => {
        activeCleanup?.();
        activeCleanup = undefined;
        listener = undefined;
      };
    };

    // Absent foundation: follow registered, listener never called.
    const stop = follow(PO_INTELLIGENCE_CONTRACT, (intelligence) => {
      const registration = intelligence.register(
        createProfileIntelligenceContributor({ readApplied: () => makeSnapshot() }),
      );
      return () => registration.dispose();
    });
    expect(activeCleanup).toBeUndefined();

    const disposeSpy = vi.fn();
    const registered: IntelligenceContributorDefinition[] = [];
    const service: PoIntelligenceService = {
      generation: 'g1',
      register(contributor) {
        registered.push(contributor);
        return { id: contributor.id, generation: 'g1', dispose: disposeSpy };
      },
      describe() {
        return [];
      },
    };

    activeCleanup = listener?.(service) || undefined;
    expect(registered).toHaveLength(1);
    expect(registered[0]?.id).toBe('po-profile');
    expect(disposeSpy).not.toHaveBeenCalled();

    stop();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it('always provides explicit removedIds array whenever isDelta is true across repeated polls and revocation', async () => {
    let snapshot: ProfileRuntimeSnapshot | undefined = makeSnapshot({ profileName: 'builder', generation: 1 });
    let authorized = true;
    const contributor = createProfileIntelligenceContributor({
      readApplied: () => snapshot,
      verifyTenancy: (current) =>
        authorized ? { scope: 'personal', profileName: current.profileName ?? '' } : undefined,
    });

    const assertCollectorDeltaRule = (batch: Awaited<ReturnType<typeof contributor.collect>>) => {
      expect(validateIntelligenceDeltaBatch(batch).ok).toBe(true);
      if (batch.isDelta === true) {
        expect(Array.isArray(batch.removedIds)).toBe(true);
      }
    };

    // 1. Initial full poll
    const poll1 = await contributor.collect(makeContext());
    assertCollectorDeltaRule(poll1);
    expect(poll1.isDelta).toBe(false);
    expect(poll1.removedIds).toEqual([]);
    expect(poll1.items.length).toBeGreaterThan(0);
    expect(poll1.nextCursor).toBeDefined();

    // 2. Repeated unchanged poll MUST include removedIds: []
    const poll2 = await contributor.collect(makeContext({ cursor: poll1.nextCursor }));
    assertCollectorDeltaRule(poll2);
    expect(poll2.isDelta).toBe(true);
    expect(poll2.items).toEqual([]);
    expect(poll2.removedIds).toEqual([]);
    expect(poll2.nextCursor).toBe(poll1.nextCursor);

    // 3. Revocation with prior cursor MUST tombstone all prior IDs and not advance cursor
    authorized = false;
    const revoked = await contributor.collect(makeContext({ cursor: poll2.nextCursor }));
    assertCollectorDeltaRule(revoked);
    expect(revoked.isDelta).toBe(true);
    expect(revoked.items).toEqual([]);
    expect(revoked.nextCursor).toBeUndefined();
    expect(revoked.removedIds).toEqual(poll1.items.map((item) => item.id));

    // 4. Revoked without cursor MUST still include removedIds: []
    const revokedCold = await contributor.collect(makeContext());
    assertCollectorDeltaRule(revokedCold);
    expect(revokedCold.isDelta).toBe(true);
    expect(revokedCold.items).toEqual([]);
    expect(revokedCold.removedIds).toEqual([]);

    // 5. Empty/cleared snapshot without cursor MUST still include removedIds: []
    snapshot = undefined;
    const emptyCold = await contributor.collect(makeContext());
    assertCollectorDeltaRule(emptyCold);
    expect(emptyCold.isDelta).toBe(true);
    expect(emptyCold.items).toEqual([]);
    expect(emptyCold.removedIds).toEqual([]);
  });

  it('bounds payload to 8 KiB (including cursor), 8 signals, and 1200 rendered chars', async () => {
    const routines = Array.from({ length: 24 }, (_, idx) => ({
      id: `routine-${idx}`,
      objective: `Ship milestone ${idx} — ` + '日本語テスト'.repeat(12),
      checks: [],
    }));
    const contributor = createProfileIntelligenceContributor({
      readApplied: () =>
        makeSnapshot({
          profileName: 'heavy',
          generation: 1,
          settings: {
            routines,
            wake: { periodMs: 60_000, prompt: 'Always prioritize high-leverage fixes. '.repeat(40) },
          },
        }),
      verifyTenancy: (snapshot) => ({ scope: 'personal', profileName: snapshot.profileName ?? '' }),
    });

    expect(contributor.maxSignalCount).toBe(MAX_PROFILE_INTELLIGENCE_SIGNALS);
    expect(MAX_PROFILE_INTELLIGENCE_SIGNALS).toBe(8);
    expect(MAX_PROFILE_INTELLIGENCE_PAYLOAD_BYTES).toBe(8 * 1024);
    expect(MAX_PROFILE_INTELLIGENCE_RENDERED_CHARS).toBe(1_200);

    const batch = await contributor.collect(makeContext());
    expect(validateIntelligenceDeltaBatch(batch).ok).toBe(true);
    expect(batch.nextCursor).toBeDefined();

    const payloadBytes = new TextEncoder().encode(JSON.stringify(batch)).byteLength;
    expect(payloadBytes).toBeLessThanOrEqual(8 * 1024);

    const signalCount = batch.items.filter((item) => item.kind === 'signal').length;
    expect(signalCount).toBeLessThanOrEqual(8);

    const renderedChars = batch.items.reduce((total, item) => {
      if (item.kind === 'direction') return total + item.desiredOutcome.length;
      if (item.kind === 'guidance') return total + item.text.length;
      if (item.kind === 'suppression') return total + item.reason.length;
      return total;
    }, 0);
    expect(renderedChars).toBeLessThanOrEqual(1_200);
    expect(batch.items.length).toBeGreaterThan(0);
    expect(batch.items.length).toBeLessThan(routines.length);
  });
});
