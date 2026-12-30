import type {
  IntelligenceAudience,
  IntelligenceOpportunity,
  ProvenancedIntelligenceItem,
} from '@agimon-ai/po-core/intelligence';

/**
 * Typed integration entry point for cross-plugin correlation.
 *
 * Pure and self-contained: operates strictly on pre-authorized, provenance-stamped
 * items supplied by the caller. Does not perform host wiring, registry lookups,
 * I/O, or authority minting.
 *
 * Integration pipeline order (Phase 1C):
 * 1. Host authority barrier validates and stamps provenance on collected items.
 * 2. `evaluateSuppressions(items, now)` computes authoritative domain suppressions.
 * 3. `correlateIntelligenceItems(activeItems)` groups items across plugins using
 *    namespaced typed correlation keys and canonical references, intersects
 *    `permittedDestinations`, propagates the most restrictive audience, and discards
 *    any group whose destination intersection is empty.
 * 4. `rankOpportunities(opportunities, now, context)` scores and stably orders
 *    remaining non-suppressed candidate opportunities.
 */
export interface CorrelatedOpportunityGroup {
  readonly canonicalKey: string;
  readonly items: readonly ProvenancedIntelligenceItem[];
  readonly candidate?: ProvenancedIntelligenceItem<IntelligenceOpportunity>;
  readonly permittedDestinations: readonly string[];
  readonly audience?: IntelligenceAudience;
  readonly contributorIds?: readonly string[];
  readonly matchedKeys?: readonly string[];
}

export interface DiscardedCorrelatedGroup {
  readonly canonicalKey: string;
  readonly items: readonly ProvenancedIntelligenceItem[];
  readonly contributorIds: readonly string[];
  readonly matchedKeys: readonly string[];
  readonly reason: 'empty-destination-intersection';
}

export interface CorrelationEvaluationResult {
  readonly groups: readonly CorrelatedOpportunityGroup[];
  readonly discardedGroups: readonly DiscardedCorrelatedGroup[];
}

export interface IntelligenceCorrelator {
  /** Correlates typed items across contributors while preserving authority intersections. */
  correlate(items: readonly ProvenancedIntelligenceItem[]): readonly CorrelatedOpportunityGroup[];
  /** Correlates typed items and also reports groups discarded due to empty destination intersection. */
  correlateWithDetails?(items: readonly ProvenancedIntelligenceItem[]): CorrelationEvaluationResult;
}
