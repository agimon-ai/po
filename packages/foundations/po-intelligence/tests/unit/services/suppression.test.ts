import {
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceReference,
  type IntelligenceSignal,
  type IntelligenceSuppression,
  type ProvenancedIntelligenceItem,
} from '@agimon-ai/po-core/intelligence';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import {
  canonicalSuppressionRefKey,
  createIntelligenceSuppressor,
  evaluateSuppressions,
  filterSuppressedItems,
  isItemSuppressed,
} from '../../../src/services/suppression';
import { makeWorkspaceEngine } from '../../../src/services/workspaceEngine';

const PAST = '2026-12-21T00:00:00.000Z';
const NOW = '2026-12-21T01:00:00.000Z';
const LATER = '2026-12-21T02:00:00.000Z';
const FUTURE = '2026-12-21T04:00:00.000Z';

function makeProvenance(contributorId: string, partitionKey = 'part-personal-1') {
  return {
    contributorId,
    registrationGeneration: 'reg-1',
    sessionGeneration: 'sess-gen-1',
    authorityFingerprint: 'fp-1',
    partitionKey,
    permittedDestinations: [`private:${partitionKey}`],
    collectedAt: NOW,
    validUntil: FUTURE,
  };
}

function makeSignal(
  id: string,
  contributorId: string,
  references: readonly IntelligenceReference[],
  options: { observedAt?: string; partitionKey?: string } = {},
): ProvenancedIntelligenceItem<IntelligenceSignal> {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'signal',
    id,
    revision: 'r1',
    observedAt: options.observedAt ?? NOW,
    expiresAt: FUTURE,
    audience: { scope: 'personal', partitionKey: options.partitionKey ?? 'part-personal-1' },
    references: [...references],
    signalType: 'reminder',
    state: 'open',
    summary: `signal-${id}`,
    provenance: makeProvenance(contributorId, options.partitionKey),
  };
}

function makeSuppression(
  id: string,
  contributorId: string,
  targetRefs: readonly IntelligenceReference[],
  options: {
    observedAt?: string;
    until?: string;
    expiresAt?: string;
    invalidatedBy?: readonly IntelligenceReference[];
    partitionKey?: string;
    revision?: string;
  } = {},
): ProvenancedIntelligenceItem<IntelligenceSuppression> {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'suppression',
    id,
    revision: options.revision ?? 'r1',
    observedAt: options.observedAt ?? PAST,
    expiresAt: options.expiresAt ?? FUTURE,
    audience: { scope: 'personal', partitionKey: options.partitionKey ?? 'part-personal-1' },
    references: [...targetRefs],
    targetRefs: [...targetRefs],
    reason: 'dismissed',
    until: options.until ?? LATER,
    ...(options.invalidatedBy ? { invalidatedBy: [...options.invalidatedBy] } : {}),
    provenance: makeProvenance(contributorId, options.partitionKey),
  };
}

describe('suppression service (pure)', () => {
  const taskRef: IntelligenceReference = {
    namespace: 'po-task',
    resourceType: 'task',
    resourceId: 'task-42',
    revision: 'r1',
  };

  it('isolates delegated suppression policy across calls to one engine', () => {
    const engine = Effect.runSync(makeWorkspaceEngine);
    const items = [makeSignal('sig', 'po-task', [taskRef]), makeSuppression('sup', 'po-notes', [taskRef])];
    const delegated = engine.prepare(items, NOW, { authoritativeNamespacesByContributor: { 'po-notes': ['po-task'] } });
    expect(delegated.signals).toHaveLength(0);
    expect(engine.prepare(items, NOW).signals).toHaveLength(1);
    expect(delegated.suppressionEval.appliedSuppressions).toHaveLength(1);
  });
  it('applies authoritative same-namespace suppressions and filters matching targets', () => {
    const signal = makeSignal('sig-1', 'po-task', [taskRef]);
    const other = makeSignal('sig-2', 'po-calendar', [
      { namespace: 'po-calendar', resourceType: 'event', resourceId: 'ev-1', revision: 'r1' },
    ]);
    const suppression = makeSuppression('sup-1', 'po-task', [taskRef]);

    const result = evaluateSuppressions([signal, other, suppression], NOW);
    const targetKey = canonicalSuppressionRefKey(taskRef);

    expect(result.suppressedKeys.has(targetKey)).toBe(true);
    expect(result.appliedSuppressions.map((item) => item.id)).toEqual(['sup-1']);
    expect(result.ignoredSuppressions).toEqual([]);
    expect(isItemSuppressed(signal, result)).toBe(true);
    expect(isItemSuppressed(other, result)).toBe(false);
    expect(isItemSuppressed(suppression, result)).toBe(false);
    expect(filterSuppressedItems([signal, other], result).map((item) => item.id)).toEqual(['sig-2']);
  });

  it('lets the objectives contributor suppress its own objectives and nothing else in po-network', () => {
    const objective = { namespace: 'po-network', resourceType: 'profile-objective', resourceId: 'o', revision: 'r1' };
    const chart = { ...objective, resourceType: 'org-chart' };
    const own = makeSuppression('own', 'po-intelligence-objectives', [objective]);
    expect(evaluateSuppressions([own], NOW).appliedSuppressions).toEqual([own]);
    for (const other of [
      makeSuppression('chart', 'po-intelligence-objectives', [chart]),
      makeSuppression('rogue', 'po-notes', [objective]),
    ])
      expect(evaluateSuppressions([other], NOW).ignoredSuppressions).toMatchObject([
        { reason: 'unauthorized-namespace' },
      ]);
  });

  it('rejects cross-plugin unauthorized suppression unless explicitly delegated', () => {
    const signal = makeSignal('sig-1', 'po-task', [taskRef]);
    const rogueSuppression = makeSuppression('sup-rogue', 'po-notes', [taskRef]);

    const blocked = evaluateSuppressions([signal, rogueSuppression], NOW);
    expect(blocked.suppressedKeys.size).toBe(0);
    expect(blocked.appliedSuppressions).toEqual([]);
    expect(blocked.ignoredSuppressions).toHaveLength(1);
    expect(blocked.ignoredSuppressions?.[0]?.reason).toBe('unauthorized-namespace');
    expect(isItemSuppressed(signal, blocked)).toBe(false);

    const delegated = createIntelligenceSuppressor({
      authoritativeNamespacesByContributor: { 'po-notes': ['po-task'] },
    }).evaluate([signal, rogueSuppression], NOW);
    expect(delegated.appliedSuppressions.map((item) => item.id)).toEqual(['sup-rogue']);
    expect(isItemSuppressed(signal, delegated)).toBe(true);
  });

  it('never suppresses protected targets or protected namespaces', () => {
    const key = canonicalSuppressionRefKey(taskRef);
    const suppression = makeSuppression('sup-1', 'po-task', [taskRef]);

    const byKey = evaluateSuppressions([suppression], NOW, { protectedKeys: new Set([key]) });
    expect(byKey.suppressedKeys.size).toBe(0);
    expect(byKey.ignoredSuppressions?.[0]?.reason).toBe('protected-target');

    const byNamespace = evaluateSuppressions([suppression], NOW, { protectedNamespaces: new Set(['po-task']) });
    expect(byNamespace.suppressedKeys.size).toBe(0);
    expect(byNamespace.ignoredSuppressions?.[0]?.reason).toBe('protected-target');
  });

  it('enforces active timestamp boundaries and fails safe on invalid timestamps', () => {
    const invalidTs = makeSuppression('sup-invalid', 'po-task', [taskRef], { until: 'not-a-date' });
    const notYetActive = makeSuppression('sup-future', 'po-task', [taskRef], { observedAt: LATER, until: FUTURE });
    const expiredUntil = makeSuppression('sup-expired-until', 'po-task', [taskRef], { observedAt: PAST, until: NOW });
    const expiredEnvelope = makeSuppression('sup-expired-env', 'po-task', [taskRef], {
      observedAt: PAST,
      until: FUTURE,
      expiresAt: NOW,
    });

    const result = evaluateSuppressions([invalidTs, notYetActive, expiredUntil, expiredEnvelope], NOW);
    expect(result.suppressedKeys.size).toBe(0);
    const reasonsById = Object.fromEntries(
      (result.ignoredSuppressions ?? []).map((entry) => [entry.item.id, entry.reason]),
    );
    expect(reasonsById).toEqual({
      'sup-invalid': 'invalid-timestamp',
      'sup-future': 'not-yet-active',
      'sup-expired-until': 'expired',
      'sup-expired-env': 'expired',
    });
  });

  it('invalidates suppressions when invalidatedBy references advance in revision or timestamp within same partition', () => {
    const baseTrigger: IntelligenceReference = {
      namespace: 'po-task',
      resourceType: 'task',
      resourceId: 'task-42',
      revision: 'r1',
    };
    const suppression = makeSuppression('sup-1', 'po-task', [taskRef], {
      observedAt: PAST,
      invalidatedBy: [baseTrigger],
    });

    const bumpedRevSignal = makeSignal('sig-rev', 'po-task', [{ ...baseTrigger, revision: 'r2' }], {
      observedAt: PAST,
    });
    const revResult = evaluateSuppressions([suppression, bumpedRevSignal], NOW);
    expect(revResult.suppressedKeys.size).toBe(0);
    expect(revResult.ignoredSuppressions?.[0]?.reason).toBe('invalidated-by-update');

    const newerSignal = makeSignal('sig-new', 'po-task', [baseTrigger], { observedAt: NOW });
    const timeResult = evaluateSuppressions([suppression, newerSignal], NOW);
    expect(timeResult.suppressedKeys.size).toBe(0);
    expect(timeResult.ignoredSuppressions?.[0]?.reason).toBe('invalidated-by-update');

    const otherPartitionSignal = makeSignal('sig-other', 'po-task', [{ ...baseTrigger, revision: 'r2' }], {
      observedAt: NOW,
      partitionKey: 'part-org-1',
    });
    const isolatedResult = evaluateSuppressions([suppression, otherPartitionSignal], NOW);
    expect(isolatedResult.appliedSuppressions.map((item) => item.id)).toEqual(['sup-1']);
  });

  it('isolates suppressions by partition and windowId', () => {
    const windowedRef: IntelligenceReference = { ...taskRef, windowId: '2026-12-21-am' };
    const otherWindowRef: IntelligenceReference = { ...taskRef, windowId: '2026-12-21-pm' };
    const suppression = makeSuppression('sup-win', 'po-task', [windowedRef], { partitionKey: 'part-personal-1' });

    const sameWindow = makeSignal('sig-am', 'po-task', [windowedRef], { partitionKey: 'part-personal-1' });
    const diffWindow = makeSignal('sig-pm', 'po-task', [otherWindowRef], { partitionKey: 'part-personal-1' });
    const diffPartition = makeSignal('sig-org', 'po-task', [windowedRef], { partitionKey: 'part-org-1' });

    const result = evaluateSuppressions([suppression, sameWindow, diffWindow, diffPartition], NOW);
    expect(isItemSuppressed(sameWindow, result)).toBe(true);
    expect(isItemSuppressed(diffWindow, result)).toBe(false);
    expect(isItemSuppressed(diffPartition, result)).toBe(false);
  });

  it('supports fallback check against suppressedKeys when suppressedKeysByPartition is omitted', () => {
    const signal = makeSignal('sig-1', 'po-task', [taskRef]);
    const manualResult = {
      suppressedKeys: new Set([canonicalSuppressionRefKey(taskRef)]),
      appliedSuppressions: [],
    };
    expect(isItemSuppressed(signal, manualResult)).toBe(true);
  });
});
