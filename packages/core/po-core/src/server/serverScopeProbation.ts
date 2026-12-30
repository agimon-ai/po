/**
 * Post-swap probation for package generations: a replacement that mounted cleanly is watched for a bounded window,
 * and a breaker trips back to the build it replaced when it starts failing.
 *
 * DESIGN PATTERNS:
 * - Only the confirmed build's recipe is kept, never a second live runtime: rollback remounts it two-phase.
 * - Any defect (default threshold 1), a run of consecutive failures, or a failure share over a minimum number of
 *   calls trips the breaker; enough healthy calls, or a started window passing, graduates the replacement.
 * - Probation is execution-driven: the window starts on the first qualifying invocation, never on mount or ticks.
 * - A replacement that applied forward migrations is never rolled back automatically: old code must not run against
 *   a migrated schema. Its trip is reported for a person to decide.
 *
 * AVOID:
 * - Throwing from here: a trip is reported and handled by the scope's queue.
 */

import {
  DI_DEFAULT_PROBATION,
  DiProbation,
  type DiExcludedInvocationKind,
  type DiInvocationKind,
} from '@agimon-ai/po-di/lifecycle';

import type {
  PoServerInvocationReport,
  PoServerPackageFailure,
  PoServerProbationOptions,
} from '../types/server/serverScope';

export const DEFAULT_PROBATION: PoServerProbationOptions = DI_DEFAULT_PROBATION;

export interface PoProbationEntry<TRecipe> {
  readonly generation?: number;
  readonly incarnation?: symbol;
  readonly effectiveBuildIdentity?: string;
  readonly snapshotHash?: string;
  /** The build to restore when the breaker trips. */
  readonly previous: TRecipe;
  /** Whether the replacement applied forward migrations, which refuses automatic rollback. */
  readonly forwardMigration: boolean;
  readonly options: PoServerProbationOptions;
}

interface Watch<TRecipe> extends PoProbationEntry<TRecipe> {
  readonly breaker: DiProbation;
}

/** Why a probationary generation tripped, with the recipe it replaced. */
export interface PoProbationTrip<TRecipe> extends PoProbationEntry<TRecipe> {
  readonly packageName: string;
  readonly reason: string;
}

export class PoProbationTracker<TRecipe> {
  private readonly watching = new Map<string, Watch<TRecipe>>();

  private sequence = 0;

  constructor(
    private readonly onTrip: (trip: PoProbationTrip<TRecipe>) => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** Starts probation for a replacement of `packageName`; a newer replacement restarts it. */
  start(packageName: string, entry: PoProbationEntry<TRecipe>): void {
    const now = this.now();
    const prior = this.watching.get(packageName);
    // A trip can queue behind an in-progress reload. Its failed build is not a fallback.
    const unconfirmed = prior && prior.breaker.record(prior.breaker.key, 'tick', now) !== 'confirmed';
    this.watching.set(packageName, {
      ...entry,
      previous: unconfirmed ? prior.previous : entry.previous,
      forwardMigration: entry.forwardMigration || (unconfirmed ? prior.forwardMigration : false),
      breaker: new DiProbation(
        {
          scopeId: 'local',
          nodeKey: packageName,
          generationId: entry.generation ?? ++this.sequence,
          ...(entry.incarnation === undefined ? {} : { incarnation: entry.incarnation }),
        },
        {
          packageName,
          effectiveBuildIdentity: entry.effectiveBuildIdentity ?? packageName,
          ...(entry.snapshotHash === undefined ? {} : { snapshotHash: entry.snapshotHash }),
        },
        undefined,
        entry.options,
      ),
    });
  }

  /** Ends probation without a verdict (the package was replaced or removed). */
  stop(packageName: string): void {
    this.watching.delete(packageName);
  }

  /** Expire started windows whose duration has elapsed; dormant watches never graduate on ticks alone. */
  get size(): number {
    const now = this.now();
    let active = 0;
    for (const [name, { breaker }] of this.watching) {
      if (breaker.record(breaker.key, 'tick', now) === 'confirmed') this.watching.delete(name);
      else if (breaker.status === 'watching') active++;
    }
    return active;
  }

  isWatching(packageName: string, incarnation?: symbol): boolean {
    const watch = this.watching.get(packageName);
    return watch?.breaker.status === 'watching' && (incarnation === undefined || watch.incarnation === incarnation);
  }

  /** Counts one invocation; may start the window, ignore excluded outcomes, graduate, or trip the replacement. */
  record(
    report: Pick<PoServerInvocationReport, 'packageName' | 'generation'> & {
      readonly kind: DiInvocationKind | DiExcludedInvocationKind;
      readonly incarnation?: symbol;
    },
  ): void {
    const watch = this.watching.get(report.packageName);
    if (!watch) return;
    const { breaker, ...entry } = watch;
    const key =
      report.generation === undefined && report.incarnation === undefined
        ? breaker.key
        : {
            scopeId: breaker.key.scopeId,
            nodeKey: breaker.key.nodeKey,
            generationId: report.generation ?? breaker.key.generationId,
            ...(report.incarnation === undefined ? {} : { incarnation: report.incarnation }),
          };
    const result = breaker.record(key, report.kind, this.now());
    if (result === 'watching' || result === 'ignored') return;
    if (result === 'confirmed') {
      this.watching.delete(report.packageName);
      return;
    }
    const { defects, consecutive, failures, calls } = breaker.counts;
    const reason =
      report.kind === 'defect'
        ? String(defects) + ' defect(s) during probation'
        : consecutive >= entry.options.consecutiveFailures
          ? String(consecutive) + ' consecutive failed calls during probation'
          : String(failures) + ' of ' + String(calls) + ' calls failed during probation';
    this.onTrip({ ...entry, packageName: report.packageName, reason });
  }
}

/** What a scope hands the trip handler: how to reinstall a recipe, and where to report. */
export interface PoTripHandlers<TRecipe> {
  /** Remounts the build the probationary one replaced, two-phase; resolves once it is live. */
  readonly reinstall: (recipe: TRecipe) => Promise<void>;
  /** Keeps the faulty build from installing again until its content changes. */
  readonly quarantine: (packageName: string) => void;
  readonly identity: (recipe: TRecipe) => string;
  readonly report: (failure: PoServerPackageFailure) => void;
  readonly notice: (message: string) => void;
}

/**
 * Handles a tripped breaker: refuses rollback after a forward migration (escalating with `previous: 'lost'`),
 * otherwise quarantines the faulty build and restores the confirmed one, reporting `stage: 'runtime'`.
 */
export async function rollbackAfterTrip<TRecipe>(
  trip: PoProbationTrip<TRecipe>,
  handlers: PoTripHandlers<TRecipe>,
): Promise<void> {
  const { packageName, reason } = trip;
  handlers.quarantine(packageName);
  if (trip.forwardMigration) {
    handlers.report({
      packageName,
      reason,
      previous: 'lost',
      stage: 'rollback',
      rollbackReason: 'it applied forward database migrations, so its previous build cannot run against the schema',
    });
    handlers.notice(`server package '${packageName}' tripped probation (${reason}); automatic rollback refused.`);
    return;
  }
  try {
    await handlers.reinstall(trip.previous);
    const rolledBackTo = handlers.identity(trip.previous);
    handlers.report({ packageName, reason, previous: 'restored', stage: 'runtime', rolledBackTo });
    handlers.notice(`server package '${packageName}' tripped probation (${reason}); rolled back to ${rolledBackTo}.`);
  } catch (error) {
    const rollbackReason = error instanceof Error ? error.message : String(error);
    handlers.report({ packageName, reason, previous: 'lost', stage: 'rollback', rollbackReason });
    handlers.notice(
      `server package '${packageName}' tripped probation (${reason}); rollback failed (${rollbackReason}).`,
    );
  }
}
