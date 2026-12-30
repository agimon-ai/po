export interface PoServerPackageSettledReport {
  readonly packageName: string;
  readonly durationMs: number;
  readonly outcome: 'installed' | 'failed' | 'timed_out';
}

/** A package whose build did not install, and what of it still runs. */
export interface PoServerPackageFailure {
  readonly packageName: string;
  readonly reason: string;
  /** `restored`: its previous build runs again; `lost`: that failed too; `none`: it had none. */
  readonly previous: 'restored' | 'lost' | 'none';
  /** Present when `previous` is `lost`, describing why the previous build could not be restored. */
  readonly rollbackReason?: string;
  /**
   * Where it failed: absent (or `apply`) for a build that did not mount; `reconcile` for a consumer whose restart
   * after a provider change failed while its prior generation kept serving; `runtime` for a generation that mounted
   * and then tripped its probation; `rollback` when the automatic rollback was refused or failed.
   */
  readonly stage?: 'apply' | 'reconcile' | 'runtime' | 'rollback';
  /** The build a probation rollback restored, named by its reload identity. */
  readonly rolledBackTo?: string;
}

export interface PoServerInstallOptions {
  readonly onNotice?: (message: string) => void;
  /** Bound on each package's mount; defaults to `LIVE_FACTORY_TIMEOUT_MS`. */
  readonly factoryTimeoutMs?: number;
  /**
   * How a replaced package swaps generations. `atomic` (the default) mounts the candidate beside the running
   * generation and retires the old one only after the candidate is live; exclusive roots and forward migrations
   * still stop first. `replace` restores the previous stop-first behaviour for every package.
   */
  readonly swap?: 'atomic' | 'replace';
  /** Hears how each invocation of a mounted generation ended; feeds generation health and probation. */
  readonly onInvocation?: (report: PoServerInvocationReport) => void;
  /**
   * Probation for a replacement that mounted two-phase: within its window, a tripped breaker rolls the package back
   * to the build it replaced. `defectThreshold: Infinity` disables automatic rollback.
   */
  readonly probation?: Partial<PoServerProbationOptions>;
  /** Called after candidate selection, dependency planning and migration inspection, before mounts. */
  readonly onPlanReady?: () => void;
  /** Reports how long each package's mount took and how it ended, for telemetry. */
  readonly onPackageSettled?: (report: PoServerPackageSettledReport) => void;
  /** Reports each package whose build did not install. */
  readonly onPackageFailed?: (failure: PoServerPackageFailure) => void;
  /** A compatible ancestor build mounted instead of the requested build. */
  readonly onPackageBorrowed?: (packageName: string) => void;
}

/** How one invocation of a package generation ended: a success, a typed failure, or a defect (a crash). */
export interface PoServerInvocationReport {
  readonly generation?: number;
  readonly packageName: string;
  readonly kind: 'success' | 'failure' | 'defect';
  readonly cause: unknown;
}

/** When a probationary generation graduates or trips. */
export interface PoServerProbationOptions {
  /** How long a replacement stays on probation. */
  readonly windowMs: number;
  /** Healthy invocations that graduate it early. */
  readonly graduateAfter: number;
  /** Defects (crashes) that trip it; `Infinity` disables automatic rollback. */
  readonly defectThreshold: number;
  /** Consecutive failed invocations that trip it. */
  readonly consecutiveFailures: number;
  /** Failure share that trips it once at least `minimumCalls` ran. */
  readonly failureRate: number;
  readonly minimumCalls: number;
}
