import {
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAuthorityContext,
  type IntelligenceContribution,
  type IntelligenceDirection,
  type IntelligenceInspectionHandle,
  type IntelligenceOpportunity,
  type IntelligenceSignal,
  type IntelligenceSuppression,
} from '@agimon-ai/po-core/intelligence';
import { describe, expect, it, vi } from 'vitest';

import { createIntelligenceRuntime } from '../../../src/extensions/workspaces/sessions/(backend)/_lib/intelligenceRuntime';
import { buildIntelligenceAuthorityContext } from '../../../src/services/authority';
import { createConcurrencyLimiter } from '../../../src/services/collection';
import { createCursorStore } from '../../../src/services/collection/cursors';
import { DEFAULT_COLLECTION_BUDGETS } from '../../../src/services/collection/types';
import { createContributorRegistry } from '../../../src/services/contributorRegistry';
import { createIntelligenceEngine } from '../../../src/services/engine';
import { createSteeringPacketCache } from '../../../src/services/steeringPacket';

const NOW = '2026-12-21T12:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const FUTURE = '2026-12-21T13:00:00.000Z';

function makeAuthority(
  overrides: {
    sessionId?: string;
    sessionGeneration?: string;
    permittedDestinations?: readonly string[];
    lane?: 'private' | 'organizational';
    partitionKey?: string;
    spaceId?: string;
  } = {},
): IntelligenceAuthorityContext {
  const lane = overrides.lane ?? 'private';
  const baseInput = {
    environmentKind: 'local' as const,
    principal: {
      issuer: 'local',
      subject: 'owner',
      identityKind: 'local-owner' as const,
    },
    workspaceAdmission: {
      workspaceId: 'ws-1',
      admitted: true,
    },
    partition: {
      kind: lane === 'organizational' ? ('org-seat' as const) : ('personal' as const),
      spaceId: overrides.spaceId ?? 'space-1',
      workspaceId: 'ws-1',
    },
    constituency: lane === 'organizational' ? ('org-seat' as const) : ('personal' as const),
    lane,
    sessionId: overrides.sessionId ?? 'sess-1',
    sessionGeneration: overrides.sessionGeneration ?? 'host-gen-1',
    grants: ['intelligence:collect'],
    trustedAssistant: false,
  };
  if (overrides.permittedDestinations !== undefined) {
    return buildIntelligenceAuthorityContext({
      ...baseInput,
      permittedDestinations: overrides.permittedDestinations,
    });
  }
  const probe = buildIntelligenceAuthorityContext({
    ...baseInput,
    permittedDestinations: [],
  });
  return buildIntelligenceAuthorityContext({
    ...baseInput,
    permittedDestinations: [`private:${probe.partitionKey}`],
  });
}

function makeSignal(overrides: Partial<IntelligenceSignal> & { id: string }): IntelligenceSignal {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'signal',
    revision: 'rev-1',
    observedAt: NOW,
    expiresAt: FUTURE,
    audience: { scope: 'personal', partitionKey: 'unused-overwritten-by-barrier' },
    signalType: 'task-status',
    state: 'open',
    summary: `Signal ${overrides.id}`,
    references: [{ namespace: 'tasks', resourceType: 'task', resourceId: overrides.id, revision: 'rev-1' }],
    correlationKeys: [],
    ...overrides,
  };
}

function makeOpportunity(overrides: Partial<IntelligenceOpportunity> & { id: string }): IntelligenceOpportunity {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'opportunity',
    revision: 'rev-1',
    observedAt: NOW,
    expiresAt: FUTURE,
    audience: { scope: 'personal', partitionKey: 'unused-overwritten-by-barrier' },
    intent: 'act',
    summary: `Summary for ${overrides.id}`,
    references: [{ namespace: 'tasks', resourceType: 'task', resourceId: overrides.id, revision: 'rev-1' }],
    evidenceRefs: [],
    correlationKeys: [],
    expectedBenefit: 'Keep work unblocked.',
    ...overrides,
  };
}

function makeDirection(id: string): IntelligenceDirection {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'direction',
    id,
    revision: 'rev-1',
    observedAt: NOW,
    expiresAt: FUTURE,
    audience: { scope: 'personal', partitionKey: 'unused-overwritten-by-barrier' },
    constituency: 'personal',
    objectiveRef: { namespace: 'goals', resourceType: 'goal', resourceId: id, revision: 'rev-1' },
    desiredOutcome: 'Prioritize shipping Phase 1C.',
    priority: 'high',
    references: [{ namespace: 'goals', resourceType: 'goal', resourceId: id, revision: 'rev-1' }],
    correlationKeys: [],
  };
}

function makeSuppression(
  id: string,
  targetNamespace: string,
  resourceType: string,
  resourceId: string,
): IntelligenceSuppression {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'suppression',
    id,
    revision: 'rev-1',
    observedAt: NOW,
    expiresAt: FUTURE,
    audience: { scope: 'personal', partitionKey: 'unused-overwritten-by-barrier' },
    references: [{ namespace: targetNamespace, resourceType, resourceId, revision: 'rev-1' }],
    targetRefs: [{ namespace: targetNamespace, resourceType, resourceId, revision: 'rev-1' }],
    reason: 'dismissed',
    until: FUTURE,
  };
}

describe('createIntelligenceEngine', () => {
  it('fails closed when live host authority is missing even if request supplies valid authority', async () => {
    const registry = createContributorRegistry({ generation: 'reg-gen-1' });
    const collectSpy = vi.fn(() => ({ items: [] as IntelligenceContribution[] }));
    registry.register({
      id: 'tasks',
      label: 'Tasks',
      version: '1.0.0',
      description: 'Task signals.',
      families: ['signal'],
      collect: collectSpy,
    });

    const engine = createIntelligenceEngine({
      registry,
      resolveAuthority: () => undefined,
      now: () => NOW_MS,
    });

    await expect(
      engine.collectPacket({
        authority: makeAuthority(),
        reason: 'tick',
        requestedAt: NOW,
      }),
    ).rejects.toThrow(/unavailable/i);
    expect(collectSpy).not.toHaveBeenCalled();
  });

  it('rejects spoofed request authority that disagrees with live host authority', async () => {
    const live = makeAuthority({});
    const spoofed = makeAuthority({ permittedDestinations: ['session:sess-1', 'org:all'] });
    const registry = createContributorRegistry({ generation: 'reg-gen-1' });
    const collectSpy = vi.fn(() => ({ items: [] as IntelligenceContribution[] }));
    registry.register({
      id: 'tasks',
      label: 'Tasks',
      version: '1.0.0',
      description: 'Task signals.',
      families: ['signal'],
      collect: collectSpy,
    });

    const engine = createIntelligenceEngine({
      registry,
      resolveAuthority: () => live,
      now: () => NOW_MS,
    });

    await expect(
      engine.collectPacket({
        authority: spoofed,
        reason: 'tick',
        requestedAt: NOW,
      }),
    ).rejects.toThrow(/does not match live host authority/i);
    expect(collectSpy).not.toHaveBeenCalled();
  });

  it('preserves deny-by-default semantics when host supplies zero permittedDestinations', async () => {
    const live = makeAuthority({ permittedDestinations: [] });
    const registry = createContributorRegistry({ generation: 'reg-gen-1' });
    registry.register({
      id: 'tasks',
      label: 'Tasks',
      version: '1.0.0',
      description: 'Task signals.',
      families: ['signal', 'opportunity'],
      collect: () => ({
        items: [
          makeSignal({ id: 'sig-1', audience: { scope: 'personal', partitionKey: live.partitionKey } }),
          makeOpportunity({
            id: 'opp-1',
            audience: { scope: 'personal', partitionKey: live.partitionKey },
            evidenceRefs: ['sig-1'],
          }),
        ],
      }),
    });

    const engine = createIntelligenceEngine({
      registry,
      resolveAuthority: () => live,
      now: () => NOW_MS,
    });

    const packet = await engine.collectPacket({
      authority: live,
      reason: 'tick',
      requestedAt: NOW,
    });

    expect(packet.signals).toHaveLength(0);
    expect(packet.opportunities).toHaveLength(0);
    expect(packet.directions).toHaveLength(0);
    expect(packet.guidance).toHaveLength(0);
  });

  it('fails closed when live authority changes during async collection', async () => {
    let live = makeAuthority({ sessionGeneration: 'host-gen-1' });
    const registry = createContributorRegistry({ generation: 'reg-gen-1' });
    registry.register({
      id: 'tasks',
      label: 'Tasks',
      version: '1.0.0',
      description: 'Task signals.',
      families: ['signal'],
      collect: async () => {
        live = makeAuthority({ sessionGeneration: 'host-gen-2' });
        return {
          items: [makeSignal({ id: 'sig-1', audience: { scope: 'personal', partitionKey: live.partitionKey } })],
        };
      },
    });

    const engine = createIntelligenceEngine({
      registry,
      resolveAuthority: () => live,
      now: () => NOW_MS,
    });

    const initial = live;
    await expect(
      engine.collectPacket({
        authority: initial,
        reason: 'tick',
        requestedAt: NOW,
      }),
    ).rejects.toThrow(/changed during/i);
  });

  it('runs suppression (verified namespace ownership), correlation, ranking, and packet assembly end-to-end', async () => {
    const live = makeAuthority({});
    const registry = createContributorRegistry({ generation: 'reg-gen-1' });

    registry.register({
      id: 'tasks',
      label: 'Tasks',
      version: '1.0.0',
      description: 'Tasks contributor.',
      families: ['direction', 'signal', 'opportunity', 'suppression'],
      collect: () => ({
        items: [
          {
            ...makeDirection('dir-1'),
            audience: { scope: 'personal', partitionKey: live.partitionKey },
          },
          {
            ...makeSignal({
              id: 'sig-suppressed',
              references: [{ namespace: 'tasks', resourceType: 'task', resourceId: 't-suppressed', revision: 'rev-1' }],
            }),
            audience: { scope: 'personal', partitionKey: live.partitionKey },
          },
          {
            ...makeSignal({
              id: 'sig-keep',
              references: [{ namespace: 'tasks', resourceType: 'task', resourceId: 't-keep', revision: 'rev-1' }],
              correlationKeys: [{ namespace: 'tasks', kind: 'issue', value: 'PR-42' }],
            }),
            audience: { scope: 'personal', partitionKey: live.partitionKey },
          },
          {
            ...makeOpportunity({
              id: 'opp-corroborated',
              evidenceRefs: ['sig-keep'],
              correlationKeys: [{ namespace: 'tasks', kind: 'issue', value: 'PR-42' }],
            }),
            audience: { scope: 'personal', partitionKey: live.partitionKey },
          },
          {
            ...makeSuppression('sup-own', 'tasks', 'task', 't-suppressed'),
            audience: { scope: 'personal', partitionKey: live.partitionKey },
          },
          // Unauthorized cross-namespace suppression targeting calendar must be ignored.
          {
            ...makeSuppression('sup-foreign', 'calendar', 'event', 'ev-1'),
            audience: { scope: 'personal', partitionKey: live.partitionKey },
          },
        ],
      }),
    });

    registry.register({
      id: 'calendar',
      label: 'Calendar',
      version: '1.0.0',
      description: 'Calendar contributor.',
      families: ['signal'],
      collect: () => ({
        items: [
          {
            ...makeSignal({
              id: 'sig-cal',
              references: [{ namespace: 'calendar', resourceType: 'event', resourceId: 'ev-1', revision: 'rev-1' }],
              correlationKeys: [{ namespace: 'tasks', kind: 'issue', value: 'PR-42' }],
            }),
            audience: { scope: 'personal', partitionKey: live.partitionKey },
          },
        ],
      }),
    });

    const engine = createIntelligenceEngine({
      registry,
      resolveAuthority: () => live,
      now: () => NOW_MS,
    });

    const packet = await engine.collectPacket({
      authority: live,
      reason: 'manual',
      requestedAt: NOW,
    });

    expect(Object.isFrozen(packet)).toBe(true);
    expect(packet.state).toBe('actionable');
    expect(packet.sessionGeneration).toBe(live.sessionGeneration);
    expect(packet.directions.map((d) => d.id)).toEqual(['dir-1']);
    expect(packet.signals.map((s) => s.id).sort()).toEqual(['sig-cal', 'sig-keep']);
    expect(packet.opportunities.map((o) => o.id)).toEqual(['opp-corroborated']);
    expect(packet.suppressions.map((s) => s.id)).toContain('sup-own');
  });

  it('defers opportunity and never reports healthy-silence when a required contributor degrades', async () => {
    const live = makeAuthority({});
    const registry = createContributorRegistry({ generation: 'reg-gen-1' });
    registry.register({
      id: 'calendar',
      label: 'Calendar',
      version: '1.0.0',
      description: 'Calendar contributor.',
      families: ['signal'],
      requiredFor: ['scheduling'],
      collect: () => {
        throw new Error('calendar unavailable');
      },
    });

    const engine = createIntelligenceEngine({
      registry,
      resolveAuthority: () => live,
      now: () => NOW_MS,
    });

    const packet = await engine.collectPacket({
      authority: live,
      reason: 'tick',
      requestedAt: NOW,
      requiredContributors: ['calendar'],
    });

    expect(packet.state).toBe('deferred-required-degraded');
    expect(packet.degradedContributors.some((entry) => entry.source === 'calendar')).toBe(true);
  });

  it('enforces bounded reads and packet size across 128 registered contributors', async () => {
    const live = makeAuthority({});
    const registry = createContributorRegistry({ generation: 'reg-gen-1' });
    let activeCalls = 0;
    let peakCalls = 0;
    let totalCalls = 0;

    for (let i = 0; i < 128; i += 1) {
      const id = `contrib-${String(i).padStart(3, '0')}`;
      registry.register({
        id,
        label: id,
        version: '1.0.0',
        description: 'Scale fixture contributor.',
        families: ['signal'],
        collect: async () => {
          totalCalls += 1;
          activeCalls += 1;
          peakCalls = Math.max(peakCalls, activeCalls);
          await new Promise((resolve) => setTimeout(resolve, 2));
          activeCalls -= 1;
          return {
            items: [
              {
                ...makeSignal({ id: `sig-${id}` }),
                audience: { scope: 'personal', partitionKey: live.partitionKey },
              },
            ],
          };
        },
      });
    }

    const hostLimiter = createConcurrencyLimiter(DEFAULT_COLLECTION_BUDGETS.maxConcurrentPerHost);
    const engine = createIntelligenceEngine({
      registry,
      resolveAuthority: () => live,
      hostConcurrencyLimiter: hostLimiter,
      now: () => NOW_MS,
    });

    const packet = await engine.collectPacket({
      authority: live,
      reason: 'scale-check',
      requestedAt: NOW,
    });

    expect(totalCalls).toBeLessThanOrEqual(DEFAULT_COLLECTION_BUDGETS.maxContributorsPerEvaluation);
    expect(peakCalls).toBeLessThanOrEqual(DEFAULT_COLLECTION_BUDGETS.maxConcurrentPerSession);
    expect(JSON.stringify(packet).length).toBeLessThanOrEqual(10_000);
    expect(packet.signals.length).toBeLessThanOrEqual(24);
    expect(packet.opportunities.length).toBeLessThanOrEqual(5);
  });

  it('integrates #76 live revalidation with matching host generation vs registry generation and rejects stale/missing/ambiguous', async () => {
    let live = makeAuthority({ sessionGeneration: 'host-gen-abc' });
    const registry = createContributorRegistry({ generation: 'reg-gen-xyz' });
    registry.register({
      id: 'tasks',
      label: 'Tasks',
      version: '1.0.0',
      description: 'Tasks contributor.',
      families: ['signal'],
      collect: () => ({
        items: [
          {
            ...makeSignal({
              id: 'sig-live',
              revision: 'rev-1',
              references: [{ namespace: 'tasks', resourceType: 'task', resourceId: 't-1', revision: 'rev-1' }],
            }),
            audience: { scope: 'personal', partitionKey: live.partitionKey },
          },
        ],
      }),
    });

    let liveRevision = 'rev-1';
    const engine = createIntelligenceEngine({
      registry,
      resolveAuthority: () => live,
      checkLiveRevision: ({ ref }) => {
        if (ref === 'sig-live') {
          return {
            status: 'current',
            revision: liveRevision,
            referenceRevisions: [
              { namespace: 'tasks', resourceType: 'task', resourceId: 't-1', revision: liveRevision },
            ],
          };
        }
        return { status: 'missing' };
      },
      now: () => NOW_MS,
    });

    await engine.collectPacket({ authority: live, reason: 'tick', requestedAt: NOW });

    // Valid even though host sessionGeneration !== registry generation.
    const ok = await engine.revalidate(['sig-live'], live);
    expect(ok.valid).toBe(true);
    expect(ok.validRefs).toEqual(['sig-live']);

    // Stale revision rejected.
    liveRevision = 'rev-2';
    const stale = await engine.revalidate(['sig-live'], live);
    expect(stale.valid).toBe(false);
    expect(stale.invalidRefs[0]?.reason).toBe('stale');

    // Missing ref rejected.
    liveRevision = 'rev-1';
    const missing = await engine.revalidate(['sig-unknown'], live);
    expect(missing.valid).toBe(false);
    expect(missing.invalidRefs[0]?.reason).toBe('missing');

    // Host generation change rejected.
    const oldLive = live;
    live = makeAuthority({ sessionGeneration: 'host-gen-new' });
    const changed = await engine.revalidate(['sig-live'], oldLive);
    expect(changed.valid).toBe(false);
    expect(changed.invalidRefs[0]?.reason).toBe('authority-changed');

    // Registry reload invalidates bound revalidator even with matching host authority.
    live = oldLive;
    registry.reload('reg-gen-2');
    const reloaded = await engine.revalidate(['sig-live'], live);
    expect(reloaded.valid).toBe(false);
  });

  it('defaults revalidation to fail-closed when no live revision checker is configured', async () => {
    const live = makeAuthority({});
    const registry = createContributorRegistry({ generation: 'reg-gen-1' });
    registry.register({
      id: 'tasks',
      label: 'Tasks',
      version: '1.0.0',
      description: 'Tasks contributor.',
      families: ['signal'],
      collect: () => ({
        items: [
          {
            ...makeSignal({ id: 'sig-1' }),
            audience: { scope: 'personal', partitionKey: live.partitionKey },
          },
        ],
      }),
    });

    const engine = createIntelligenceEngine({
      registry,
      resolveAuthority: () => live,
      now: () => NOW_MS,
    });

    await engine.collectPacket({ authority: live, reason: 'tick', requestedAt: NOW });
    const result = await engine.revalidate(['sig-1'], live);
    expect(result.valid).toBe(false);
    expect(result.invalidRefs[0]).toMatchObject({ ref: 'sig-1', reason: 'missing' });
  });

  it('resolves and inspects live opaque handles under matching authority and rejects cross-partition or missing executor', async () => {
    const live = makeAuthority({});
    const other = makeAuthority({ sessionId: 'sess-2' });
    const registry = createContributorRegistry({ generation: 'reg-gen-1' });
    registry.register({
      id: 'tasks',
      label: 'Tasks',
      version: '1.0.0',
      description: 'Tasks contributor.',
      families: ['signal'],
      collect: () => ({
        items: [
          {
            ...makeSignal({ id: 'sig-1' }),
            audience: { scope: 'personal', partitionKey: live.partitionKey },
          },
        ],
      }),
    });

    const handle: IntelligenceInspectionHandle = {
      handleId: 'hdl-1',
      contributorId: 'tasks',
      namespace: 'tasks',
      operation: 'listOpen',
      authorityFingerprint: live.authorityFingerprint,
      partitionKey: live.partitionKey,
      expiresAt: FUTURE,
      limits: { maxCalls: 2 },
    };

    const executeInspection = vi.fn(async () => ({
      ok: true,
      handleId: 'hdl-1',
      data: { open: 3 },
      checkedAt: NOW,
    }));

    const engine = createIntelligenceEngine({
      registry,
      resolveAuthority: () => live,
      deriveInspectionHandles: () => [handle],
      executeInspection,
      now: () => NOW_MS,
    });

    await engine.collectPacket({ authority: live, reason: 'tick', requestedAt: NOW });

    expect(engine.resolveHandle('hdl-1', live)).toEqual(handle);
    expect(engine.resolveHandle('hdl-1', other)).toBeUndefined();

    const ok = await engine.inspectEvidence(handle, live);
    expect(ok.ok).toBe(true);
    expect(ok.data).toEqual({ open: 3 });

    const denied = await engine.inspectEvidence(handle, other);
    expect(denied.ok).toBe(false);
    expect(denied.error).toBe('authority-changed');
    expect(executeInspection).toHaveBeenCalledTimes(1);
  });

  it('wires runtime invalidation across registry, cursors, packetCache, and engine', async () => {
    const live = makeAuthority({});
    const runtime = createIntelligenceRuntime({
      generation: 'reg-gen-1',
      resolveAuthority: () => live,
      now: () => NOW_MS,
    });

    const reg = runtime.registry.register({
      id: 'tasks',
      label: 'Tasks',
      version: '1.0.0',
      description: 'Tasks contributor.',
      families: ['signal'],
      collect: () => ({
        items: [
          {
            ...makeSignal({ id: 'sig-1' }),
            audience: { scope: 'personal', partitionKey: live.partitionKey },
          },
        ],
      }),
    });

    const packet = await runtime.engine.collectPacket({ authority: live, reason: 'tick', requestedAt: NOW });
    expect(packet.signals).toHaveLength(1);
    expect(runtime.packetCache.size).toBe(1);

    reg.dispose();
    expect(runtime.packetCache.size).toBe(0);
    const afterDispose = await runtime.engine.revalidate(['sig-1'], live);
    expect(afterDispose.valid).toBe(false);

    runtime.dispose();
    expect(runtime.engine.disposed).toBe(true);
  });

  it('excludes disabled contributors before collection with zero invocations even when required', async () => {
    const live = makeAuthority({});
    const registry = createContributorRegistry({ generation: 'reg-gen-1' });
    const disabledCollect = vi.fn(async () => ({
      items: [makeSignal({ id: 'sig-disabled', audience: { scope: 'personal', partitionKey: live.partitionKey } })],
    }));
    const enabledCollect = vi.fn(async () => ({
      items: [makeSignal({ id: 'sig-enabled', audience: { scope: 'personal', partitionKey: live.partitionKey } })],
    }));

    registry.register({
      id: 'disabled',
      label: 'Disabled',
      version: '1.0.0',
      description: 'Should never be invoked when excluded.',
      families: ['signal'],
      requiredFor: ['wake'],
      collect: disabledCollect,
    });
    registry.register({
      id: 'enabled',
      label: 'Enabled',
      version: '1.0.0',
      description: 'Enabled contributor.',
      families: ['signal'],
      collect: enabledCollect,
    });

    const engine = createIntelligenceEngine({
      registry,
      resolveAuthority: () => live,
      deriveInspectionHandles: () => [
        {
          handleId: 'hdl-disabled',
          contributorId: 'disabled',
          namespace: 'disabled',
          operation: 'read',
          authorityFingerprint: live.authorityFingerprint,
          partitionKey: live.partitionKey,
          expiresAt: FUTURE,
          limits: { maxCalls: 1 },
        },
        {
          handleId: 'hdl-enabled',
          contributorId: 'enabled',
          namespace: 'enabled',
          operation: 'read',
          authorityFingerprint: live.authorityFingerprint,
          partitionKey: live.partitionKey,
          expiresAt: FUTURE,
          limits: { maxCalls: 1 },
        },
      ],
      now: () => NOW_MS,
    });

    const packet = await engine.collectPacket({
      authority: live,
      reason: 'wake:self',
      requestedAt: NOW,
      requiredContributors: ['disabled'],
      excludedContributors: [' disabled ', 'disabled'],
    });

    expect(disabledCollect).not.toHaveBeenCalled();
    expect(enabledCollect).toHaveBeenCalledTimes(1);
    expect(packet.signals.map((entry) => entry.provenance.contributorId)).toEqual(['enabled']);
    expect(packet.inspections.map((entry) => entry.contributorId)).toEqual(['enabled']);
    expect(engine.resolveHandle('hdl-disabled', live)).toBeUndefined();
    expect(engine.resolveHandle('hdl-enabled', live)).toBeDefined();
  });

  it('prevents disabled inspection and clears stale packets, cursors, and revalidators on invalidateCaches', async () => {
    const live = makeAuthority({});
    const registry = createContributorRegistry({ generation: 'reg-gen-1' });
    const cursorStore = createCursorStore();
    const packetCache = createSteeringPacketCache();
    const checkLiveRevision = vi.fn(() => ({ status: 'current' as const }));
    const executeInspection = vi.fn(async (input: { handle: IntelligenceInspectionHandle }) => ({
      ok: true,
      handleId: input.handle.handleId,
      data: { ok: true },
      checkedAt: NOW,
    }));

    registry.register({
      id: 'tasks',
      label: 'Tasks',
      version: '1.0.0',
      description: 'Tasks contributor.',
      families: ['signal'],
      supportsDelta: true,
      collect: vi.fn(async () => ({
        nextCursor: 'cursor-1',
        items: [makeSignal({ id: 'sig-tasks', audience: { scope: 'personal', partitionKey: live.partitionKey } })],
      })),
    });

    const handle: IntelligenceInspectionHandle = {
      handleId: 'hdl-tasks',
      contributorId: 'tasks',
      namespace: 'tasks',
      operation: 'listOpen',
      authorityFingerprint: live.authorityFingerprint,
      partitionKey: live.partitionKey,
      expiresAt: FUTURE,
      limits: { maxCalls: 2 },
    };

    const engine = createIntelligenceEngine({
      registry,
      resolveAuthority: () => live,
      cursorStore,
      packetCache,
      checkLiveRevision,
      executeInspection,
      deriveInspectionHandles: () => [handle],
      now: () => NOW_MS,
    });

    const packet = await engine.collectPacket({ authority: live, reason: 'wake', requestedAt: NOW });
    expect(packet.signals).toHaveLength(1);
    expect(cursorStore.size).toBe(1);
    expect(packetCache.size).toBe(1);
    expect(engine.resolveHandle('hdl-tasks', live)).toBeDefined();

    engine.invalidateCaches?.(['tasks']);

    expect(cursorStore.size).toBe(0);
    expect(packetCache.size).toBe(0);
    expect(engine.resolveHandle('hdl-tasks', live)).toBeUndefined();

    const inspectAfter = await engine.inspectEvidence(handle, live);
    expect(inspectAfter.ok).toBe(false);
    expect(inspectAfter.error).toBe('handle-not-found');
    expect(executeInspection).not.toHaveBeenCalled();

    const revalidateAfter = await engine.revalidate(['sig-tasks'], live);
    expect(revalidateAfter.valid).toBe(false);
    expect(revalidateAfter.invalidRefs).toEqual([{ ref: 'sig-tasks', reason: 'missing' }]);
    expect(checkLiveRevision).not.toHaveBeenCalled();

    // Full rollback clear with no contributorIds argument wipes all remaining caches.
    await engine.collectPacket({ authority: live, reason: 'wake', requestedAt: NOW });
    expect(cursorStore.size).toBe(1);
    expect(packetCache.size).toBe(1);
    expect(engine.resolveHandle('hdl-tasks', live)).toBeDefined();

    engine.invalidateCaches?.();
    expect(cursorStore.size).toBe(0);
    expect(packetCache.size).toBe(0);
    expect(engine.resolveHandle('hdl-tasks', live)).toBeUndefined();
  });

  it('rejects late in-flight results when invalidateCaches runs during collection', async () => {
    const live = makeAuthority({});
    const registry = createContributorRegistry({ generation: 'reg-gen-1' });
    const cursorStore = createCursorStore();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let releaseCollect!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCollect = resolve;
    });

    registry.register({
      id: 'slow',
      label: 'Slow',
      version: '1.0.0',
      description: 'Slow contributor.',
      families: ['signal'],
      supportsDelta: true,
      collect: vi.fn(async () => {
        markStarted();
        await gate;
        return {
          nextCursor: 'stale-cursor',
          items: [makeSignal({ id: 'sig-stale', audience: { scope: 'personal', partitionKey: live.partitionKey } })],
        };
      }),
    });

    const engine = createIntelligenceEngine({
      registry,
      resolveAuthority: () => live,
      cursorStore,
      now: () => NOW_MS,
    });

    const pending = engine.collectPacket({ authority: live, reason: 'wake', requestedAt: NOW });
    await started;
    engine.invalidateCaches?.(['slow']);
    releaseCollect();

    const packet = await pending;
    expect(packet.signals).toHaveLength(0);
    expect(cursorStore.size).toBe(0);
    expect(packet.degradedContributors).toEqual(
      expect.arrayContaining([expect.objectContaining({ source: 'slow', reason: 'revoked' })]),
    );
  });
});
