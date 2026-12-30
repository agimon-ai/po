import type {
  IntelligenceOpportunity,
  IntelligenceReference,
  ProvenancedIntelligenceItem,
  TypedCorrelationKey,
} from '@agimon-ai/po-core/intelligence';

import type {
  IntelligenceRanker,
  RankedOpportunity,
  RankingContext,
  RankingScoreBreakdown,
  RankingWeights,
} from './types';

export type {
  IntelligenceRanker,
  RankedOpportunity,
  RankingContext,
  RankingFactorOverrides,
  RankingScoreBreakdown,
  RankingWeights,
} from './types';

/**
 * Starting default host scoring weights from Phase 1C of the architecture plan.
 * Total maximum positive score before penalties is 100.
 */
export const DEFAULT_RANKING_WEIGHTS: RankingWeights = {
  directionAlignment: 30,
  timeSensitivity: 20,
  consequenceOfInaction: 15,
  independentCorroboration: 15,
  feasibleNextStep: 10,
  freshness: 10,
};

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function encodeSegment(value: string): string {
  return encodeURIComponent(value);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function nonNegative(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function roundScore(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function parseTimestampMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

function formatCorrelationKey(key: TypedCorrelationKey): string {
  return `key:${encodeSegment(key.namespace)}:${encodeSegment(key.kind)}:${encodeSegment(key.value)}`;
}

function formatReferenceKey(ref: IntelligenceReference): string {
  const base = `ref:${encodeSegment(ref.namespace)}:${encodeSegment(ref.resourceType)}:${encodeSegment(ref.resourceId)}`;
  return ref.windowId === undefined ? base : `${base}@${encodeSegment(ref.windowId)}`;
}

function formatReferenceBaseKey(ref: IntelligenceReference): string {
  return `ref:${encodeSegment(ref.namespace)}:${encodeSegment(ref.resourceType)}:${encodeSegment(ref.resourceId)}`;
}

/**
 * Resolves a deterministic canonical key for an opportunity without mutating inputs.
 * Prefers sorted typed correlation keys, then sorted reference keys, and finally
 * falls back to a contributor-scoped item identity.
 */
export function resolveOpportunityCanonicalKey(item: ProvenancedIntelligenceItem<IntelligenceOpportunity>): string {
  const candidates: string[] = [];
  if (item.correlationKeys) {
    for (const key of item.correlationKeys) {
      candidates.push(formatCorrelationKey(key));
    }
  }
  for (const ref of item.references) {
    candidates.push(formatReferenceKey(ref));
  }
  if (candidates.length > 0) {
    candidates.sort(compareCodeUnits);
    return candidates[0] ?? '';
  }
  return `item:${encodeSegment(item.provenance.contributorId)}:${encodeSegment(item.id)}`;
}

function isOpportunitySuppressed(
  item: ProvenancedIntelligenceItem<IntelligenceOpportunity>,
  canonicalKey: string,
  suppressedKeys: ReadonlySet<string>,
): boolean {
  if (suppressedKeys.size === 0) return false;
  if (suppressedKeys.has(canonicalKey)) return true;
  if (item.correlationKeys) {
    for (const key of item.correlationKeys) {
      if (suppressedKeys.has(formatCorrelationKey(key))) return true;
    }
  }
  for (const ref of item.references) {
    if (suppressedKeys.has(formatReferenceKey(ref))) return true;
    if (suppressedKeys.has(formatReferenceBaseKey(ref))) return true;
  }
  return false;
}

function deriveTimeSensitivity(deadline: string | undefined, nowMs: number | undefined): number {
  const deadlineMs = parseTimestampMs(deadline);
  if (deadlineMs === undefined || nowMs === undefined) return 0.25;
  const remaining = deadlineMs - nowMs;
  if (remaining <= HOUR_MS) return 1;
  if (remaining <= DAY_MS) return 0.75;
  if (remaining <= 3 * DAY_MS) return 0.5;
  if (remaining <= 7 * DAY_MS) return 0.3;
  return 0.15;
}

function deriveConsequenceOfInaction(intent: IntelligenceOpportunity['intent']): number {
  if (intent === 'act') return 0.7;
  if (intent === 'coordinate') return 0.6;
  return 0.5;
}

function deriveCorroboration(distinctContributors: number | undefined): number {
  if (distinctContributors === undefined || !Number.isFinite(distinctContributors) || distinctContributors <= 1) {
    return 0;
  }
  return clamp01((distinctContributors - 1) / 2);
}

function deriveFeasibleNextStep(item: IntelligenceOpportunity): number {
  const costFactor =
    item.costHint === 'low' ? 1 : item.costHint === 'high' ? 0.3 : item.costHint === 'medium' ? 0.6 : 0.5;
  if (item.evidenceRefs.length === 0) return clamp01(costFactor * 0.5);
  return costFactor;
}

function deriveFreshness(observedAt: string, expiresAt: string, nowMs: number | undefined): number {
  const observedMs = parseTimestampMs(observedAt);
  const expiresMs = parseTimestampMs(expiresAt);
  if (nowMs === undefined || observedMs === undefined || expiresMs === undefined) return 0.5;
  const ttl = expiresMs - observedMs;
  if (ttl <= 0) return 0;
  return clamp01((expiresMs - nowMs) / ttl);
}

/**
 * Computes the deterministic score breakdown for a single opportunity at `now`.
 */
export function scoreOpportunity(
  item: ProvenancedIntelligenceItem<IntelligenceOpportunity>,
  canonicalKey: string,
  now: string,
  context?: RankingContext,
): RankingScoreBreakdown {
  const weights = context?.weights ?? DEFAULT_RANKING_WEIGHTS;
  const overrides = context?.factorsByKey?.[canonicalKey];
  const nowMs = parseTimestampMs(now);

  const directionAlignment = roundScore(
    clamp01(overrides?.directionAlignment ?? 0) * nonNegative(weights.directionAlignment),
  );
  const timeSensitivity = roundScore(
    clamp01(overrides?.timeSensitivity ?? deriveTimeSensitivity(item.deadline, nowMs)) *
      nonNegative(weights.timeSensitivity),
  );
  const consequenceOfInaction = roundScore(
    clamp01(overrides?.consequenceOfInaction ?? deriveConsequenceOfInaction(item.intent)) *
      nonNegative(weights.consequenceOfInaction),
  );
  const independentCorroboration = roundScore(
    clamp01(overrides?.independentCorroboration ?? deriveCorroboration(context?.corroborationByKey?.[canonicalKey])) *
      nonNegative(weights.independentCorroboration),
  );
  const feasibleNextStep = roundScore(
    clamp01(overrides?.feasibleNextStep ?? deriveFeasibleNextStep(item)) * nonNegative(weights.feasibleNextStep),
  );
  const freshness = roundScore(
    clamp01(overrides?.freshness ?? deriveFreshness(item.observedAt, item.expiresAt, nowMs)) *
      nonNegative(weights.freshness),
  );

  const grossScore = roundScore(
    directionAlignment +
      timeSensitivity +
      consequenceOfInaction +
      independentCorroboration +
      feasibleNextStep +
      freshness,
  );
  const repeatPenalty = roundScore(nonNegative(overrides?.repeatPenalty ?? context?.repeatPenalties?.[canonicalKey]));
  const interruptionPenalty = roundScore(
    nonNegative(overrides?.interruptionPenalty ?? context?.interruptionPenalties?.[canonicalKey]),
  );
  const netScore = roundScore(grossScore - repeatPenalty - interruptionPenalty);

  return {
    directionAlignment,
    timeSensitivity,
    consequenceOfInaction,
    independentCorroboration,
    feasibleNextStep,
    freshness,
    grossScore,
    repeatPenalty,
    interruptionPenalty,
    netScore,
  };
}

function compareRankedOpportunities(a: RankedOpportunity, b: RankedOpportunity): number {
  if (a.score !== b.score) return b.score - a.score;
  const keyDiff = compareCodeUnits(a.canonicalKey, b.canonicalKey);
  if (keyDiff !== 0) return keyDiff;
  const contributorDiff = compareCodeUnits(a.item.provenance.contributorId, b.item.provenance.contributorId);
  if (contributorDiff !== 0) return contributorDiff;
  const idDiff = compareCodeUnits(a.item.id, b.item.id);
  if (idDiff !== 0) return idDiff;
  return compareCodeUnits(a.item.revision, b.item.revision);
}

/**
 * Pure entry point: filters out authoritatively suppressed opportunities,
 * calculates deterministic weighted scores, and returns a stably sorted array.
 */
export function rankOpportunities(
  opportunities: readonly ProvenancedIntelligenceItem<IntelligenceOpportunity>[],
  now: string,
  context?: RankingContext,
): readonly RankedOpportunity[] {
  const keyOf = context?.canonicalKeyOf ?? resolveOpportunityCanonicalKey;
  const suppressedKeys = context?.suppressedKeys;
  const ranked: RankedOpportunity[] = [];

  for (const item of opportunities) {
    const canonicalKey = keyOf(item);
    if (suppressedKeys && isOpportunitySuppressed(item, canonicalKey, suppressedKeys)) {
      continue;
    }
    const breakdown = scoreOpportunity(item, canonicalKey, now, context);
    ranked.push({
      canonicalKey,
      item,
      score: breakdown.netScore,
      breakdown,
    });
  }

  ranked.sort(compareRankedOpportunities);
  return ranked;
}

/**
 * Creates a stateless `IntelligenceRanker` with optional default weights.
 */
export function createIntelligenceRanker(defaultWeights?: RankingWeights): IntelligenceRanker {
  return {
    rank: (opportunities, now, context) =>
      rankOpportunities(opportunities, now, {
        ...context,
        weights: context?.weights ?? defaultWeights ?? DEFAULT_RANKING_WEIGHTS,
      }),
  };
}
