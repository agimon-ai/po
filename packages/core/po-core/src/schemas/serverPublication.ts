import type { PoServerBundleEntry } from './serverBundle';

/** Keep the admitted declaration, not a fresh resolution against the mutable package tree. */
export interface PendingPackageDesired {
  readonly candidate: PoServerBundleEntry;
  readonly missingContracts: readonly string[];
}

interface ServingGeneration {
  readonly generation: number;
  readonly effectiveBuildIdentity: string;
  readonly effectiveSnapshotRoot: string | null;
}

interface NoServingGeneration {
  readonly generation: null;
  readonly effectiveBuildIdentity: null;
  readonly effectiveSnapshotRoot: null;
}

/** Effective identity describes what serves after reconciliation, never an unmounted candidate. */
export type ReconcilePackageOutcome = { readonly packageName: string } & (
  | (ServingGeneration & { readonly status: 'installed' | 'borrowed' })
  | (ServingGeneration & {
      readonly status: 'active_with_pending_replacement';
      readonly pendingDesired: PendingPackageDesired;
    })
  | (ServingGeneration & {
      readonly status: 'failed_kept_previous';
      readonly previous: 'retained' | 'restored';
      readonly reason: string;
    })
  | (NoServingGeneration & { readonly status: 'pending_initial'; readonly pendingDesired: PendingPackageDesired })
  | (NoServingGeneration & { readonly status: 'deferred'; readonly retainedCandidate: PoServerBundleEntry })
  | (NoServingGeneration & { readonly status: 'failed_lost'; readonly previous: 'lost'; readonly reason: string })
  | (NoServingGeneration & { readonly status: 'failed_initial'; readonly previous: 'none'; readonly reason: string })
  | (NoServingGeneration & { readonly status: 'removed' | 'withdrawn' })
);

/** Indexed by package name, including outcomes that disable a previously serving entry. */
export type ServerAppliedGenerationMap = ReadonlyMap<string, ReconcilePackageOutcome>;

export type ScopeMutationOrigin =
  | 'explicit_install'
  | 'selection_deferred'
  | 'dependency_reconcile'
  | 'probation_rollback'
  | 'withdrawal';

export interface PreparedReconcileHandle {
  readonly mutationOrigin: ScopeMutationOrigin;
  readonly outcomes: readonly ReconcilePackageOutcome[];
  /** Synchronous promotion and ordered follower rebind. */
  commit(): void;
  /** Report actual survivors: revocations and failed stop-first restores cannot be undone. */
  abort(): Promise<readonly ReconcilePackageOutcome[]>;
  postCommit(): Promise<void>;
}

export interface ScopePublicationCoordinator {
  /** Deferred installs are published by the selection pass itself to avoid reentering its queue. */
  onScopeMutation(mutation: {
    readonly mutationOrigin: Exclude<ScopeMutationOrigin, 'selection_deferred'>;
    readonly outcomes: readonly ReconcilePackageOutcome[];
  }): Promise<void>;
}
