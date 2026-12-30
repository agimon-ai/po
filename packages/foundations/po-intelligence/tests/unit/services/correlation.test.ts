import {
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAudience,
  type IntelligenceOpportunity,
  type IntelligenceSignal,
  type ProvenancedIntelligenceItem,
} from '@agimon-ai/po-core/intelligence';
import { describe, expect, it } from 'vitest';

import {
  canonicalContributorItemKey,
  canonicalCorrelationKey,
  canonicalReferenceKey,
  correlateIntelligenceItems,
  correlateIntelligenceItemsWithDetails,
  createIntelligenceCorrelator,
  extractItemCorrelationKeys,
  intersectDestinations,
  mostRestrictiveAudience,
} from '../../../src/services/correlation';

const NOW = '2026-12-21T01:00:00.000Z';
const FUTURE = '2026-12-21T03:00:00.000Z';

function makeProvenance(
  contributorId: string,
  permittedDestinations: readonly string[],
  partitionKey = 'part-personal-1',
) {
  return {
    contributorId,
    registrationGeneration: 'reg-1',
    sessionGeneration: 'sess-gen-1',
    authorityFingerprint: 'fp-1',
    partitionKey,
    permittedDestinations: [...permittedDestinations],
    collectedAt: NOW,
    validUntil: FUTURE,
  };
}

function makeSignal(
  id: string,
  contributorId: string,
  options: {
    audience?: IntelligenceAudience;
    destinations?: readonly string[];
    references?: IntelligenceSignal['references'];
    correlationKeys?: IntelligenceSignal['correlationKeys'];
    revision?: string;
    partitionKey?: string;
  } = {},
): ProvenancedIntelligenceItem<IntelligenceSignal> {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'signal',
    id,
    revision: options.revision ?? 'r1',
    observedAt: NOW,
    expiresAt: FUTURE,
    audience: options.audience ?? { scope: 'personal', partitionKey: 'part-personal-1' },
    references: options.references ?? [],
    ...(options.correlationKeys ? { correlationKeys: options.correlationKeys } : {}),
    signalType: 'state-change',
    state: 'open',
    summary: `signal-${id}`,
    provenance: makeProvenance(
      contributorId,
      options.destinations ?? ['private:p1', 'workspace:ws1'],
      options.partitionKey,
    ),
  };
}

function makeOpportunity(
  id: string,
  contributorId: string,
  options: {
    audience?: IntelligenceAudience;
    destinations?: readonly string[];
    references?: IntelligenceOpportunity['references'];
    correlationKeys?: IntelligenceOpportunity['correlationKeys'];
    revision?: string;
  } = {},
): ProvenancedIntelligenceItem<IntelligenceOpportunity> {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'opportunity',
    id,
    revision: options.revision ?? 'r1',
    observedAt: NOW,
    expiresAt: FUTURE,
    audience: options.audience ?? { scope: 'workspace', workspaceId: 'ws1' },
    references: options.references ?? [],
    ...(options.correlationKeys ? { correlationKeys: options.correlationKeys } : {}),
    intent: 'prepare',
    summary: `opp-${id}`,
    evidenceRefs: ['ev-1'],
    expectedBenefit: 'reduced delay',
    provenance: makeProvenance(contributorId, options.destinations ?? ['private:p1', 'workspace:ws1']),
  };
}

describe('correlation service (pure)', () => {
  it('returns empty results for empty input', () => {
    expect(correlateIntelligenceItems([])).toEqual([]);
    expect(correlateIntelligenceItemsWithDetails([])).toEqual({ groups: [], discardedGroups: [] });
  });

  it('produces collision-free canonical keys for embedded delimiters', () => {
    const k1 = canonicalCorrelationKey({ namespace: 'a:b', kind: 'c', value: 'x' });
    const k2 = canonicalCorrelationKey({ namespace: 'a', kind: 'b:c', value: 'x' });
    expect(k1).not.toBe(k2);

    const r1 = canonicalReferenceKey({
      namespace: 'po-calendar',
      resourceType: 'event',
      resourceId: 'ev-1',
      revision: 'r1',
      windowId: 'w-morning',
    });
    const r2 = canonicalReferenceKey({
      namespace: 'po-calendar',
      resourceType: 'event',
      resourceId: 'ev-1',
      revision: 'r1',
      windowId: 'w-evening',
    });
    expect(r1).not.toBe(r2);
    expect(canonicalContributorItemKey('po-a', '1')).not.toBe(canonicalContributorItemKey('po-b', '1'));
  });

  it('correlates cross-plugin items sharing typed correlation keys and selects candidate opportunity', () => {
    const taskSignal = makeSignal('sig-task', 'po-task', {
      correlationKeys: [{ namespace: 'po-work', kind: 'deliverable', value: 'launch-q1' }],
      destinations: ['private:p1', 'workspace:ws1', 'seat:s1'],
      audience: { scope: 'org-seat', workspaceId: 'ws1', seatId: 's1' },
    });
    const calendarSignal = makeSignal('sig-cal', 'po-calendar', {
      correlationKeys: [{ namespace: 'po-work', kind: 'deliverable', value: 'launch-q1' }],
      destinations: ['private:p1', 'workspace:ws1'],
      audience: { scope: 'workspace', workspaceId: 'ws1' },
    });
    const opp = makeOpportunity('opp-1', 'po-routine', {
      correlationKeys: [{ namespace: 'po-work', kind: 'deliverable', value: 'launch-q1' }],
      destinations: ['private:p1', 'workspace:ws1', 'extra:1'],
      audience: { scope: 'personal', partitionKey: 'part-personal-1' },
    });

    const groups = correlateIntelligenceItems([taskSignal, opp, calendarSignal]);
    expect(groups).toHaveLength(1);
    const group = groups[0]!;
    expect(group.contributorIds).toEqual(['po-calendar', 'po-routine', 'po-task']);
    expect(group.candidate?.id).toBe('opp-1');
    expect(group.permittedDestinations).toEqual(['private:p1', 'workspace:ws1']);
    expect(group.audience).toEqual({ scope: 'personal', partitionKey: 'part-personal-1' });
    expect(group.items.map((item) => item.provenance.contributorId)).toEqual(['po-calendar', 'po-routine', 'po-task']);
  });

  it('correlates across plugin revisions using canonical references and transitive bridging', () => {
    const a = makeSignal('a', 'plugin-a', {
      correlationKeys: [{ namespace: 'ns', kind: 'k', value: '1' }],
      references: [{ namespace: 'shared', resourceType: 'task', resourceId: 't-1', revision: 'r1' }],
    });
    const b = makeSignal('b', 'plugin-b', {
      references: [{ namespace: 'shared', resourceType: 'task', resourceId: 't-1', revision: 'r2' }],
      correlationKeys: [{ namespace: 'ns', kind: 'k', value: '2' }],
    });
    const c = makeSignal('c', 'plugin-c', {
      correlationKeys: [{ namespace: 'ns', kind: 'k', value: '2' }],
    });

    const groups = correlateIntelligenceItems([a, b, c]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.items.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(groups[0]?.contributorIds).toEqual(['plugin-a', 'plugin-b', 'plugin-c']);
  });

  it('prevents cross-plugin identity collisions across namespaces, kinds, delimiters, and bare IDs', () => {
    const items = [
      makeSignal('same-id', 'plugin-a', {
        correlationKeys: [{ namespace: 'ns-a', kind: 'task', value: '42' }],
      }),
      makeSignal('same-id', 'plugin-b', {
        correlationKeys: [{ namespace: 'ns-b', kind: 'task', value: '42' }],
      }),
      makeSignal('same-id', 'plugin-c', {
        correlationKeys: [{ namespace: 'ns-a', kind: 'event', value: '42' }],
      }),
      makeSignal('same-id', 'plugin-d', {
        correlationKeys: [{ namespace: 'a:b', kind: 'c', value: 'x' }],
      }),
      makeSignal('same-id', 'plugin-e', {
        correlationKeys: [{ namespace: 'a', kind: 'b:c', value: 'x' }],
      }),
      makeSignal('bare-id', 'plugin-f'),
      makeSignal('bare-id', 'plugin-g'),
    ];

    const groups = correlateIntelligenceItems(items);
    expect(groups).toHaveLength(items.length);
  });

  it('discards correlated groups with an empty destination intersection', () => {
    const privateItem = makeSignal('priv', 'plugin-a', {
      correlationKeys: [{ namespace: 'ns', kind: 'goal', value: 'g-1' }],
      destinations: ['private:alice'],
      audience: { scope: 'personal', partitionKey: 'part-alice' },
    });
    const orgItem = makeSignal('org', 'plugin-b', {
      correlationKeys: [{ namespace: 'ns', kind: 'goal', value: 'g-1' }],
      destinations: ['org:acme'],
      audience: { scope: 'org-seat', workspaceId: 'ws-acme', seatId: 'seat-1' },
    });
    const standalone = makeSignal('solo', 'plugin-c', {
      destinations: ['org:acme'],
      audience: { scope: 'org-seat', workspaceId: 'ws-acme', seatId: 'seat-1' },
    });

    const correlator = createIntelligenceCorrelator();
    const detailed = correlator.correlateWithDetails!([privateItem, orgItem, standalone]);
    expect(detailed.groups).toHaveLength(1);
    expect(detailed.groups[0]?.items.map((item) => item.id)).toEqual(['solo']);
    expect(detailed.discardedGroups).toHaveLength(1);
    expect(detailed.discardedGroups[0]).toMatchObject({
      contributorIds: ['plugin-a', 'plugin-b'],
      reason: 'empty-destination-intersection',
    });
    expect(correlator.correlate([privateItem, orgItem, standalone])).toEqual(detailed.groups);
  });

  it('handles intersectDestinations, extractItemCorrelationKeys, and mostRestrictiveAudience edge cases', () => {
    expect(intersectDestinations([])).toEqual([]);
    expect(intersectDestinations([[]])).toEqual([]);
    expect(
      intersectDestinations([
        ['b', 'a'],
        ['c', 'b'],
      ]),
    ).toEqual(['b']);
    expect(intersectDestinations([['a'], ['b']])).toEqual([]);

    const fallback = makeSignal('only-id', 'plugin-z');
    expect(extractItemCorrelationKeys(fallback)).toEqual(['item:plugin-z:only-id']);

    expect(() => mostRestrictiveAudience([])).toThrow(RangeError);
    expect(
      mostRestrictiveAudience([
        { scope: 'org-seat', workspaceId: 'ws-2', seatId: 's-2' },
        { scope: 'personal-in-space', partitionKey: 'p-b', workspaceId: 'ws-1' },
        { scope: 'personal-in-space', partitionKey: 'p-a', workspaceId: 'ws-1' },
      ]),
    ).toEqual({ scope: 'personal-in-space', partitionKey: 'p-a', workspaceId: 'ws-1' });
  });

  it('produces identical output regardless of input ordering', () => {
    const x = makeSignal('x', 'plugin-x', {
      references: [{ namespace: 'ns', resourceType: 'doc', resourceId: '1', revision: 'r2' }],
    });
    const y = makeSignal('x', 'plugin-x', {
      references: [{ namespace: 'ns', resourceType: 'doc', resourceId: '1', revision: 'r1' }],
    });
    const z = makeSignal('z', 'plugin-a', {
      references: [{ namespace: 'ns', resourceType: 'doc', resourceId: '1', revision: 'r1' }],
    });

    const first = correlateIntelligenceItems([x, y, z]);
    const second = correlateIntelligenceItems([z, x, y]);
    expect(second).toEqual(first);
  });
});
