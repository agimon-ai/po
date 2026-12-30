import type {
  IntelligenceReference,
  IntelligenceSuppression,
  ProvenancedIntelligenceItem,
} from '@agimon-ai/po-core/intelligence';

import { OBJECTIVE_INTELLIGENCE_CONTRIBUTOR_ID } from '../objectiveIntelligence/type';
import type {
  IgnoredSuppressionRecord,
  IntelligenceSuppressor,
  SuppressionEvaluationOptions,
  SuppressionEvaluationResult,
} from './types';

export type {
  IgnoredSuppressionReason,
  IgnoredSuppressionRecord,
  IntelligenceSuppressor,
  SuppressionEvaluationOptions,
  SuppressionEvaluationResult,
} from './types';

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function encodeSegment(value: string): string {
  return encodeURIComponent(value);
}

/**
 * Formats a reference into a canonical suppression target key.
 * Preserves `windowId` when present so window-scoped suppressions only apply
 * to that specific time window.
 */
export function canonicalSuppressionRefKey(ref: IntelligenceReference): string {
  const base = `ref:${encodeSegment(ref.namespace)}:${encodeSegment(ref.resourceType)}:${encodeSegment(ref.resourceId)}`;
  return ref.windowId === undefined ? base : `${base}@${encodeSegment(ref.windowId)}`;
}

function canonicalSuppressionBaseKey(ref: IntelligenceReference): string {
  return `ref:${encodeSegment(ref.namespace)}:${encodeSegment(ref.resourceType)}:${encodeSegment(ref.resourceId)}`;
}

function parseTimestampMs(value: string): number | undefined {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

/**
 * Objective references keep the 'po-network' namespace they were first published under, so their
 * contributor owns that one resource type there and nothing else in the namespace.
 */
const ownsObjectiveRef = (contributorId: string, target: IntelligenceReference): boolean =>
  contributorId === OBJECTIVE_INTELLIGENCE_CONTRIBUTOR_ID &&
  target.namespace === 'po-network' &&
  target.resourceType === 'profile-objective';

function isContributorAuthorizedForTarget(
  contributorId: string,
  target: IntelligenceReference,
  options?: SuppressionEvaluationOptions,
): boolean {
  if (target.namespace === contributorId || ownsObjectiveRef(contributorId, target)) return true;
  const allowlist = options?.authoritativeNamespacesByContributor?.[contributorId];
  if (!allowlist) return false;
  return allowlist.includes(target.namespace);
}

function isSuppressionInvalidated(
  suppression: ProvenancedIntelligenceItem<IntelligenceSuppression>,
  nonSuppressions: readonly ProvenancedIntelligenceItem[],
): boolean {
  const invalidatedBy = suppression.invalidatedBy;
  if (!invalidatedBy || invalidatedBy.length === 0) return false;

  const suppressionObservedMs = parseTimestampMs(suppression.observedAt);
  for (const triggerRef of invalidatedBy) {
    const triggerKey = canonicalSuppressionRefKey(triggerRef);
    const triggerBaseKey = canonicalSuppressionBaseKey(triggerRef);
    for (const item of nonSuppressions) {
      if (item.provenance.partitionKey !== suppression.provenance.partitionKey) continue;
      for (const ref of item.references) {
        const refKey = canonicalSuppressionRefKey(ref);
        const matches =
          triggerRef.windowId !== undefined
            ? refKey === triggerKey
            : canonicalSuppressionBaseKey(ref) === triggerBaseKey;
        if (!matches) continue;
        if (ref.revision !== triggerRef.revision) return true;
        const itemObservedMs = parseTimestampMs(item.observedAt);
        if (
          itemObservedMs !== undefined &&
          suppressionObservedMs !== undefined &&
          itemObservedMs > suppressionObservedMs
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function compareSuppressions(
  a: ProvenancedIntelligenceItem<IntelligenceSuppression>,
  b: ProvenancedIntelligenceItem<IntelligenceSuppression>,
): number {
  const contributorDiff = compareCodeUnits(a.provenance.contributorId, b.provenance.contributorId);
  if (contributorDiff !== 0) return contributorDiff;
  const idDiff = compareCodeUnits(a.id, b.id);
  if (idDiff !== 0) return idDiff;
  return compareCodeUnits(a.revision, b.revision);
}

/**
 * Pure entry point: evaluates authoritative domain-scoped suppressions against
 * pre-authorized items at `now`.
 *
 * Enforces:
 * - Active timestamp window (`observedAt <= now < min(until, expiresAt)`).
 * - Owning-namespace authorization (contributors cannot silence unrelated domains).
 * - Protected target/namespace exclusion (mandatory approvals/reminders stay visible).
 * - Explicit `invalidatedBy` revision/timestamp invalidation within the same partition.
 * - Partition isolation via `suppressedKeysByPartition`.
 */
export function evaluateSuppressions(
  items: readonly ProvenancedIntelligenceItem[],
  now: string,
  options?: SuppressionEvaluationOptions,
): SuppressionEvaluationResult {
  const suppressedKeys = new Set<string>();
  const suppressedKeysByPartition = new Map<string, Set<string>>();
  const appliedSuppressions: ProvenancedIntelligenceItem<IntelligenceSuppression>[] = [];
  const ignoredSuppressions: IgnoredSuppressionRecord[] = [];

  const nowMs = parseTimestampMs(now);
  const suppressions: ProvenancedIntelligenceItem<IntelligenceSuppression>[] = [];
  const nonSuppressions: ProvenancedIntelligenceItem[] = [];

  for (const item of items) {
    if (item.kind === 'suppression') {
      suppressions.push(item);
    } else {
      nonSuppressions.push(item);
    }
  }

  suppressions.sort(compareSuppressions);

  for (const suppression of suppressions) {
    const observedMs = parseTimestampMs(suppression.observedAt);
    const untilMs = parseTimestampMs(suppression.until);
    const expiresMs = parseTimestampMs(suppression.expiresAt);

    if (nowMs === undefined || observedMs === undefined || untilMs === undefined || expiresMs === undefined) {
      ignoredSuppressions.push({ item: suppression, reason: 'invalid-timestamp' });
      continue;
    }

    if (nowMs < observedMs) {
      ignoredSuppressions.push({ item: suppression, reason: 'not-yet-active' });
      continue;
    }

    if (nowMs >= untilMs || nowMs >= expiresMs) {
      ignoredSuppressions.push({ item: suppression, reason: 'expired' });
      continue;
    }

    if (isSuppressionInvalidated(suppression, nonSuppressions)) {
      ignoredSuppressions.push({ item: suppression, reason: 'invalidated-by-update' });
      continue;
    }

    const partitionKey = suppression.provenance.partitionKey;
    let appliedAnyTarget = false;

    for (const targetRef of suppression.targetRefs) {
      const targetKey = canonicalSuppressionRefKey(targetRef);

      if (
        options?.protectedNamespaces?.has(targetRef.namespace) ||
        options?.protectedKeys?.has(targetKey) ||
        options?.protectedKeys?.has(canonicalSuppressionBaseKey(targetRef))
      ) {
        ignoredSuppressions.push({ item: suppression, reason: 'protected-target', targetKey });
        continue;
      }

      if (!isContributorAuthorizedForTarget(suppression.provenance.contributorId, targetRef, options)) {
        ignoredSuppressions.push({ item: suppression, reason: 'unauthorized-namespace', targetKey });
        continue;
      }

      suppressedKeys.add(targetKey);
      let partitionSet = suppressedKeysByPartition.get(partitionKey);
      if (!partitionSet) {
        partitionSet = new Set<string>();
        suppressedKeysByPartition.set(partitionKey, partitionSet);
      }
      partitionSet.add(targetKey);
      appliedAnyTarget = true;
    }

    if (appliedAnyTarget) {
      appliedSuppressions.push(suppression);
    }
  }

  return {
    suppressedKeys,
    appliedSuppressions,
    suppressedKeysByPartition,
    ignoredSuppressions,
  };
}

/**
 * Checks whether a single pre-authorized item is suppressed by an evaluated
 * `SuppressionEvaluationResult`. Honors partition boundaries when
 * `suppressedKeysByPartition` is present.
 */
export function isItemSuppressed(item: ProvenancedIntelligenceItem, evaluation: SuppressionEvaluationResult): boolean {
  if (item.kind === 'suppression') return false;
  const scopedKeys = evaluation.suppressedKeysByPartition
    ? evaluation.suppressedKeysByPartition.get(item.provenance.partitionKey)
    : evaluation.suppressedKeys;
  if (!scopedKeys || scopedKeys.size === 0) return false;

  for (const ref of item.references) {
    if (scopedKeys.has(canonicalSuppressionRefKey(ref))) return true;
    if (scopedKeys.has(canonicalSuppressionBaseKey(ref))) return true;
  }
  return false;
}

/**
 * Pure filter helper: removes suppressed non-suppression items before correlation
 * or ranking, preserving input order.
 */
export function filterSuppressedItems<T extends ProvenancedIntelligenceItem>(
  items: readonly T[],
  evaluation: SuppressionEvaluationResult,
): readonly T[] {
  return items.filter((item) => !isItemSuppressed(item, evaluation));
}

/**
 * Creates a stateless `IntelligenceSuppressor` bound to optional pre-authorized
 * namespace and protection settings.
 */
export function createIntelligenceSuppressor(options?: SuppressionEvaluationOptions): IntelligenceSuppressor {
  return {
    evaluate: (items, now) => evaluateSuppressions(items, now, options),
  };
}
