/**
 * Pushes workflow run lifecycle to a subscriber that does not host the run.
 *
 * DESIGN PATTERNS:
 * - Reconcile-and-diff. A sweep lists the registry, compares it against what
 *   was last reported, and emits the difference. Every event is derived from
 *   the same code path, so a notification-driven sweep and the periodic one
 *   cannot disagree.
 * - Notifications are an optimisation, not the mechanism. The registry reports
 *   writes made through this process, so they only ever schedule a sweep
 *   sooner. Correctness rests on the interval, which is why a caller can turn
 *   watching off entirely and still see everything, just later.
 * - Incremental log reads. Each tracked run keeps a cursor into its progress
 *   events, so a sweep costs the transitions that happened, not the
 *   transitions that ever happened.
 *
 * CODING STANDARDS:
 * - Named exports only
 * - Explicit return types on exported members
 *
 * AVOID:
 * - Emitting the same transition twice: subscribers append to a transcript, and
 *   a repeated step reads as the run going backwards
 * - Reporting historical runs as news on the first sweep. The registry holds
 *   every run the machine ever completed.
 */

import { isReloading } from '@agimon-ai/po-contract';
import { Clock, Deferred, Duration, Effect, Exit, Layer, Queue, Schedule, type Scope } from 'effect';

import {
  workflowBoundaryCause,
  workflowBoundaryFailure,
  type WorkflowBoundaryFailure,
} from '../../dataTypes/workflowBoundaryFailure';
import type { WorkflowRunRecord } from '../../schemas/workflowEngine';
import { runWorkflowBoundary, type WorkflowInvocation } from '../workflowInvocation';
import { WorkflowRegistry, WorkflowRunObserver } from '../workflowLayers';
import { workflowRunPhase, type WorkflowProgressCursor } from '../WorkflowProgressService';
import type { WorkflowRegistryService } from '../WorkflowRegistryService';
import { createUnmountedWorkflowInvocation, workflowPromise } from '../workflowRuntime';
import type {
  WorkflowRegistryObserver,
  WorkflowRunObserverEventMap,
  WorkflowRunObserverEventName,
  WorkflowRunObserverHandler,
  WorkflowRunObserverOptions,
  WorkflowRunUnsubscribe,
  WorkflowWatchHandle,
} from './types';

const DEFAULT_DEBOUNCE_MS = 150;
/**
 * How often the sweep runs regardless of notifications.
 *
 * Slower than the 5s poll it replaces, because it is now the fallback rather
 * than the mechanism: a notification usually gets there first, and this only
 * has to bound how long a missed one stays missed.
 */
const DEFAULT_RECONCILE_INTERVAL_MS = 30_000;
const RUNNING_STAGE = 'running';

/** One elected instance owns the narrow watches, independent of package copies. */
export class WorkflowRegistryObserverService implements WorkflowRegistryObserver {
  private readonly entries = new Map<string, { listeners: Set<() => void>; unwatchRuns: () => void }>();

  subscribe(registry: WorkflowRegistryService, onChange: () => void) {
    const directory = registry.workspacesDirectory();
    let entry = this.entries.get(directory);
    if (!entry) {
      const listeners = new Set<() => void>();
      // Run state and progress live in the database, so their writes are reported by the registry.
      const unwatchRuns = registry.watchRuns(() => listeners.forEach((listener) => listener()));
      entry = { listeners, unwatchRuns };
      this.entries.set(directory, entry);
    }
    const shared = entry;
    shared.listeners.add(onChange);
    return {
      update: async (_records: WorkflowRunRecord[]): Promise<void> => {},
      close: () => {
        if (!shared.listeners.delete(onChange) || shared.listeners.size) return;
        if (this.entries.get(directory) === shared) this.entries.delete(directory);
        shared.unwatchRuns();
      },
    };
  }

  dispose(): void {
    for (const entry of this.entries.values()) {
      entry.unwatchRuns();
    }
    this.entries.clear();
  }
}

/** What the observer remembers about a run between sweeps. */
interface TrackedRun {
  /**
   * Whether its terminal event has already gone out.
   *
   * Kept as a tombstone rather than forgotten. A finished run stays in the
   * registry forever, so forgetting it makes it look new again on the very next
   * sweep, and it would be announced and finished again on every sweep after
   * that. Bounded by runs that finished while this observer was alive, which is
   * a session's own activity rather than the machine's whole history.
   */
  finished: boolean;
  record: WorkflowRunRecord;
  /** Progress events already reported, per generation. */
  cursor: WorkflowProgressCursor;
}

/**
 * Follow the registry's runs and their progress logs, and report what changes.
 *
 * Not named a control service on purpose: it only observes. Lifecycle control
 * already exists as `WorkflowControlService`, and the two are brought together
 * by `createRunControl` rather than merged here.
 */
export class WorkflowRunObserverService {
  private readonly stopDeferred = Deferred.makeUnsafe<void>();
  private notifications: Queue.Queue<void> | undefined;
  private notificationPending = false;
  private disposed = false;
  private readonly handlers = new Map<WorkflowRunObserverEventName, Set<(event: never) => void>>();
  private reconciling = false;
  private readonly seen = new Map<string, TrackedRun>();
  /** Epoch ms observing began, which is the line between history and news. */
  private startedAt = 0;
  private sweepQueued = false;
  private loopStarted = false;
  private watcher: WorkflowWatchHandle | undefined;
  private readonly registryObserver: WorkflowRegistryObserver;
  private readonly invocation: WorkflowInvocation;
  private subscription: ReturnType<WorkflowRegistryObserver['subscribe']> | undefined;

  constructor(
    private readonly registry: WorkflowRegistryService,
    private readonly options: WorkflowRunObserverOptions = {},
  ) {
    this.registryObserver = options.registryObserver ?? new WorkflowRegistryObserverService();
    this.invocation = options.invocation ?? registry.runtime.invocation ?? createUnmountedWorkflowInvocation();
  }

  on<TName extends WorkflowRunObserverEventName>(
    name: TName,
    handler: WorkflowRunObserverHandler<TName>,
  ): WorkflowRunUnsubscribe {
    const existing = this.handlers.get(name) ?? new Set();
    existing.add(handler as (event: never) => void);
    this.handlers.set(name, existing);
    return () => {
      existing.delete(handler as (event: never) => void);
    };
  }

  /**
   * Begin observing, reporting the runs already in flight.
   *
   * Awaits the first sweep so a caller that subscribes and then asks "what is
   * running" gets an answer rather than a race.
   */
  async start(): Promise<void> {
    if (this.disposed) return;
    await runWorkflowBoundary(this.invocation, 'observe_runs_start', this.reconcileEffect(true));
    if (this.disposed) return;
    this.attachWatcher();
    this.startLoop();
  }

  /**
   * Begin observing inside the caller's Effect Scope and Clock (including TestClock).
   * Forks coalescing notification and periodic sweep fibers with Effect.forkScoped.
   */
  startEffect(): Effect.Effect<void, WorkflowBoundaryFailure, Scope.Scope> {
    return Effect.suspend(() => {
      if (this.disposed) return Effect.void;
      return Effect.addFinalizer(() => Effect.sync(() => this.dispose())).pipe(
        Effect.andThen(this.reconcileEffect(true)),
        Effect.andThen(
          Effect.suspend(() => {
            if (this.disposed) return Effect.void;
            this.attachWatcher();
            return this.forkLoopEffect();
          }),
        ),
      );
    });
  }

  /** Sweep now, rather than waiting for the interval. */
  async refresh(): Promise<void> {
    if (this.disposed) return;
    await runWorkflowBoundary(this.invocation, 'observe_runs_refresh', this.reconcileEffect(false));
  }

  private startLoop(): void {
    if (this.loopStarted || this.disposed) return;
    const loop = Effect.scoped(this.forkLoopEffect().pipe(Effect.andThen(Deferred.await(this.stopDeferred))));
    void runWorkflowBoundary(this.invocation, 'observe_runs_loop', loop).catch((error) => {
      if (!this.disposed) this.warn('[po-workflow] Run observer loop failed.', error);
    });
  }

  /** Only the sweep takes a generation lease. The observer owns the wait via Effect fibers. */
  private forkLoopEffect(): Effect.Effect<void, never, Scope.Scope> {
    return Effect.suspend(() => {
      if (this.loopStarted || this.disposed) return Effect.void;
      this.loopStarted = true;

      return Queue.unbounded<void>().pipe(
        Effect.flatMap((notifications) => {
          this.notifications = notifications;
          if (this.notificationPending) {
            this.notificationPending = false;
            Queue.offerUnsafe(notifications, undefined);
          }

          const debounceMs = this.options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
          const notificationFiber = Effect.forkScoped(
            Effect.forever(
              Queue.take(notifications).pipe(
                Effect.andThen(debounceMs > 0 ? Effect.sleep(Duration.millis(debounceMs)) : Effect.void),
                Effect.andThen(Queue.clear(notifications)),
                Effect.andThen(Effect.suspend(() => (this.disposed ? Effect.void : this.reconcileSafeEffect()))),
              ),
            ),
          );

          const interval = this.options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS;
          // Zero means notifications are complete, so the host has nothing to sweep for.
          const periodicFiber =
            interval > 0
              ? Effect.forkScoped(
                  Effect.sleep(Duration.millis(interval)).pipe(
                    Effect.andThen(
                      Effect.repeat(
                        Effect.suspend(() => (this.disposed ? Effect.void : this.reconcileSafeEffect())),
                        Schedule.spaced(Duration.millis(interval)),
                      ),
                    ),
                  ),
                )
              : Effect.void;

          return notificationFiber.pipe(Effect.andThen(periodicFiber), Effect.asVoid);
        }),
      );
    });
  }

  dispose(): void {
    this.disposed = true;
    this.notificationPending = false;
    Deferred.doneUnsafe(this.stopDeferred, Exit.void);
    if (this.notifications) {
      Queue.shutdownUnsafe(this.notifications);
      this.notifications = undefined;
    }
    this.subscription?.close();
    this.subscription = undefined;
    this.watcher?.close();
    this.watcher = undefined;
    this.handlers.clear();
    this.seen.clear();
  }

  /**
   * Watch the registry tree, tolerating a tree that is not there yet.
   *
   * Re-attempted on every sweep, because the directory is created by whichever
   * process registers the first run, which may well be later than this.
   */
  private watching = false;
  private watchFailureReported = false;

  private attachWatcher(): void {
    if (this.watcher || this.subscription || this.disposed || this.watching) return;
    this.watching = true;
    try {
      if (this.options.watch)
        this.watcher = this.options.watch(this.registry.workspacesDirectory(), () => this.scheduleSweep());
      else {
        this.subscription ??= this.registryObserver.subscribe(this.registry, () => this.scheduleSweep());
      }
      this.watchFailureReported = false;
    } catch (error) {
      // Sweeps still read the registry. Report once per outage, not on every retry.
      if (!this.watchFailureReported) {
        this.watchFailureReported = true;
        this.warn('[po-workflow] Registry watch unavailable; retrying on the next sweep.', error);
      }
    } finally {
      this.watching = false;
    }
  }

  /**
   * Coalesce a burst of notifications into one sweep.
   *
   * A job start records a progress event and a cursor update in quick
   * succession, and each one notifies.
   */
  private scheduleSweep(): void {
    if (this.disposed) return;
    if (this.notifications) {
      Queue.offerUnsafe(this.notifications, undefined);
    } else {
      this.notificationPending = true;
    }
  }

  private reconcileSafeEffect(): Effect.Effect<void> {
    return this.reconcileEffect(false).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          if (!this.disposed) {
            this.registry.runtime.workflowHost.writeStderr('Workflow observation failed: ' + String(error) + '\n');
          }
        }),
      ),
    );
  }

  /**
   * List, diff, emit.
   *
   * Serialised, because two overlapping sweeps would both read the same
   * progress events and report every transition twice. A sweep requested while
   * one is running is remembered and run once afterwards, so the change that
   * prompted it is never simply dropped.
   */
  private reconcileEffect(initial = false): Effect.Effect<void, WorkflowBoundaryFailure> {
    return Effect.suspend(() => {
      if (this.disposed) return Effect.void;
      if (this.reconciling) {
        this.sweepQueued = true;
        return Effect.void;
      }
      this.reconciling = true;
      const runLoop = (isInitial: boolean): Effect.Effect<void, WorkflowBoundaryFailure> =>
        Effect.suspend(() => {
          this.sweepQueued = false;
          return this.sweep(isInitial).pipe(
            Effect.andThen(Effect.suspend(() => (this.sweepQueued && !this.disposed ? runLoop(false) : Effect.void))),
          );
        });
      return runLoop(initial).pipe(
        Effect.catch((error) =>
          Effect.suspend(() => {
            if (this.disposed) return Effect.void;
            const cause = workflowBoundaryCause(error);
            if (
              isReloading(cause) ||
              (cause instanceof DOMException &&
                cause.name === 'AbortError' &&
                cause.message === 'Workflow generation retired.')
            ) {
              this.dispose();
              return Effect.void;
            }
            return Effect.fail(workflowBoundaryFailure(cause));
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            this.reconciling = false;
          }),
        ),
      );
    });
  }

  private sweep(initial: boolean): Effect.Effect<void, WorkflowBoundaryFailure> {
    return Effect.suspend(() =>
      (initial
        ? Clock.currentTimeMillis.pipe(
            Effect.tap((now) =>
              Effect.sync(() => {
                this.startedAt = now;
              }),
            ),
          )
        : Effect.void
      ).pipe(
        Effect.andThen(
          Effect.sync(() => {
            this.attachWatcher();
          }),
        ),
        // A temporarily unavailable store or notification source recovers on the next sweep.
        Effect.andThen(workflowPromise(() => this.registry.listRuns()).pipe(Effect.orElseSucceed(() => undefined))),
        Effect.flatMap((records) => {
          if (!records || this.disposed) return Effect.void;
          const subscription = this.subscription;
          const updateSubscription = subscription
            ? workflowPromise(() => subscription.update(records)).pipe(Effect.ignore)
            : Effect.void;
          return updateSubscription.pipe(
            Effect.andThen(
              Effect.suspend(() => {
                if (this.disposed) return Effect.void;
                const filter = this.options.recordFilter;
                const visible = filter ? records.filter((record) => filter(record)) : records;
                const live = new Set<string>();
                return Effect.forEach(
                  visible,
                  (record) =>
                    Effect.suspend(() => {
                      if (this.disposed) return Effect.void;
                      const identity = runIdentity(record);
                      live.add(identity);
                      // A stale run's process is gone, so it will never write a terminal
                      // record itself. Reporting it as finished is the only signal a host
                      // waiting on it will ever get.
                      const terminal = record.stage !== RUNNING_STAGE || record.stale === true;
                      let tracked = this.seen.get(identity);
                      if (tracked?.finished) return Effect.void;

                      if (!tracked) {
                        // The registry holds every run this machine ever completed, so a
                        // terminal record is only news when it finished on our watch. Without
                        // this, subscribing would replay the whole history, and every sweep
                        // after it would replay it again.
                        if (terminal && !this.#finishedWhileObserving(record)) return Effect.void;
                        tracked = { finished: false, record, cursor: {} };
                        this.seen.set(identity, tracked);
                        this.#emit('runStarted', { record, runKey: record.runKey, workspace: record.workspace });
                      }

                      const currentTracked = tracked;
                      // Read progress before reporting the finish, so a subscriber sees the
                      // step that failed before it is told the run failed.
                      if (this.disposed) return Effect.void;
                      return this.#drainProgress(currentTracked, record).pipe(
                        Effect.andThen(
                          Effect.sync(() => {
                            if (this.disposed) return;
                            if (JSON.stringify(currentTracked.record) !== JSON.stringify(record)) {
                              currentTracked.record = record;
                              this.#emit('runUpdated', {
                                record,
                                runKey: record.runKey,
                                workspace: record.workspace,
                              });
                            }
                            if (terminal) {
                              currentTracked.finished = true;
                              this.#emit('runFinished', {
                                record,
                                runKey: record.runKey,
                                workspace: record.workspace,
                                stage: record.effectiveStage ?? record.stage,
                                ...((record.effectiveOutcome ?? record.outcome)
                                  ? { outcome: record.effectiveOutcome ?? record.outcome }
                                  : {}),
                                ...(record.failedJob ? { failedJob: record.failedJob } : {}),
                                ...(record.errorMessage ? { errorMessage: record.errorMessage } : {}),
                              });
                            }
                          }),
                        ),
                      );
                    }),
                  { discard: true },
                ).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      // A run that was deleted outright, so no terminal record will
                      // ever arrive for it. Dropping it keeps a long session's memory bounded.
                      for (const identity of this.seen.keys()) {
                        if (!live.has(identity)) this.seen.delete(identity);
                      }
                    }),
                  ),
                );
              }),
            ),
          );
        }),
      ),
    );
  }

  /**
   * Whether a run this observer never saw running finished on its watch.
   *
   * The discriminator between a run that began and ended inside one sweep,
   * which is news, and one that finished last week, which is not. An
   * unparseable timestamp counts as history: replaying an old run is worse than
   * missing an odd one.
   */
  #finishedWhileObserving(record: WorkflowRunRecord): boolean {
    const finishedAt = Date.parse(record.finishedAt ?? record.startedAt);
    return Number.isFinite(finishedAt) && finishedAt >= this.startedAt;
  }

  /**
   * Report the transitions a run appended since the last sweep.
   *
   * A recovered run's progress includes its earlier generations, so a
   * subscriber sees the whole history of the run key whatever generation it is on.
   */
  #drainProgress(tracked: TrackedRun, record: WorkflowRunRecord): Effect.Effect<void, WorkflowBoundaryFailure> {
    return workflowPromise(() => this.registry.readProgressFrom(record.runId, tracked.cursor)).pipe(
      Effect.map((tail) => {
        tracked.cursor = tail.cursor;
        for (const event of tail.events) {
          const shared = {
            at: event.at,
            job: event.job,
            phase: workflowRunPhase(event.job),
            record,
            runKey: record.runKey,
            status: event.status,
            workspace: record.workspace,
            ...(event.reason ? { reason: event.reason } : {}),
          };
          if (event.type === 'step' && event.step) {
            this.#emit('step', { ...shared, step: event.step });
            continue;
          }
          this.#emit('job', {
            ...shared,
            ...(event.index === undefined ? {} : { index: event.index }),
            ...(event.total === undefined ? {} : { total: event.total }),
          });
        }
      }),
    );
  }

  /**
   * Deliver to subscribers, absorbing their failures.
   *
   * A subscriber that throws is a rendering bug in somebody else's extension,
   * and it must not stop the sweep or starve every other subscriber.
   */
  #emit<TName extends WorkflowRunObserverEventName>(name: TName, event: WorkflowRunObserverEventMap[TName]): void {
    const handlers = this.handlers.get(name);
    if (!handlers) return;
    // Snapshot subscribers: callbacks can change subscriptions while events are delivered.
    // oxlint-disable-next-line unicorn/no-useless-spread
    for (const handler of [...handlers]) {
      try {
        (handler as WorkflowRunObserverHandler<TName>)(event);
      } catch (error) {
        this.warn(`[po-workflow] Subscriber failed for ${name}; continuing delivery.`, error);
      }
    }
  }

  private warn(message: string, error: unknown): void {
    if (this.options.logger) {
      this.options.logger.warn(message, error);
      return;
    }
    const reason = error instanceof Error ? error.name : typeof error;
    void this.invocation.runExit(Effect.logWarning(message).pipe(Effect.annotateLogs({ reason })));
  }
}

/**
 * The identity a run keeps across stage moves.
 *
 * `runId` when the record carries one; runs predating it fall back to the pair
 * that is unique within a workspace.
 */
export function runIdentity(record: Pick<WorkflowRunRecord, 'runId' | 'runKey' | 'workspace'>): string {
  return record.runId ?? `${record.workspace}/${record.runKey}`;
}

export function WorkflowRunObserverLayer(
  registry: WorkflowRegistryService,
  options: WorkflowRunObserverOptions = {},
): Layer.Layer<WorkflowRunObserver> {
  return Layer.effect(
    WorkflowRunObserver,
    Effect.gen(function* () {
      const registryObserver = options.registryObserver ?? new WorkflowRegistryObserverService();
      const observer = new WorkflowRunObserverService(registry, { ...options, registryObserver });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          observer.dispose();
          if (!options.registryObserver) registryObserver.dispose();
        }),
      );
      return {
        observer,
        registryObserver: registryObserver as WorkflowRegistryObserverService,
      };
    }),
  );
}

export const WorkflowRunObserverLive = (
  options: WorkflowRunObserverOptions = {},
): Layer.Layer<WorkflowRunObserver, never, WorkflowRegistry> =>
  Layer.effect(
    WorkflowRunObserver,
    Effect.gen(function* () {
      const registry = yield* WorkflowRegistry;
      const registryObserver = options.registryObserver ?? new WorkflowRegistryObserverService();
      const observer = new WorkflowRunObserverService(registry, { ...options, registryObserver });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          observer.dispose();
          if (!options.registryObserver) registryObserver.dispose();
        }),
      );
      return {
        observer,
        registryObserver: registryObserver as WorkflowRegistryObserverService,
      };
    }),
  );
