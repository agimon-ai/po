import type { ReconcilePackageOutcome, ServerAppliedGenerationMap } from '@agimon-ai/po-core/serverTransaction';

import { effectiveBuildIdentity, snapshotRootOf } from './packageUrl';

interface Candidate {
  readonly packageName: string;
  readonly url: string;
  readonly graphError?: string;
  readonly contentRevision?: string | null;
}

export type AppliedGenerationMap<T> = ReadonlyMap<string, ReconcilePackageOutcome & { readonly entry?: T }>;

/** Outcomes are authoritative, including withdrawals outside a targeted dependency closure. */
export function buildServerAppliedGenerationMap<T extends Candidate>(
  previous: AppliedGenerationMap<T>,
  snapshot: readonly T[],
  reconcileOutcomes: readonly ReconcilePackageOutcome[],
  targetedSet?: ReadonlySet<string>,
  bootstrapEntries?: readonly T[],
): AppliedGenerationMap<T> {
  const applied = new Map(previous);
  const desired = new Map(snapshot.map((entry) => [entry.packageName, entry]));
  for (const packageName of targetedSet ?? previous.keys()) applied.delete(packageName);
  const outcomes: ServerAppliedGenerationMap = new Map(reconcileOutcomes.map((item) => [item.packageName, item]));
  for (const outcome of outcomes.values()) {
    const { packageName, status } = outcome;
    const prior = previous.has(packageName)
      ? previous.get(packageName)?.entry
      : bootstrapEntries?.find((entry) => entry.packageName === packageName);
    const candidate = desired.get(packageName);
    // ABI v1 can report the exact import URL instead of a separate snapshot hash and root.
    const matches = (entry: T | undefined): entry is T => {
      if (!entry || entry.graphError !== undefined || !outcome.effectiveBuildIdentity) return false;
      const identity = effectiveBuildIdentity({ ...entry, moduleUrl: entry.url });
      const legacyUrl = entry.contentRevision == null && entry.url === outcome.effectiveBuildIdentity;
      return (
        (identity === outcome.effectiveBuildIdentity || legacyUrl) &&
        (outcome.effectiveSnapshotRoot === null || snapshotRootOf(entry.url) === outcome.effectiveSnapshotRoot)
      );
    };
    let entry: T | undefined;
    if (status === 'installed' || status === 'borrowed') {
      if (matches(candidate)) entry = candidate;
      else if (matches(prior)) entry = prior;
    } else if (
      status === 'active_with_pending_replacement' ||
      (status === 'failed_kept_previous' && (outcome.previous === 'retained' || outcome.previous === 'restored'))
    ) {
      if (matches(prior)) entry = prior;
    }
    if (entry && outcome.generation !== null) {
      applied.set(packageName, {
        ...outcome,
        entry,
        effectiveBuildIdentity: effectiveBuildIdentity({ ...entry, moduleUrl: entry.url }),
        effectiveSnapshotRoot: snapshotRootOf(entry.url) ?? null,
      });
    } else applied.set(packageName, outcome);
  }
  return applied;
}
