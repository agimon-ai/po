import type { IntelligenceSuppression, ProvenancedIntelligenceItem } from '@agimon-ai/po-core/intelligence';

export type IgnoredSuppressionReason =
  | 'invalid-timestamp'
  | 'not-yet-active'
  | 'expired'
  | 'unauthorized-namespace'
  | 'protected-target'
  | 'invalidated-by-update';

export interface IgnoredSuppressionRecord {
  readonly item: ProvenancedIntelligenceItem<IntelligenceSuppression>;
  readonly reason: IgnoredSuppressionReason;
  readonly targetKey?: string;
}

/**
 * Pure configuration options for authoritative domain-scoped suppression.
 *
 * All inputs must be pre-authorized by the caller; this service performs no host
 * lookups, authority minting, or I/O.
 */
export interface SuppressionEvaluationOptions {
  /**
   * Optional explicit namespace authorization map:
   * contributorId -> namespaces that contributor may authoritatively suppress.
   * When omitted, a contributor may only suppress its own namespace
   * (`targetRef.namespace === provenance.contributorId`). The objectives contributor also owns
   * `po-network` `profile-objective` references.
   */
  readonly authoritativeNamespacesByContributor?: Readonly<Record<string, readonly string[]>>;
  /** Canonical target keys that cannot be suppressed (e.g. mandatory approvals/reminders). */
  readonly protectedKeys?: ReadonlySet<string>;
  /** Namespaces that cannot be suppressed by any contributor. */
  readonly protectedNamespaces?: ReadonlySet<string>;
}

/**
 * Typed integration entry point for authoritative suppression evaluation.
 *
 * Always run before ranking:
 * 1. `evaluateSuppressions(items, now, options)` resolves active, authorized,
 *    non-invalidated suppressions and computes partition-scoped `suppressedKeys`.
 * 2. Pass `suppressedKeys` to `filterSuppressedItems` and/or `rankOpportunities`.
 */
export interface SuppressionEvaluationResult {
  readonly suppressedKeys: ReadonlySet<string>;
  readonly appliedSuppressions: readonly ProvenancedIntelligenceItem<IntelligenceSuppression>[];
  /** Partition-scoped target keys keyed by `provenance.partitionKey`. */
  readonly suppressedKeysByPartition?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Suppressions that were ignored or invalidated during evaluation. */
  readonly ignoredSuppressions?: readonly IgnoredSuppressionRecord[];
}

export interface IntelligenceSuppressor {
  /** Applies authoritative domain-scoped suppressions before ranking. */
  evaluate(items: readonly ProvenancedIntelligenceItem[], now: string): SuppressionEvaluationResult;
}
