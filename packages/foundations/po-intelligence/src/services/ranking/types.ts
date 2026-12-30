import type { IntelligenceOpportunity, ProvenancedIntelligenceItem } from '@agimon-ai/po-core/intelligence';

export interface RankingWeights {
  readonly directionAlignment: number;
  readonly timeSensitivity: number;
  readonly consequenceOfInaction: number;
  readonly independentCorroboration: number;
  readonly feasibleNextStep: number;
  readonly freshness: number;
}

/**
 * Normalized factor inputs in `[0, 1]` plus raw non-negative penalties.
 * When omitted, each factor is derived deterministically from the opportunity
 * payload and `now` (with `directionAlignment` defaulting to `0` so unverified
 * alignment is never invented).
 */
export interface RankingFactorOverrides {
  readonly directionAlignment?: number;
  readonly timeSensitivity?: number;
  readonly consequenceOfInaction?: number;
  readonly independentCorroboration?: number;
  readonly feasibleNextStep?: number;
  readonly freshness?: number;
  readonly repeatPenalty?: number;
  readonly interruptionPenalty?: number;
}

export interface RankingScoreBreakdown {
  readonly directionAlignment: number;
  readonly timeSensitivity: number;
  readonly consequenceOfInaction: number;
  readonly independentCorroboration: number;
  readonly feasibleNextStep: number;
  readonly freshness: number;
  readonly grossScore: number;
  readonly repeatPenalty: number;
  readonly interruptionPenalty: number;
  readonly netScore: number;
}

/**
 * Optional pure scoring context for `rankOpportunities`.
 *
 * Hard authorization and authoritative suppression always apply BEFORE ranking:
 * opportunities matching `suppressedKeys` are excluded prior to scoring.
 */
export interface RankingContext {
  readonly weights?: RankingWeights;
  /** Canonical keys excluded before ranking (from authoritative suppression evaluation). */
  readonly suppressedKeys?: ReadonlySet<string>;
  /** Optional explicit canonical key resolver per opportunity item. */
  readonly canonicalKeyOf?: (item: ProvenancedIntelligenceItem<IntelligenceOpportunity>) => string;
  /** Explicit normalized factor overrides keyed by canonical opportunity key. */
  readonly factorsByKey?: Readonly<Record<string, RankingFactorOverrides>>;
  /** Distinct contributor counts keyed by canonical opportunity key. */
  readonly corroborationByKey?: Readonly<Record<string, number>>;
  /** Repeat penalties (raw deduction) keyed by canonical opportunity key. */
  readonly repeatPenalties?: Readonly<Record<string, number>>;
  /** Interruption penalties (raw deduction) keyed by canonical opportunity key. */
  readonly interruptionPenalties?: Readonly<Record<string, number>>;
}

/**
 * Typed integration entry point for deterministic opportunity ranking.
 *
 * Pure and self-contained: operates strictly on pre-authorized opportunities.
 * Tie-breaking order:
 * 1. `score` descending (rounded to 4 decimal places).
 * 2. `canonicalKey` ascending (code-unit order).
 * 3. `item.provenance.contributorId` ascending (code-unit order).
 * 4. `item.id` ascending, then `item.revision` ascending (code-unit order).
 */
export interface RankedOpportunity {
  readonly canonicalKey: string;
  readonly item: ProvenancedIntelligenceItem<IntelligenceOpportunity>;
  readonly score: number;
  readonly breakdown?: RankingScoreBreakdown;
}

export interface IntelligenceRanker {
  /** Deterministic host-calculated scoring and stable tie-breaking. */
  rank(
    opportunities: readonly ProvenancedIntelligenceItem<IntelligenceOpportunity>[],
    now: string,
    context?: RankingContext,
  ): readonly RankedOpportunity[];
}
