import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { WorkspaceRecord } from '@agimon-ai/po-core/history';
import { PO_PERSONAL_SPACE_CAPABILITIES } from '@agimon-ai/po-core/platform';
import {
  computeAuthorityFingerprint,
  isDestinationAllowedForAudience,
  validateAuthorityContext,
} from '@agimon-ai/po-intelligence';
import { describe, expect, it } from 'vitest';

import {
  composeHostIntelligenceAuthority,
  computeHostAuthorityFingerprint,
  createHostIntelligenceAuthorityService,
  createHostPersonalPartitionResolver,
  deriveHostSelfOnlyDestinations,
  hasSharedSessionAudience,
  isSharedSessionShare,
  resolveHostCoordinatorSeatBinding,
} from '../../src/builders/server/intelligenceAuthority';
import { HostIntelligenceAuthorityError } from '../../src/dataTypes/intelligenceAuthorityErrors';

const RECORDS: readonly WorkspaceRecord[] = [
  { id: 'ws-acme', root: '/tmp/acme', name: 'Acme' } as WorkspaceRecord,
  { id: 'ws-sandbox', root: '/tmp/sbx', name: 'Sandbox', sandbox: 'docker' } as WorkspaceRecord,
];

describe('composeHostIntelligenceAuthority (Phase 1B host binding)', () => {
  it('fails closed on missing hosted credentials and never falls back to local-owner', () => {
    expect(() =>
      composeHostIntelligenceAuthority({
        environmentKind: 'hosted',
        records: RECORDS,
        partition: { kind: 'personal' },
        constituency: 'personal',
        sessionId: 'sess-1',
        sessionGeneration: 'gen-1',
        trustedAssistant: false,
        grants: [],
        permittedDestinations: [],
      }),
    ).toThrowError(HostIntelligenceAuthorityError);

    try {
      composeHostIntelligenceAuthority({
        environmentKind: 'hosted',
        principal: { issuer: 'local', subject: 'owner', identityKind: 'local-owner' },
        records: RECORDS,
        partition: { kind: 'personal' },
        constituency: 'personal',
        sessionId: 'sess-1',
        sessionGeneration: 'gen-1',
        trustedAssistant: false,
        grants: [],
        permittedDestinations: [],
      });
      expect.unreachable('hosted mode must reject local-owner identity');
    } catch (error) {
      expect(error).toBeInstanceOf(HostIntelligenceAuthorityError);
      expect((error as HostIntelligenceAuthorityError).code).toBe('missing-hosted-credentials');
    }
  });

  it('uses resolveVisibleWorkspaceIds to reject hidden, unadmitted, and sandboxed workspaces', () => {
    const base = {
      environmentKind: 'hosted' as const,
      principal: { issuer: 'https://auth.example', subject: 'alice', identityKind: 'hosted' as const },
      records: RECORDS,
      constituency: 'org-seat' as const,
      lane: 'organizational' as const,
      sessionId: 'sess-1',
      sessionGeneration: 'gen-1',
      trustedAssistant: true,
      grants: ['workspace:read'],
      permittedDestinations: ['org:acme'],
    };

    expect(() =>
      composeHostIntelligenceAuthority({
        ...base,
        partition: { kind: 'workspace', workspaceId: 'ws-sandbox' },
        seatBinding: { seatId: 'seat-1', verified: true, workspaceId: 'ws-sandbox' },
      }),
    ).toThrowError(/not admitted or visible/);

    expect(() =>
      composeHostIntelligenceAuthority({
        ...base,
        allowsWorkspace: (id) => id !== 'ws-acme',
        partition: { kind: 'workspace', workspaceId: 'ws-acme' },
        seatBinding: { seatId: 'seat-1', verified: true, workspaceId: 'ws-acme' },
      }),
    ).toThrowError(/not admitted or visible/);

    const admitted = composeHostIntelligenceAuthority({
      ...base,
      allowsWorkspace: (id) => id === 'ws-acme',
      partition: { kind: 'org-seat', workspaceId: 'ws-acme' },
      seatBinding: { seatId: 'seat-1', verified: true, workspaceId: 'ws-acme' },
    });
    expect(Object.isFrozen(admitted)).toBe(true);
    expect(admitted.lane).toBe('organizational');
    expect(admitted.workspaceId).toBe('ws-acme');
    expect(admitted.seatId).toBe('seat-1');

    const { authorityFingerprint, ...unsigned } = admitted;
    expect(authorityFingerprint).toBe(computeHostAuthorityFingerprint(unsigned));
  });

  it('binds pre-resolved personal-in-space partitions without enabling nested storage', () => {
    const p1 = composeHostIntelligenceAuthority({
      environmentKind: 'hosted',
      principal: { issuer: 'https://auth.example', subject: 'alice', identityKind: 'hosted', org: 'acme' },
      records: RECORDS,
      partition: {
        kind: 'personal-in-space',
        location: {
          parentSpaceId: 'sp-acme',
          parentIncarnation: 'inc-1',
          providerIdentity: 'host-eu-1',
        },
      },
      constituency: 'personal',
      sessionId: 'sess-p1',
      sessionGeneration: 'gen-1',
      trustedAssistant: false,
      grants: [],
      permittedDestinations: [],
    });
    const p2 = composeHostIntelligenceAuthority({
      environmentKind: 'hosted',
      principal: { issuer: 'https://auth.example', subject: 'alice', identityKind: 'hosted', org: 'acme' },
      records: RECORDS,
      partition: {
        kind: 'personal-in-space',
        location: {
          parentSpaceId: 'sp-acme',
          parentIncarnation: 'inc-2',
          providerIdentity: 'host-eu-1',
        },
      },
      constituency: 'personal',
      sessionId: 'sess-p1',
      sessionGeneration: 'gen-1',
      trustedAssistant: false,
      grants: [],
      permittedDestinations: [],
    });

    expect(p1.lane).toBe('private');
    expect(p1.parentSpaceId).toBe('sp-acme');
    expect(p1.partitionKey).not.toBe(p2.partitionKey);
  });
});

describe('createHostIntelligenceAuthorityService (session-bound runtime resolver)', () => {
  it('resolves hosted session authority from live host state without caller-provided credentials', () => {
    const service = createHostIntelligenceAuthorityService({
      sessionId: 'sess-hosted-1',
      sessionGeneration: 'gen-hosted-1',
      isCurrent: () => true,
      environmentKind: () => 'hosted',
      localOwner: () => ({ issuer: 'local', subject: 'owner', identityKind: 'local-owner' }),
      sessionRecord: () => ({
        sessionId: 'sess-hosted-1',
        workspaceId: 'ws-acme',
        startedBy: { issuer: 'https://auth.example', subject: 'alice', org: 'acme' },
        trustedAssistant: true,
      }),
      records: () => RECORDS,
      allowsWorkspace: (id) => id === 'ws-acme',
    });

    const context = service.resolve();
    expect(Object.isFrozen(context)).toBe(true);
    expect(context.principalIssuer).toBe('https://auth.example');
    expect(context.principalSubject).toBe('alice');
    expect(context.identityKind).toBe('hosted');
    expect(context.workspaceId).toBe('ws-acme');
    expect(context.lane).toBe('private');
    expect(context.constituency).toBe('personal');
    expect(context.trustedAssistant).toBe(true);
    expect(context.sessionId).toBe('sess-hosted-1');
    expect(context.sessionGeneration).toBe('gen-hosted-1');
    const { authorityFingerprint, ...unsigned } = context;
    expect(authorityFingerprint).toBe(computeHostAuthorityFingerprint(unsigned));
  });

  it('fails closed in hosted mode when startedBy is missing and never falls back to localOwner', () => {
    const service = createHostIntelligenceAuthorityService({
      sessionId: 'sess-hosted-2',
      sessionGeneration: 'gen-hosted-2',
      isCurrent: () => true,
      environmentKind: () => 'hosted',
      localOwner: () => ({ issuer: 'local', subject: 'owner', identityKind: 'local-owner' }),
      sessionRecord: () => ({ sessionId: 'sess-hosted-2' }),
      records: () => RECORDS,
    });

    try {
      service.resolve();
      expect.unreachable('hosted mode must fail closed without startedBy');
    } catch (error) {
      expect(error).toBeInstanceOf(HostIntelligenceAuthorityError);
      expect((error as HostIntelligenceAuthorityError).code).toBe('missing-hosted-credentials');
    }
  });

  it('fails closed when session is no longer current, missing, or workspace is revoked', () => {
    let current = true;
    let workspaceVisible = true;
    const service = createHostIntelligenceAuthorityService({
      sessionId: 'sess-rev-1',
      sessionGeneration: 'gen-rev-1',
      isCurrent: () => current,
      environmentKind: () => 'local',
      localOwner: () => ({ issuer: 'local', subject: 'owner', identityKind: 'local-owner' }),
      sessionRecord: () => ({ sessionId: 'sess-rev-1', workspaceId: 'ws-acme' }),
      records: () => RECORDS,
      allowsWorkspace: () => workspaceVisible,
    });

    expect(service.resolve().identityKind).toBe('local-owner');

    workspaceVisible = false;
    expect(() => service.resolve()).toThrowError(/not admitted or visible/);

    workspaceVisible = true;
    current = false;
    try {
      service.resolve();
      expect.unreachable('revoked session must fail closed');
    } catch (error) {
      expect(error).toBeInstanceOf(HostIntelligenceAuthorityError);
      expect((error as HostIntelligenceAuthorityError).code).toBe('revoked-authority');
    }
  });

  it('elevates to org-seat / organizational only with a verified host seat binding', () => {
    const service = createHostIntelligenceAuthorityService({
      sessionId: 'sess-seat-1',
      sessionGeneration: 'gen-seat-1',
      isCurrent: () => true,
      environmentKind: () => 'hosted',
      sessionRecord: () => ({
        sessionId: 'sess-seat-1',
        workspaceId: 'ws-acme',
        startedBy: { issuer: 'https://auth.example', subject: 'alice' },
      }),
      records: () => RECORDS,
      seatBinding: () => ({ seatId: 'seat-ceo', verified: true, workspaceId: 'ws-acme' }),
    });

    const context = service.resolve();
    expect(context.constituency).toBe('org-seat');
    expect(context.lane).toBe('organizational');
    expect(context.seatId).toBe('seat-ceo');
  });
});

describe('session audience admission and coordinator seat binding', () => {
  it('classifies private, shared, malformed, inherited, missing-ancestor, and cyclic shares safely', () => {
    expect(isSharedSessionShare(undefined)).toBe(false);
    expect(isSharedSessionShare({ visibility: 'private', interact: [] })).toBe(false);
    expect(isSharedSessionShare({ visibility: 'private', view: [], interact: [] })).toBe(false);
    expect(isSharedSessionShare({ visibility: 'team', interact: [] })).toBe(true);
    expect(isSharedSessionShare({ visibility: 'private', view: ['bob'], interact: [] })).toBe(true);
    expect(isSharedSessionShare({ visibility: 'private', interact: ['bob'] })).toBe(true);
    expect(isSharedSessionShare({ visibility: 'public' as 'private', interact: [] })).toBe(true);

    const tree = new Map<
      string,
      {
        parentSessionId?: string;
        share?: { visibility: 'private' | 'team'; view?: readonly string[]; interact: readonly string[] };
      }
    >([
      ['root-private', { share: { visibility: 'private', interact: [] } }],
      ['child-of-private', { parentSessionId: 'root-private' }],
      ['root-team', { share: { visibility: 'team', interact: [] } }],
      ['child-of-team', { parentSessionId: 'root-team' }],
      ['orphan-child', { parentSessionId: 'missing-parent' }],
      ['cycle-a', { parentSessionId: 'cycle-b' }],
      ['cycle-b', { parentSessionId: 'cycle-a' }],
    ]);
    const lookup = (id: string) => tree.get(id);

    expect(hasSharedSessionAudience('child-of-private', lookup)).toBe(false);
    expect(hasSharedSessionAudience('child-of-team', lookup)).toBe(true);
    expect(hasSharedSessionAudience('orphan-child', lookup)).toBe(true);
    expect(hasSharedSessionAudience('cycle-a', lookup)).toBe(true);
  });

  it('fails closed in the private lane on shared or inherited-shared sessions', () => {
    const tree = new Map([
      [
        'parent-shared',
        {
          sessionId: 'parent-shared',
          workspaceId: 'ws-acme',
          startedBy: { issuer: 'https://auth.example', subject: 'alice' },
          share: { visibility: 'private' as const, view: ['bob'], interact: [] },
        },
      ],
      [
        'child-private',
        {
          sessionId: 'child-private',
          workspaceId: 'ws-acme',
          parentSessionId: 'parent-shared',
          startedBy: { issuer: 'https://auth.example', subject: 'alice' },
        },
      ],
    ]);

    const service = createHostIntelligenceAuthorityService({
      sessionId: 'child-private',
      sessionGeneration: 'gen-shared-1',
      isCurrent: () => true,
      environmentKind: () => 'hosted',
      sessionRecord: () => tree.get('child-private'),
      records: () => RECORDS,
      allowsWorkspace: (id) => id === 'ws-acme',
      sessionAudience: (session) =>
        hasSharedSessionAudience(session.sessionId, (id) => tree.get(id)) ? 'shared' : 'private',
    });

    try {
      service.resolve();
      expect.unreachable('private lane must fail closed on shared session audience');
    } catch (error) {
      expect(error).toBeInstanceOf(HostIntelligenceAuthorityError);
      expect((error as HostIntelligenceAuthorityError).code).toBe('lane-audience-mismatch');
    }
  });

  it('binds unique live coordinator seats via production builder with zero implicit grants and fails closed on ambiguity', () => {
    const COORDINATOR = 'coordinator';
    const hubWorkspaces = [
      { id: 'ws-acme', available: true },
      { id: 'ws-sandbox', available: true, sandbox: 'docker' },
    ];
    const makeService = (
      sessionRecord: {
        sessionId: string;
        workspaceId?: string;
        parentSessionId?: string;
        sessionProvenance?: string;
        startedBy?: { issuer: string; subject: string; org?: string };
        share?: { visibility: 'private' | 'team'; view?: readonly string[]; interact: readonly string[] };
      },
      liveSessions: Array<{ id: string; workspaceId?: string; parentSessionId?: string; sessionProvenance?: string }>,
      environmentKind: 'local' | 'hosted' = 'hosted',
    ) =>
      createHostIntelligenceAuthorityService({
        sessionId: sessionRecord.sessionId,
        sessionGeneration: 'gen-coord-1',
        isCurrent: () => true,
        environmentKind: () => environmentKind,
        localOwner: () => ({ issuer: 'local', subject: 'owner', identityKind: 'local-owner' }),
        sessionRecord: () => sessionRecord,
        records: () => RECORDS,
        allowsWorkspace: (id) => hubWorkspaces.some((w) => w.id === id && w.available !== false && !w.sandbox),
        sessionAudience: (session) => (isSharedSessionShare(session.share) ? 'shared' : 'private'),
        seatBinding: (session) =>
          resolveHostCoordinatorSeatBinding({
            session,
            liveSession: liveSessions.find((entry) => entry.id === session.sessionId),
            liveSessions,
            hubWorkspaces,
            records: RECORDS,
            coordinatorProvenance: COORDINATOR,
          }),
      });

    const uniqueLive = { id: 'sess-coord', workspaceId: 'ws-acme', sessionProvenance: COORDINATOR };
    const hostedCoord = makeService(
      {
        sessionId: 'sess-coord',
        workspaceId: 'ws-acme',
        sessionProvenance: COORDINATOR,
        startedBy: { issuer: 'https://auth.example', subject: 'alice', org: 'acme' },
      },
      [uniqueLive],
    ).resolve();
    expect(hostedCoord.constituency).toBe('org-seat');
    expect(hostedCoord.lane).toBe('organizational');
    expect(hostedCoord.seatId).toBe('workspace-coordinator:ws-acme');
    expect(hostedCoord.grants).toEqual([]);
    expect(hostedCoord.permittedDestinations).toEqual([]);

    const regular = makeService(
      {
        sessionId: 'sess-worker',
        workspaceId: 'ws-acme',
        startedBy: { issuer: 'https://auth.example', subject: 'alice' },
      },
      [{ id: 'sess-worker', workspaceId: 'ws-acme' }, uniqueLive],
    ).resolve();
    expect(regular.constituency).toBe('personal');
    expect(regular.lane).toBe('private');
    expect(regular.seatId).toBeUndefined();

    const forked = makeService(
      {
        sessionId: 'sess-fork',
        workspaceId: 'ws-acme',
        parentSessionId: 'sess-coord',
        sessionProvenance: COORDINATOR,
        startedBy: { issuer: 'https://auth.example', subject: 'alice' },
      },
      [
        { id: 'sess-fork', workspaceId: 'ws-acme', parentSessionId: 'sess-coord', sessionProvenance: COORDINATOR },
        uniqueLive,
      ],
    ).resolve();
    expect(forked.constituency).toBe('personal');
    expect(forked.lane).toBe('private');
    expect(forked.seatId).toBeUndefined();

    expect(() =>
      makeService(
        {
          sessionId: 'sess-coord',
          workspaceId: 'ws-acme',
          sessionProvenance: COORDINATOR,
          startedBy: { issuer: 'https://auth.example', subject: 'alice' },
        },
        [uniqueLive, { id: 'sess-coord-2', workspaceId: 'ws-acme', sessionProvenance: COORDINATOR }],
      ).resolve(),
    ).toThrowError(HostIntelligenceAuthorityError);

    expect(() =>
      makeService(
        {
          sessionId: 'sess-coord',
          workspaceId: 'ws-acme',
          sessionProvenance: COORDINATOR,
          startedBy: { issuer: 'https://auth.example', subject: 'alice' },
        },
        [{ id: 'sess-coord', workspaceId: 'ws-acme' }],
      ).resolve(),
    ).toThrowError(HostIntelligenceAuthorityError);

    try {
      makeService(
        {
          sessionId: 'sess-coord-no-auth',
          workspaceId: 'ws-acme',
          sessionProvenance: COORDINATOR,
        },
        [{ id: 'sess-coord-no-auth', workspaceId: 'ws-acme', sessionProvenance: COORDINATOR }],
        'hosted',
      ).resolve();
      expect.unreachable('hosted coordinator without startedBy must fail closed');
    } catch (error) {
      expect(error).toBeInstanceOf(HostIntelligenceAuthorityError);
      expect((error as HostIntelligenceAuthorityError).code).toBe('missing-hosted-credentials');
    }
  });
});

describe('self-only wake destination derivation and foundation validator parity (Task #79)', () => {
  const NOW = '2026-12-21T01:00:00.000Z';

  it('derives private self-only destination for verified trusted private caller with current self-wake authority', () => {
    let selfWakeAuthorized = true;
    const service = createHostIntelligenceAuthorityService({
      sessionId: 'sess-priv-1',
      sessionGeneration: 'gen-priv-1',
      isCurrent: () => true,
      environmentKind: () => 'hosted',
      sessionRecord: () => ({
        sessionId: 'sess-priv-1',
        workspaceId: 'ws-acme',
        startedBy: { issuer: 'https://auth.example', subject: 'alice', org: 'acme' },
        trustedAssistant: true,
      }),
      records: () => RECORDS,
      allowsWorkspace: (id) => id === 'ws-acme',
      sessionAudience: () => 'private',
      permittedDestinations: (_session, target) => deriveHostSelfOnlyDestinations({ ...target, selfWakeAuthorized }),
    });

    const authorized = service.resolve();
    const expectedDest = `private:${authorized.partitionKey}`;
    expect(authorized.permittedDestinations).toEqual([expectedDest]);

    // Parity with actual foundation validator
    const { authorityFingerprint, ...unsigned } = authorized;
    expect(authorityFingerprint).toBe(computeHostAuthorityFingerprint(unsigned));
    expect(authorityFingerprint).toBe(computeAuthorityFingerprint(unsigned));
    const validated = validateAuthorityContext({ authority: authorized, now: NOW });
    expect(validated.authorityFingerprint).toBe(authorityFingerprint);
    expect(validated.permittedDestinations).toEqual([expectedDest]);

    // Destination enforcement: allowed only for own private partition
    expect(
      isDestinationAllowedForAudience(
        { scope: 'personal', partitionKey: authorized.partitionKey },
        expectedDest,
        validated,
      ),
    ).toBe(true);
    expect(
      isDestinationAllowedForAudience({ scope: 'personal', partitionKey: 'other-partition' }, expectedDest, validated),
    ).toBe(false);
    expect(
      isDestinationAllowedForAudience(
        { scope: 'personal', partitionKey: authorized.partitionKey },
        'org:acme',
        validated,
      ),
    ).toBe(false);
    expect(
      isDestinationAllowedForAudience(
        { scope: 'personal', partitionKey: authorized.partitionKey },
        'workspace:ws-acme',
        validated,
      ),
    ).toBe(false);

    // Revoking self-wake authority fails closed to empty destinations
    selfWakeAuthorized = false;
    const revoked = service.resolve();
    expect(revoked.permittedDestinations).toEqual([]);
    expect(validateAuthorityContext({ authority: revoked, now: NOW }).authorityFingerprint).toBe(
      revoked.authorityFingerprint,
    );
  });

  it('derives seat-only destination for verified eligible seat only when demonstrably authorized', () => {
    let selfWakeAuthorized = true;
    const COORDINATOR = 'coordinator';
    const hubWorkspaces = [{ id: 'ws-acme', available: true }];
    const liveSessions = [{ id: 'sess-seat-ok', workspaceId: 'ws-acme', sessionProvenance: COORDINATOR }];
    const service = createHostIntelligenceAuthorityService({
      sessionId: 'sess-seat-ok',
      sessionGeneration: 'gen-seat-ok',
      isCurrent: () => true,
      environmentKind: () => 'hosted',
      sessionRecord: () => ({
        sessionId: 'sess-seat-ok',
        workspaceId: 'ws-acme',
        sessionProvenance: COORDINATOR,
        startedBy: { issuer: 'https://auth.example', subject: 'alice', org: 'acme' },
        trustedAssistant: true,
      }),
      records: () => RECORDS,
      allowsWorkspace: (id) => id === 'ws-acme',
      seatBinding: (session) =>
        resolveHostCoordinatorSeatBinding({
          session,
          liveSession: liveSessions[0],
          liveSessions,
          hubWorkspaces,
          records: RECORDS,
          coordinatorProvenance: COORDINATOR,
        }),
      permittedDestinations: (_session, target) => deriveHostSelfOnlyDestinations({ ...target, selfWakeAuthorized }),
    });

    const authorized = service.resolve();
    const expectedSeatDest = 'seat:workspace-coordinator:ws-acme';
    expect(authorized.constituency).toBe('org-seat');
    expect(authorized.lane).toBe('organizational');
    expect(authorized.permittedDestinations).toEqual([expectedSeatDest]);

    // Parity with actual foundation validator
    const validated = validateAuthorityContext({ authority: authorized, now: NOW });
    expect(validated.authorityFingerprint).toBe(authorized.authorityFingerprint);
    expect(
      isDestinationAllowedForAudience(
        { scope: 'org-seat', seatId: 'workspace-coordinator:ws-acme' },
        expectedSeatDest,
        validated,
      ),
    ).toBe(true);
    expect(
      isDestinationAllowedForAudience(
        { scope: 'org-seat', seatId: 'workspace-coordinator:ws-other' },
        expectedSeatDest,
        validated,
      ),
    ).toBe(false);
    expect(
      isDestinationAllowedForAudience(
        { scope: 'org-seat', seatId: 'workspace-coordinator:ws-acme' },
        'org:acme',
        validated,
      ),
    ).toBe(false);

    // Without self-wake authority, fails closed even for verified seat
    selfWakeAuthorized = false;
    const unauthorized = service.resolve();
    expect(unauthorized.permittedDestinations).toEqual([]);
  });

  it('fails closed for untrusted callers, shared audience, missing callback, unverified seats, and hybrid lane', () => {
    expect(
      deriveHostSelfOnlyDestinations({
        sessionId: 'sess-1',
        lane: 'private',
        constituency: 'personal',
        partitionKey: 'personal:local:owner:',
        trustedAssistant: false,
        sessionAudience: 'private',
        selfWakeAuthorized: true,
      }),
    ).toEqual([]);

    expect(
      deriveHostSelfOnlyDestinations({
        sessionId: 'sess-1',
        lane: 'private',
        constituency: 'personal',
        partitionKey: 'personal:local:owner:',
        trustedAssistant: true,
        sessionAudience: 'shared',
        selfWakeAuthorized: true,
      }),
    ).toEqual([]);

    expect(
      deriveHostSelfOnlyDestinations({
        sessionId: 'sess-1',
        lane: 'organizational',
        constituency: 'org-seat',
        partitionKey: 'org-seat:seat-1:ws-acme:https%3A%2F%2Fauth.example:alice',
        trustedAssistant: true,
        sessionAudience: 'private',
        seatBinding: { seatId: 'seat-1', verified: false, workspaceId: 'ws-acme' },
        selfWakeAuthorized: true,
      }),
    ).toEqual([]);

    expect(
      deriveHostSelfOnlyDestinations({
        sessionId: 'sess-1',
        lane: 'organizational',
        constituency: 'hybrid-personal-supporting-org',
        partitionKey: 'workspace:ws-acme:https%3A%2F%2Fauth.example:alice',
        trustedAssistant: true,
        sessionAudience: 'private',
        seatBinding: { seatId: 'seat-1', verified: true, workspaceId: 'ws-acme' },
        selfWakeAuthorized: true,
      }),
    ).toEqual([]);

    // No permittedDestinations callback => empty destinations
    const noCallback = createHostIntelligenceAuthorityService({
      sessionId: 'sess-nocb',
      sessionGeneration: 'gen-nocb',
      isCurrent: () => true,
      environmentKind: () => 'local',
      localOwner: () => ({ issuer: 'local', subject: 'owner', identityKind: 'local-owner' }),
      sessionRecord: () => ({ sessionId: 'sess-nocb', trustedAssistant: true }),
      records: () => RECORDS,
    }).resolve();
    expect(noCallback.permittedDestinations).toEqual([]);
    expect(validateAuthorityContext({ authority: noCallback, now: NOW }).authorityFingerprint).toBe(
      noCallback.authorityFingerprint,
    );
  });

  it('maintains fingerprint parity with foundation validator across personal, personal-in-space, workspace, and org-seat contexts', () => {
    const cases = [
      composeHostIntelligenceAuthority({
        environmentKind: 'local',
        principal: { issuer: 'local', subject: 'owner', identityKind: 'local-owner' },
        records: RECORDS,
        partition: { kind: 'personal' },
        constituency: 'personal',
        sessionId: 'sess-p',
        sessionGeneration: 'gen-p',
        trustedAssistant: true,
        grants: [],
        permittedDestinations: [],
        derivePermittedDestinations: (target) =>
          deriveHostSelfOnlyDestinations({ ...target, selfWakeAuthorized: true }),
      }),
      composeHostIntelligenceAuthority({
        environmentKind: 'hosted',
        principal: { issuer: 'https://auth.example', subject: 'alice', identityKind: 'hosted', org: 'acme' },
        records: RECORDS,
        partition: {
          kind: 'personal-in-space',
          location: { parentSpaceId: 'sp-acme', parentIncarnation: 'inc-1', providerIdentity: 'host-eu-1' },
        },
        constituency: 'personal',
        sessionId: 'sess-pis',
        sessionGeneration: 'gen-pis',
        trustedAssistant: true,
        grants: [],
        permittedDestinations: [],
        derivePermittedDestinations: (target) =>
          deriveHostSelfOnlyDestinations({ ...target, selfWakeAuthorized: true }),
      }),
      composeHostIntelligenceAuthority({
        environmentKind: 'hosted',
        principal: { issuer: 'https://auth.example', subject: 'alice', identityKind: 'hosted' },
        records: RECORDS,
        partition: { kind: 'org-seat', workspaceId: 'ws-acme' },
        constituency: 'org-seat',
        lane: 'organizational',
        seatBinding: { seatId: 'seat-ceo', verified: true, workspaceId: 'ws-acme' },
        sessionId: 'sess-os',
        sessionGeneration: 'gen-os',
        trustedAssistant: true,
        grants: [],
        permittedDestinations: [],
        derivePermittedDestinations: (target) =>
          deriveHostSelfOnlyDestinations({ ...target, selfWakeAuthorized: true }),
      }),
    ];

    for (const ctx of cases) {
      const { authorityFingerprint, ...unsigned } = ctx;
      expect(authorityFingerprint).toBe(computeAuthorityFingerprint(unsigned));
      const validated = validateAuthorityContext({ authority: ctx, now: NOW });
      expect(validated.authorityFingerprint).toBe(authorityFingerprint);
    }
  });
});

describe('fail-closed nested personal-in-space partition resolution (c3/c4 canary tests)', () => {
  it('rejects org-seat constituency and root/malformed parentSpaceId on personal-in-space partitions', () => {
    expect(() =>
      composeHostIntelligenceAuthority({
        environmentKind: 'hosted',
        principal: { issuer: 'https://id.acme', subject: 'alice', identityKind: 'hosted', org: 'acme' },
        records: RECORDS,
        partition: {
          kind: 'personal-in-space',
          location: { parentSpaceId: 'sp-acme', parentIncarnation: 'inc-1', providerIdentity: 'host-eu-1' },
        },
        constituency: 'org-seat',
        sessionId: 'sess-bad-constituency',
        sessionGeneration: 'gen-1',
        trustedAssistant: true,
        seatBinding: { seatId: 'seat-1', verified: true },
        grants: [],
        permittedDestinations: [],
      }),
    ).toThrow(expect.objectContaining({ code: 'lane-audience-mismatch' }));

    for (const badParent of ['personal', '@space:personal', ' sp-acme ', '']) {
      expect(() =>
        composeHostIntelligenceAuthority({
          environmentKind: 'hosted',
          principal: { issuer: 'https://id.acme', subject: 'alice', identityKind: 'hosted', org: 'acme' },
          records: RECORDS,
          partition: {
            kind: 'personal-in-space',
            location: { parentSpaceId: badParent, parentIncarnation: 'inc-1', providerIdentity: 'host-eu-1' },
          },
          constituency: 'personal',
          sessionId: 'sess-bad-parent',
          sessionGeneration: 'gen-1',
          trustedAssistant: true,
          grants: [],
          permittedDestinations: [],
        }),
      ).toThrow(expect.objectContaining({ code: 'invalid-partition' }));
    }
  });

  it('resolves verified partitions via PoSpaceService, enforces caller/incarnation/generation isolation, and invalidates on reload', async () => {
    const resolver = createHostPersonalPartitionResolver();
    const alice = { issuer: 'https://id.acme', subject: 'alice', identityKind: 'hosted' as const, org: 'acme' };
    const bob = { issuer: 'https://id.acme', subject: 'bob', identityKind: 'hosted' as const, org: 'acme' };
    const controller = new AbortController();

    // No space service attached -> fails closed.
    expect(
      await resolver.resolveVerifiedPartition({
        sessionId: 'sess-1',
        sessionGeneration: 'gen-1',
        parentSpaceId: 'sp-acme',
        principal: alice,
        signal: controller.signal,
      }),
    ).toBeUndefined();

    // Disabled nested storage policy (resolvePartition returns undefined) -> fails closed.
    const disabledDetach = resolver.setSpaceService({
      async resolvePartition() {
        return undefined;
      },
    });
    expect(
      await resolver.resolveVerifiedPartition({
        sessionId: 'sess-1',
        sessionGeneration: 'gen-1',
        parentSpaceId: 'sp-acme',
        principal: alice,
        signal: controller.signal,
      }),
    ).toBeUndefined();
    disabledDetach();

    // Enabled stub returning mismatched parentSpaceId / missing incarnation -> fails closed.
    let incarnation = 'inc-1';
    let returnedParent = 'sp-other';
    const detach = resolver.setSpaceService({
      async resolvePartition(caller, target) {
        return {
          root: '/tmp/canary-private-root',
          parentSpaceId: returnedParent,
          parentIncarnation: incarnation,
          providerIdentity: 'host-eu-1',
          partitionId: `${caller.principal?.subject ?? 'none'}:${target.parentSpaceId}:${incarnation}`,
          capabilities: PO_PERSONAL_SPACE_CAPABILITIES,
        };
      },
    });
    expect(
      await resolver.resolveVerifiedPartition({
        sessionId: 'sess-1',
        sessionGeneration: 'gen-1',
        parentSpaceId: 'sp-acme',
        principal: alice,
        signal: controller.signal,
      }),
    ).toBeUndefined();

    returnedParent = 'sp-acme';
    incarnation = '';
    expect(
      await resolver.resolveVerifiedPartition({
        sessionId: 'sess-1',
        sessionGeneration: 'gen-1',
        parentSpaceId: 'sp-acme',
        principal: alice,
        signal: controller.signal,
      }),
    ).toBeUndefined();

    incarnation = 'inc-1';
    const verified = await resolver.resolveVerifiedPartition({
      sessionId: 'sess-1',
      sessionGeneration: 'gen-1',
      parentSpaceId: 'sp-acme',
      principal: alice,
      signal: controller.signal,
    });
    expect(verified?.location).toEqual({
      parentSpaceId: 'sp-acme',
      parentIncarnation: 'inc-1',
      providerIdentity: 'host-eu-1',
    });

    // Exact caller, parentSpaceId, and generation succeed; any mismatch fails closed.
    expect(resolver.getVerifiedPartition({ sessionId: 'sess-1', parentSpaceId: 'sp-acme' }, alice, 'gen-1')).toEqual(
      verified,
    );
    expect(
      resolver.getVerifiedPartition({ sessionId: 'sess-1', parentSpaceId: 'sp-acme' }, bob, 'gen-1'),
    ).toBeUndefined();
    expect(
      resolver.getVerifiedPartition({ sessionId: 'sess-1', parentSpaceId: 'sp-other' }, alice, 'gen-1'),
    ).toBeUndefined();
    expect(
      resolver.getVerifiedPartition({ sessionId: 'sess-1', parentSpaceId: 'sp-acme' }, alice, 'gen-2'),
    ).toBeUndefined();

    // Space service disposal immediately invalidates the cached verified partition.
    detach();
    expect(
      resolver.getVerifiedPartition({ sessionId: 'sess-1', parentSpaceId: 'sp-acme' }, alice, 'gen-1'),
    ).toBeUndefined();
  });

  it('discards in-flight partition resolution when the Space service reloads or aborts', async () => {
    const resolver = createHostPersonalPartitionResolver();
    let finish!: (value: undefined) => void;
    const detach = resolver.setSpaceService({
      resolvePartition() {
        return new Promise((resolve) => {
          finish = resolve as (value: undefined) => void;
        });
      },
    });
    const controller = new AbortController();
    const pending = resolver.resolveVerifiedPartition({
      sessionId: 'sess-inflight',
      sessionGeneration: 'gen-1',
      parentSpaceId: 'sp-acme',
      principal: { issuer: 'https://id.acme', subject: 'alice', identityKind: 'hosted', org: 'acme' },
      signal: controller.signal,
    });
    detach();
    finish(undefined);
    expect(await pending).toBeUndefined();
  });

  it('fails closed in createHostIntelligenceAuthorityService without falling back to root personal or workspace', () => {
    let resolverCalls = 0;
    const missingCreds = createHostIntelligenceAuthorityService({
      sessionId: 'sess-nested',
      sessionGeneration: 'gen-1',
      isCurrent: () => true,
      environmentKind: () => 'hosted',
      localOwner: () => ({ issuer: 'local', subject: 'owner', identityKind: 'local-owner' }),
      sessionRecord: () => ({ sessionId: 'sess-nested', parentSpaceId: 'sp-acme', workspaceId: 'ws-acme' }),
      records: () => RECORDS,
      personalPartition: () => {
        resolverCalls += 1;
        return undefined;
      },
    });
    expect(() => missingCreds.resolve()).toThrow(expect.objectContaining({ code: 'missing-hosted-credentials' }));
    expect(resolverCalls).toBe(0);

    // Disabled/unavailable nested partition must never fall back to personal or workspace.
    const disabled = createHostIntelligenceAuthorityService({
      sessionId: 'sess-nested',
      sessionGeneration: 'gen-1',
      isCurrent: () => true,
      environmentKind: () => 'hosted',
      sessionRecord: () => ({
        sessionId: 'sess-nested',
        parentSpaceId: 'sp-acme',
        workspaceId: 'ws-acme',
        startedBy: { issuer: 'https://id.acme', subject: 'alice', org: 'acme' },
      }),
      records: () => RECORDS,
      personalPartition: () => undefined,
    });
    expect(() => disabled.resolve()).toThrow(expect.objectContaining({ code: 'invalid-partition' }));

    // Mismatched parentSpaceId from resolver -> cross-partition-access.
    const mismatched = createHostIntelligenceAuthorityService({
      sessionId: 'sess-nested',
      sessionGeneration: 'gen-1',
      isCurrent: () => true,
      environmentKind: () => 'hosted',
      sessionRecord: () => ({
        sessionId: 'sess-nested',
        parentSpaceId: 'sp-acme',
        startedBy: { issuer: 'https://id.acme', subject: 'alice', org: 'acme' },
      }),
      records: () => RECORDS,
      personalPartition: () => ({
        kind: 'personal-in-space',
        location: { parentSpaceId: 'sp-other', parentIncarnation: 'inc-1', providerIdentity: 'host-eu-1' },
      }),
    });
    expect(() => mismatched.resolve()).toThrow(expect.objectContaining({ code: 'cross-partition-access' }));

    // Verified coordinator org-seat binding cannot elevate a nested personal-in-space session.
    const elevated = createHostIntelligenceAuthorityService({
      sessionId: 'sess-nested',
      sessionGeneration: 'gen-1',
      isCurrent: () => true,
      environmentKind: () => 'hosted',
      sessionRecord: () => ({
        sessionId: 'sess-nested',
        parentSpaceId: 'sp-acme',
        workspaceId: 'ws-acme',
        startedBy: { issuer: 'https://id.acme', subject: 'alice', org: 'acme' },
      }),
      records: () => RECORDS,
      seatBinding: () => ({ seatId: 'workspace-coordinator:ws-acme', verified: true, workspaceId: 'ws-acme' }),
      personalPartition: () => ({
        kind: 'personal-in-space',
        location: { parentSpaceId: 'sp-acme', parentIncarnation: 'inc-1', providerIdentity: 'host-eu-1' },
      }),
    });
    expect(() => elevated.resolve()).toThrow(expect.objectContaining({ code: 'lane-audience-mismatch' }));

    // Shared audience on nested personal-in-space session fails closed.
    const shared = createHostIntelligenceAuthorityService({
      sessionId: 'sess-nested',
      sessionGeneration: 'gen-1',
      isCurrent: () => true,
      environmentKind: () => 'hosted',
      sessionRecord: () => ({
        sessionId: 'sess-nested',
        parentSpaceId: 'sp-acme',
        startedBy: { issuer: 'https://id.acme', subject: 'alice', org: 'acme' },
        share: { visibility: 'team', interact: [] },
      }),
      records: () => RECORDS,
      personalPartition: () => ({
        kind: 'personal-in-space',
        location: { parentSpaceId: 'sp-acme', parentIncarnation: 'inc-1', providerIdentity: 'host-eu-1' },
      }),
    });
    expect(() => shared.resolve()).toThrow(expect.objectContaining({ code: 'lane-audience-mismatch' }));

    // Throwing resolver fails closed as revoked-authority.
    const throwing = createHostIntelligenceAuthorityService({
      sessionId: 'sess-nested',
      sessionGeneration: 'gen-1',
      isCurrent: () => true,
      environmentKind: () => 'hosted',
      sessionRecord: () => ({
        sessionId: 'sess-nested',
        parentSpaceId: 'sp-acme',
        startedBy: { issuer: 'https://id.acme', subject: 'alice', org: 'acme' },
      }),
      records: () => RECORDS,
      personalPartition: () => {
        throw new Error('CANARY_INTERNAL_FAILURE');
      },
    });
    expect(() => throwing.resolve()).toThrow(expect.objectContaining({ code: 'revoked-authority' }));
  });

  it('isolates canary partitions across people and parent incarnations in createHostIntelligenceAuthorityService', () => {
    const make = (subject: string, parentIncarnation: string) =>
      createHostIntelligenceAuthorityService({
        sessionId: `sess-${subject}-${parentIncarnation}`,
        sessionGeneration: 'gen-1',
        isCurrent: () => true,
        environmentKind: () => 'hosted',
        sessionRecord: () => ({
          sessionId: `sess-${subject}-${parentIncarnation}`,
          parentSpaceId: 'sp-acme',
          startedBy: { issuer: 'https://id.acme', subject, org: 'acme' },
          trustedAssistant: true,
        }),
        records: () => RECORDS,
        personalPartition: () => ({
          kind: 'personal-in-space',
          location: { parentSpaceId: 'sp-acme', parentIncarnation, providerIdentity: 'host-eu-1' },
        }),
        permittedDestinations: (_session, target) =>
          deriveHostSelfOnlyDestinations({ ...target, selfWakeAuthorized: true }),
      }).resolve();

    const alice1 = make('alice', 'inc-1');
    const bob1 = make('bob', 'inc-1');
    const alice2 = make('alice', 'inc-2');

    expect(alice1.lane).toBe('private');
    expect(alice1.constituency).toBe('personal');
    expect(alice1.parentSpaceId).toBe('sp-acme');
    expect(alice1.partitionKey).not.toBe(bob1.partitionKey);
    expect(alice1.partitionKey).not.toBe(alice2.partitionKey);
    expect(alice1.authorityFingerprint).not.toBe(bob1.authorityFingerprint);
    expect(alice1.authorityFingerprint).not.toBe(alice2.authorityFingerprint);
    expect(alice1.permittedDestinations).toEqual([`private:${alice1.partitionKey}`]);
    expect(bob1.permittedDestinations).toEqual([`private:${bob1.partitionKey}`]);
    expect(
      isDestinationAllowedForAudience(
        { scope: 'personal-in-space', partitionKey: alice1.partitionKey },
        alice1.permittedDestinations[0]!,
        bob1,
      ),
    ).toBe(false);
  });

  it('evicts stale cached partitions on invalid input, thrown resolution, abort, and out-of-order completion', async () => {
    const resolver = createHostPersonalPartitionResolver();
    const alice = { issuer: 'https://id.acme', subject: 'alice', identityKind: 'hosted' as const, org: 'acme' };
    let mode: 'ok' | 'throw' | 'abort' | 'defer' = 'ok';
    let releaseDeferred!: () => void;
    const detach = resolver.setSpaceService({
      async resolvePartition(caller, target) {
        if (mode === 'throw') throw new Error('CANARY_REVOKED');
        if (mode === 'defer') {
          await new Promise<void>((res) => {
            releaseDeferred = res;
          });
        }
        return {
          root: '/tmp/canary-private-root',
          parentSpaceId: target.parentSpaceId,
          parentIncarnation: 'inc-1',
          providerIdentity: 'host-eu-1',
          partitionId: `${caller.principal?.subject ?? 'none'}:${target.parentSpaceId}:inc-1`,
          capabilities: PO_PERSONAL_SPACE_CAPABILITIES,
        };
      },
    });

    const controller = new AbortController();
    const first = await resolver.resolveVerifiedPartition({
      sessionId: 'sess-evict',
      sessionGeneration: 'gen-1',
      parentSpaceId: 'sp-acme',
      principal: alice,
      signal: controller.signal,
    });
    expect(first).toBeDefined();

    // Invalid parentSpaceId evicts stale entry.
    expect(
      await resolver.resolveVerifiedPartition({
        sessionId: 'sess-evict',
        sessionGeneration: 'gen-1',
        parentSpaceId: '@space:personal',
        principal: alice,
        signal: controller.signal,
      }),
    ).toBeUndefined();
    expect(resolver.getVerifiedPartition({ sessionId: 'sess-evict' }, alice, 'gen-1')).toBeUndefined();

    // Re-prime, then thrown resolution evicts stale entry.
    expect(
      await resolver.resolveVerifiedPartition({
        sessionId: 'sess-evict',
        sessionGeneration: 'gen-1',
        parentSpaceId: 'sp-acme',
        principal: alice,
        signal: controller.signal,
      }),
    ).toBeDefined();
    mode = 'throw';
    await expect(
      resolver.resolveVerifiedPartition({
        sessionId: 'sess-evict',
        sessionGeneration: 'gen-1',
        parentSpaceId: 'sp-acme',
        principal: alice,
        signal: controller.signal,
      }),
    ).rejects.toThrow('CANARY_REVOKED');
    expect(resolver.getVerifiedPartition({ sessionId: 'sess-evict' }, alice, 'gen-1')).toBeUndefined();

    // Re-prime, then aborted signal after resolve evicts stale entry.
    mode = 'ok';
    expect(
      await resolver.resolveVerifiedPartition({
        sessionId: 'sess-evict',
        sessionGeneration: 'gen-1',
        parentSpaceId: 'sp-acme',
        principal: alice,
        signal: controller.signal,
      }),
    ).toBeDefined();
    const aborted = new AbortController();
    mode = 'defer';
    const pendingAbort = resolver.resolveVerifiedPartition({
      sessionId: 'sess-evict',
      sessionGeneration: 'gen-1',
      parentSpaceId: 'sp-acme',
      principal: alice,
      signal: aborted.signal,
    });
    aborted.abort();
    releaseDeferred();
    expect(await pendingAbort).toBeUndefined();
    expect(resolver.getVerifiedPartition({ sessionId: 'sess-evict' }, alice, 'gen-1')).toBeUndefined();

    // Out-of-order stale in-flight resolution cannot resurrect a cleared session.
    const pendingStale = resolver.resolveVerifiedPartition({
      sessionId: 'sess-race',
      sessionGeneration: 'gen-1',
      parentSpaceId: 'sp-acme',
      principal: alice,
      signal: controller.signal,
    });
    const releaseOld = releaseDeferred;
    resolver.clearSession('sess-race');
    const replacement = resolver.resolveVerifiedPartition({
      sessionId: 'sess-race',
      sessionGeneration: 'gen-2',
      parentSpaceId: 'sp-acme',
      principal: alice,
      signal: controller.signal,
    });
    releaseOld();
    expect(await pendingStale).toBeUndefined();
    expect(resolver.getVerifiedPartition({ sessionId: 'sess-race' }, alice, 'gen-1')).toBeUndefined();
    releaseDeferred();
    expect(await replacement).toBeDefined();
    expect(resolver.getVerifiedPartition({ sessionId: 'sess-race' }, alice, 'gen-2')).toBeDefined();
    detach();
  });

  it('documents the Node runtime trust boundary without fabricating parentSpaceId or enabling nested storage', () => {
    const runtimeSource = readFileSync(resolve(import.meta.dirname, '../../src/builders/server/runtime.ts'), 'utf8');
    const spaceRootSource = readFileSync(
      resolve(import.meta.dirname, '../../../../default/po-space/src/extensions/(backend)/root.server.ts'),
      'utf8',
    );
    expect(runtimeSource).toContain('personalPartitionResolver.setSpaceService(space)');
    expect(runtimeSource).toContain(
      'personalPartitionResolver.getVerifiedPartition(session, principal, intelligenceSessionGeneration)',
    );
    expect(runtimeSource).toContain('personalPartitionResolver.clearSession(sessionOptions.sessionId)');
    expect(runtimeSource).not.toContain('parentSpaceId:');
    expect(spaceRootSource).toContain('personalPartitions: { enabled: false }');
  });
});
