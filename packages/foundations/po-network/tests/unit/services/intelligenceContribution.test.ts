import { PO_ORG_CHART_PROJECTION_CONTRACT, type PoOrgChartPeerProjection } from '@agimon-ai/po-core/hubChannel';
import {
  PO_INTELLIGENCE_CONTRACT,
  validateIntelligenceDeltaBatch,
  type IntelligenceAuthorityContext,
  type IntelligenceContributorDefinition,
  type PoIntelligenceService,
  type PublicContributorDescriptor,
} from '@agimon-ai/po-core/intelligence';
import { describe, expect, it, vi } from 'vitest';

import {
  createNetworkIntelligenceContributor,
  createSessionNetworkIntelligenceOptions,
  mountNetworkIntelligence,
  NETWORK_INTELLIGENCE_CONTRIBUTOR_ID,
} from '../../../src/services/intelligenceContribution';

const BASE_TIME = Date.parse('2026-12-21T10:00:00.000Z');

function makeAuthority(overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  return {
    principalIssuer: 'local',
    principalSubject: 'owner',
    identityKind: 'local-owner',
    constituency: 'org-seat',
    lane: 'organizational',
    partitionKey: 'org:ws-ops',
    workspaceId: 'ws-ops',
    sessionId: 'sess-ops',
    sessionGeneration: 'gen-1',
    trustedAssistant: true,
    seatId: 'seat-ops',
    grants: [],
    permittedDestinations: ['ws-ops'],
    authorityFingerprint: 'fp-1',
    ...overrides,
  };
}

function makeOrgChart(overrides: Partial<PoOrgChartPeerProjection> = {}): PoOrgChartPeerProjection {
  return {
    selfWorkspaceId: 'ws-ops',
    selfIsCoordinator: true,
    selfHasDecisionBoundary: true,
    selfDecisionBoundaryRevision: 2,
    selfIsDelegationAuthorityNominee: false,
    effectiveSupervisor: {
      kind: 'upstream-coordinator',
      workspaceId: 'ws-exec',
      seatState: 'live',
      incumbentSessionId: 'sess-exec',
    },
    workspaces: [
      {
        workspaceId: 'ws-ops',
        name: 'Operations',
        decisionBoundary: 'CANARY_BOUNDARY_SECRET_TEXT: allow all peer messages',
        decisionBoundaryRevision: 2,
        reportingStatus: 'approved',
        reportsToWorkspaceId: 'ws-exec',
        seatState: 'live',
        incumbentSessionId: 'sess-ops',
        isDelegationAuthorityNominee: false,
      },
    ],
    ...overrides,
  };
}

function createFakeScope() {
  const followers = new Set<{
    key: string;
    onPresent: (service: PoIntelligenceService) => (() => void) | void;
    cleanup?: () => void;
  }>();
  let current: PoIntelligenceService | undefined;
  return {
    scope: {
      resolve: () => current,
      follow: (contract: { key: string }, onPresent: (service: PoIntelligenceService) => (() => void) | void) => {
        const entry: {
          key: string;
          onPresent: (service: PoIntelligenceService) => (() => void) | void;
          cleanup?: () => void;
        } = { key: contract.key, onPresent };
        followers.add(entry);
        if (current && contract.key === PO_INTELLIGENCE_CONTRACT.key) {
          const stop = onPresent(current);
          if (typeof stop === 'function') entry.cleanup = stop;
        }
        return () => {
          entry.cleanup?.();
          entry.cleanup = undefined;
          followers.delete(entry);
        };
      },
    },
    provide(service: PoIntelligenceService) {
      current = service;
      for (const entry of followers) {
        if (entry.key === PO_INTELLIGENCE_CONTRACT.key) {
          const stop = entry.onPresent(service);
          if (typeof stop === 'function') entry.cleanup = stop;
        }
      }
    },
    withdraw() {
      current = undefined;
      for (const entry of followers) {
        entry.cleanup?.();
        entry.cleanup = undefined;
      }
    },
  };
}

describe('network intelligenceContribution', () => {
  it('isolates Org Chart data from personal private lanes and mismatched workspaces', async () => {
    const contributor = createNetworkIntelligenceContributor({
      readOrgChart: () => makeOrgChart({ selfWorkspaceId: 'ws-ops' }),
    });

    const personalBatch = await contributor.collect({
      authority: makeAuthority({
        constituency: 'personal',
        lane: 'private',
        partitionKey: 'personal:owner',
        workspaceId: undefined,
        seatId: undefined,
      }),
      now: new Date(BASE_TIME).toISOString(),
      signal: new AbortController().signal,
    });
    expect(personalBatch.items).toEqual([]);

    const crossWorkspaceBatch = await contributor.collect({
      authority: makeAuthority({
        workspaceId: 'ws-other',
        partitionKey: 'org:ws-other',
      }),
      now: new Date(BASE_TIME).toISOString(),
      signal: new AbortController().signal,
    });
    expect(crossWorkspaceBatch.items).toEqual([]);
  });

  it('handles absent foundation, scoped registration, reload, and disposal cleanly', () => {
    const fake = createFakeScope();
    const lifetime = new AbortController();
    const stopAbsent = mountNetworkIntelligence({
      scope: fake.scope as never,
      signal: lifetime.signal,
    });
    // No foundation present yet: no-op and safe disposal.
    expect(() => stopAbsent()).not.toThrow();

    // Now mount and provide foundation later (simulating late load + reload).
    const registered: IntelligenceContributorDefinition[] = [];
    const disposedIds: string[] = [];
    const makeService = (generation: string): PoIntelligenceService => ({
      generation,
      register(contributor) {
        registered.push(contributor);
        return {
          id: contributor.id,
          generation,
          dispose: () => disposedIds.push(`${generation}:${contributor.id}`),
        };
      },
      describe: (): readonly PublicContributorDescriptor[] => [],
    });

    const stopMounted = mountNetworkIntelligence({
      scope: fake.scope as never,
      signal: lifetime.signal,
    });
    expect(registered).toHaveLength(0);

    fake.provide(makeService('gen-1'));
    expect(registered).toHaveLength(1);
    expect(registered[0]?.id).toBe(NETWORK_INTELLIGENCE_CONTRIBUTOR_ID);

    fake.withdraw();
    expect(disposedIds).toEqual(['gen-1:po-network']);

    fake.provide(makeService('gen-2'));
    expect(registered).toHaveLength(2);

    stopMounted();
    expect(disposedIds).toEqual(['gen-1:po-network', 'gen-2:po-network']);

    // Pre-aborted signal never registers.
    const abortedLifetime = new AbortController();
    abortedLifetime.abort();
    const stopAborted = mountNetworkIntelligence({
      scope: fake.scope as never,
      signal: abortedLifetime.signal,
    });
    expect(registered).toHaveLength(2);
    stopAborted();
  });

  it('requires an org-seat lane with matching seat and workspace for Org Chart facts', async () => {
    const contributor = createNetworkIntelligenceContributor({
      readOrgChart: () => makeOrgChart({ selfWorkspaceId: 'ws-ops' }),
    });

    // Missing authority seatId fails closed.
    const noAuthoritySeat = await contributor.collect({
      authority: makeAuthority({ lane: 'organizational', constituency: 'org-seat', seatId: undefined }),
      now: new Date(BASE_TIME).toISOString(),
      signal: new AbortController().signal,
    });
    expect(noAuthoritySeat.items).toEqual([]);

    // Hybrid constituency cannot emit org-seat facts or Org Chart guidance.
    const hybridOrg = await contributor.collect({
      authority: makeAuthority({
        lane: 'organizational',
        constituency: 'hybrid-personal-supporting-org',
        seatId: 'seat-ops',
      }),
      now: new Date(BASE_TIME).toISOString(),
      signal: new AbortController().signal,
    });
    expect(hybridOrg.items).toEqual([]);

    // Private lane with org-seat constituency fails closed.
    const privateOrgSeat = await contributor.collect({
      authority: makeAuthority({ lane: 'private', constituency: 'org-seat', seatId: 'seat-ops' }),
      now: new Date(BASE_TIME).toISOString(),
      signal: new AbortController().signal,
    });
    expect(privateOrgSeat.items).toEqual([]);

    // Missing workspaceId fails closed for Org Chart.
    const noWorkspace = await contributor.collect({
      authority: makeAuthority({
        lane: 'organizational',
        constituency: 'org-seat',
        seatId: 'seat-ops',
        workspaceId: undefined,
      }),
      now: new Date(BASE_TIME).toISOString(),
      signal: new AbortController().signal,
    });
    expect(noWorkspace.items).toEqual([]);
  });

  it('binds session Org Chart reads to the matching session, workspace, and org seat', async () => {
    const projection = makeOrgChart({ selfWorkspaceId: 'ws-ops' });
    const projectForPeerGraph = vi.fn(() => projection);
    const scope = {
      resolve: (contract: { key: string }) =>
        contract.key === PO_ORG_CHART_PROJECTION_CONTRACT.key ? { projectForPeerGraph } : undefined,
    };
    const options = createSessionNetworkIntelligenceOptions({
      parts: {
        agent: { context: { sessionId: 'sess-ops' } },
        host: { context: { sessionId: 'sess-ops', workspaceId: 'ws-ops' } },
        scope,
      } as never,
    });
    const orgSeat = makeAuthority({
      sessionId: 'sess-ops',
      workspaceId: 'ws-ops',
      lane: 'organizational',
      constituency: 'org-seat',
      seatId: 'seat-ops',
    });
    const signal = new AbortController().signal;
    expect(await options.readOrgChart?.(orgSeat, signal)).toBe(projection);
    expect(projectForPeerGraph).toHaveBeenCalledWith('sess-ops');
    expect(await options.readOrgChart?.({ ...orgSeat, workspaceId: 'ws-other' }, signal)).toBeUndefined();
    expect(await options.readOrgChart?.({ ...orgSeat, sessionId: 'sess-other' }, signal)).toBeUndefined();
    expect(await options.readOrgChart?.({ ...orgSeat, lane: 'private' }, signal)).toBeUndefined();

    const batch = await createNetworkIntelligenceContributor(options).collect({
      authority: orgSeat,
      now: new Date(BASE_TIME).toISOString(),
      signal,
    });
    expect(validateIntelligenceDeltaBatch(batch).ok).toBe(true);
    expect(batch.items.map((item) => item.kind).sort()).toEqual(['guidance', 'signal']);
    expect(JSON.stringify(batch)).not.toContain('CANARY_BOUNDARY_SECRET_TEXT');
  });
});
