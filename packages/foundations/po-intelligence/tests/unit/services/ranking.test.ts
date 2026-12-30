import {
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceOpportunity,
  type IntelligenceSignal,
  type IntelligenceSuppression,
  type ProvenancedIntelligenceItem,
} from '@agimon-ai/po-core/intelligence';
import { describe, expect, it } from 'vitest';

import { correlateIntelligenceItems } from '../../../src/services/correlation';
import {
  createIntelligenceRanker,
  DEFAULT_RANKING_WEIGHTS,
  rankOpportunities,
  resolveOpportunityCanonicalKey,
  scoreOpportunity,
} from '../../../src/services/ranking';
import { evaluateSuppressions, filterSuppressedItems } from '../../../src/services/suppression';

const NOW = '2026-12-21T01:00:00.000Z';
const OBSERVED = '2026-12-21T00:00:00.000Z';
const EXPIRES = '2026-12-21T02:00:00.000Z';

function makeOpportunity(
  id: string,
  contributorId: string,
  overrides: Partial<IntelligenceOpportunity> = {},
): ProvenancedIntelligenceItem<IntelligenceOpportunity> {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'opportunity',
    id,
    revision: overrides.revision ?? 'r1',
    observedAt: overrides.observedAt ?? OBSERVED,
    expiresAt: overrides.expiresAt ?? EXPIRES,
    audience: overrides.audience ?? { scope: 'personal', partitionKey: 'part-1' },
    references: overrides.references ?? [
      { namespace: contributorId, resourceType: 'task', resourceId: id, revision: overrides.revision ?? 'r1' },
    ],
    ...(overrides.correlationKeys ? { correlationKeys: overrides.correlationKeys } : {}),
    intent: overrides.intent ?? 'act',
    summary: overrides.summary ?? `summary-${id}`,
    evidenceRefs: overrides.evidenceRefs ?? ['ev-1'],
    expectedBenefit: overrides.expectedBenefit ?? 'save time',
    ...(overrides.deadline !== undefined ? { deadline: overrides.deadline } : {}),
    ...(overrides.costHint !== undefined ? { costHint: overrides.costHint } : {}),
    provenance: {
      contributorId,
      registrationGeneration: 'reg-1',
      sessionGeneration: 'sess-gen-1',
      authorityFingerprint: 'fp-1',
      partitionKey: 'part-1',
      permittedDestinations: ['private:part-1'],
      collectedAt: NOW,
      validUntil: EXPIRES,
    },
  };
}

describe('ranking service (pure)', () => {
  it('uses the Phase 1C default weights summing to 100', () => {
    expect(DEFAULT_RANKING_WEIGHTS).toEqual({
      directionAlignment: 30,
      timeSensitivity: 20,
      consequenceOfInaction: 15,
      independentCorroboration: 15,
      feasibleNextStep: 10,
      freshness: 10,
    });
    const sum = Object.values(DEFAULT_RANKING_WEIGHTS).reduce((acc, value) => acc + value, 0);
    expect(sum).toBe(100);
  });

  it('scores full factor overrides and subtracts repeat and interruption penalties', () => {
    const opp = makeOpportunity('opp-1', 'po-task');
    const key = resolveOpportunityCanonicalKey(opp);
    const breakdown = scoreOpportunity(opp, key, NOW, {
      factorsByKey: {
        [key]: {
          directionAlignment: 1,
          timeSensitivity: 1,
          consequenceOfInaction: 1,
          independentCorroboration: 1,
          feasibleNextStep: 1,
          freshness: 1,
          repeatPenalty: 12.5,
          interruptionPenalty: 7.5,
        },
      },
    });

    expect(breakdown).toEqual({
      directionAlignment: 30,
      timeSensitivity: 20,
      consequenceOfInaction: 15,
      independentCorroboration: 15,
      feasibleNextStep: 10,
      freshness: 10,
      grossScore: 100,
      repeatPenalty: 12.5,
      interruptionPenalty: 7.5,
      netScore: 80,
    });
  });

  it('excludes authoritatively suppressed opportunities before ranking', () => {
    const suppressed = makeOpportunity('opp-suppressed', 'po-task', {
      correlationKeys: [{ namespace: 'po-work', kind: 'task', value: 't-1' }],
      deadline: '2026-12-21T01:15:00.000Z',
    });
    const kept = makeOpportunity('opp-kept', 'po-calendar', {
      deadline: '2026-12-28T01:00:00.000Z',
    });

    const ranked = rankOpportunities([suppressed, kept], NOW, {
      suppressedKeys: new Set(['key:po-work:task:t-1']),
    });
    expect(ranked.map((entry) => entry.item.id)).toEqual(['opp-kept']);

    const byRef = rankOpportunities([suppressed, kept], NOW, {
      suppressedKeys: new Set(['ref:po-task:task:opp-suppressed']),
    });
    expect(byRef.map((entry) => entry.item.id)).toEqual(['opp-kept']);
  });

  it('derives deterministic factors without hallucinating direction alignment', () => {
    const urgentLowCost = makeOpportunity('urgent', 'po-task', {
      intent: 'act',
      costHint: 'low',
      deadline: '2026-12-21T01:30:00.000Z',
    });
    const soonMediumCost = makeOpportunity('soon', 'po-task', {
      intent: 'coordinate',
      costHint: 'medium',
      deadline: '2026-12-21T12:00:00.000Z',
    });
    const threeDayHighCost = makeOpportunity('3d', 'po-task', {
      intent: 'prepare',
      costHint: 'high',
      deadline: '2026-12-23T12:00:00.000Z',
      evidenceRefs: [],
    });
    const farNoDeadline = makeOpportunity('far', 'po-task', {
      observedAt: EXPIRES,
      expiresAt: OBSERVED,
    });

    const ranked = rankOpportunities([farNoDeadline, threeDayHighCost, soonMediumCost, urgentLowCost], NOW);
    expect(ranked.map((entry) => entry.item.id)).toEqual(['urgent', 'soon', '3d', 'far']);
    expect(ranked[0]?.breakdown?.directionAlignment).toBe(0);
    expect(ranked[0]?.breakdown?.freshness).toBe(5);
    expect(ranked[3]?.breakdown?.freshness).toBe(0);
  });

  it('breaks ties deterministically by canonicalKey, contributorId, id, and revision', () => {
    const tieA = makeOpportunity('b', 'plugin-b', {
      correlationKeys: [{ namespace: 'ns', kind: 'k', value: 'alpha' }],
    });
    const tieB = makeOpportunity('a', 'plugin-a', {
      correlationKeys: [{ namespace: 'ns', kind: 'k', value: 'alpha' }],
    });
    const tieC = makeOpportunity('a', 'plugin-a', {
      revision: 'r2',
      correlationKeys: [{ namespace: 'ns', kind: 'k', value: 'alpha' }],
    });
    const tieD = makeOpportunity('z', 'plugin-a', {
      correlationKeys: [{ namespace: 'ns', kind: 'k', value: 'beta' }],
    });

    const input = [tieD, tieC, tieA, tieB];
    const ranker = createIntelligenceRanker();
    const first = ranker.rank(input, NOW);
    const second = ranker.rank([...input].reverse(), NOW);

    expect(
      first.map((e) => `${e.canonicalKey}|${e.item.provenance.contributorId}|${e.item.id}|${e.item.revision}`),
    ).toEqual([
      'key:ns:k:alpha|plugin-a|a|r1',
      'key:ns:k:alpha|plugin-a|a|r2',
      'key:ns:k:alpha|plugin-b|b|r1',
      'key:ns:k:beta|plugin-a|z|r1',
    ]);
    expect(second).toEqual(first);
    expect(input[0]?.id).toBe('z');
  });

  it('resolves contributor-scoped fallback key when no correlationKeys or references exist', () => {
    const bare = makeOpportunity('bare-1', 'po-task', { references: [] });
    expect(resolveOpportunityCanonicalKey(bare)).toBe('item:po-task:bare-1');
  });

  it('integrates end-to-end with suppression and correlation on pre-authorized inputs', () => {
    const sharedKey = { namespace: 'po-work', kind: 'milestone', value: 'm-1' };
    const suppressedRef = { namespace: 'po-task', resourceType: 'task', resourceId: 't-old', revision: 'r1' };

    const signalA: ProvenancedIntelligenceItem<IntelligenceSignal> = {
      version: PO_INTELLIGENCE_SCHEMA_VERSION,
      kind: 'signal',
      id: 'sig-a',
      revision: 'r1',
      observedAt: OBSERVED,
      expiresAt: EXPIRES,
      audience: { scope: 'personal', partitionKey: 'part-1' },
      references: [],
      correlationKeys: [sharedKey],
      signalType: 'deadline',
      state: 'approaching',
      summary: 'milestone approaching',
      provenance: {
        contributorId: 'po-calendar',
        registrationGeneration: 'reg-1',
        sessionGeneration: 'sess-gen-1',
        authorityFingerprint: 'fp-1',
        partitionKey: 'part-1',
        permittedDestinations: ['private:part-1'],
        collectedAt: NOW,
        validUntil: EXPIRES,
      },
    };
    const corroboratedOpp = makeOpportunity('opp-corroborated', 'po-task', {
      correlationKeys: [sharedKey],
    });
    const suppressedOpp = makeOpportunity('opp-old', 'po-task', {
      references: [suppressedRef],
    });
    const suppression: ProvenancedIntelligenceItem<IntelligenceSuppression> = {
      version: PO_INTELLIGENCE_SCHEMA_VERSION,
      kind: 'suppression',
      id: 'sup-old',
      revision: 'r1',
      observedAt: OBSERVED,
      expiresAt: EXPIRES,
      audience: { scope: 'personal', partitionKey: 'part-1' },
      references: [suppressedRef],
      targetRefs: [suppressedRef],
      reason: 'already-completed',
      until: EXPIRES,
      provenance: {
        contributorId: 'po-task',
        registrationGeneration: 'reg-1',
        sessionGeneration: 'sess-gen-1',
        authorityFingerprint: 'fp-1',
        partitionKey: 'part-1',
        permittedDestinations: ['private:part-1'],
        collectedAt: NOW,
        validUntil: EXPIRES,
      },
    };

    const suppressionResult = evaluateSuppressions([signalA, corroboratedOpp, suppressedOpp, suppression], NOW);
    const activeItems = filterSuppressedItems([signalA, corroboratedOpp, suppressedOpp], suppressionResult);
    const groups = correlateIntelligenceItems(activeItems);

    const candidates: ProvenancedIntelligenceItem<IntelligenceOpportunity>[] = [];
    const corroborationByKey: Record<string, number> = {};
    for (const group of groups) {
      if (group.candidate) {
        candidates.push(group.candidate);
        corroborationByKey[group.canonicalKey] = group.contributorIds?.length ?? 1;
      }
    }

    const ranked = rankOpportunities(candidates, NOW, {
      suppressedKeys: suppressionResult.suppressedKeys,
      corroborationByKey,
    });

    expect(ranked).toHaveLength(1);
    expect(ranked[0]?.item.id).toBe('opp-corroborated');
    expect(ranked[0]?.breakdown?.independentCorroboration).toBe(7.5);
  });
});
