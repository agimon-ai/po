import {
  Deferred,
  Duration,
  Effect,
  Exit,
  FiberHandle,
  FiberMap,
  FiberSet,
  Option,
  Ref,
  Scope,
  Semaphore,
} from 'effect';

import { type DiBoundaryFailure, DiRefusal } from '../../dataTypes/boundaryFailureErrors';

type DiCellError = DiBoundaryFailure | DiRefusal | Error;
import { diBoundaryFailure, runDiPromise } from '../../schemas/boundaryFailure';
import type { DiNodeState, DiSwapPolicy, DiUnresolvedRetirement } from '../../schemas/lifecycle';
import type { AtomicSnapshotCell, PreparedCellSwap } from '../../schemas/transaction';
import {
  DiProbation,
  type DiBuildRecipe,
  type DiProbationEvent,
  type DiProbationKey,
  type DiProbationOptions,
} from '../diProbation';
import type { DiTransactionCoordinator } from '../diTransaction';

export interface DiNodeOptions {
  readonly scopeId: string;
  readonly nodeKey: string;
  readonly timeoutMs: number;
  readonly report?: (issue: DiUnresolvedRetirement) => void;
  readonly now?: () => number;
  readonly probation?: DiProbationOptions;
}
export interface DiMountContext extends DiProbationKey {
  readonly incarnation: symbol;
  readonly signal: AbortSignal;
  /** Register before acquisition so interrupted and failed mounts also drain. */
  own(close: () => void | Promise<void>, timeoutMs?: number): void;
  /** Call after revalidation, immediately BEFORE admitting forward SQL. */
  admitForwardMigration(): void;
}
export type DiNodeMount<R, T> = (recipe: R, context: DiMountContext) => Promise<T>;
export interface DiNodeGeneration<R, T> extends DiProbationKey {
  readonly incarnation: symbol;
  readonly recipe: R;
  readonly value: T;
  readonly probation: DiProbation;
}
export interface DiPendingNode<R> {
  readonly pendingDesired: R;
  readonly missingContracts: readonly string[];
  readonly outcome: 'active_with_pending_replacement' | 'pending_initial';
}
export interface DiPreparedNode<R, T> {
  readonly candidate: DiNodeGeneration<R, T>;
  readonly swap: PreparedCellSwap;
  abort(): Promise<void>;
  afterCommit(): Promise<void>;
}
export interface DiSupervisionSnapshot {
  readonly activeTransition: boolean;
  readonly retiringCount: number;
  readonly backgroundCount: number;
  readonly disposed: boolean;
}
export interface DiClosureRollbackEntry<R extends DiBuildRecipe, T, M = unknown> {
  readonly cell: DiNodeCell<R, T, M>;
  readonly generationId: number;
  readonly incarnation?: symbol;
  readonly policy: DiSwapPolicy;
  readonly mount: DiNodeMount<R, T>;
}
export type DiClosureRollbackResult<R extends DiBuildRecipe, T> =
  | {
      readonly outcome: 'prepared';
      readonly stages: readonly DiPreparedNode<R, T>[];
    }
  | {
      readonly outcome: 'failed_lost';
      readonly failedNodeKey: string;
    };

interface RetirementStep {
  readonly close: () => void | Promise<void>;
  readonly timeoutMs: number;
}
interface Snapshot<R, T> {
  readonly active: DiNodeGeneration<R, T> | undefined;
  readonly epoch: number;
}
interface PreparedNodeEffects {
  readonly abortEffect: () => Effect.Effect<void, DiCellError>;
  readonly afterCommitEffect: () => Effect.Effect<void, DiCellError>;
}

function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const message =
    typeof reason === 'string' && reason.length > 0
      ? reason
      : reason instanceof Error && reason.message.length > 0
        ? reason.message
        : 'This operation was aborted';
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function isPromiseLike(value: unknown): value is PromiseLike<void> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'then' in value &&
    typeof (value as PromiseLike<void>).then === 'function'
  );
}

/** The caller joins swap to its publication transaction, then calls abort or afterCommit. */
export class DiNodeCell<R extends DiBuildRecipe, T, M = unknown> {
  readonly #slot: AtomicSnapshotCell<Snapshot<R, T>>;
  readonly #retireEffect = new WeakMap<DiNodeGeneration<R, T>, () => Effect.Effect<void>>();
  readonly #preparedEffects = new WeakMap<DiPreparedNode<R, T>, PreparedNodeEffects>();
  readonly #issues = new Set<DiUnresolvedRetirement>();
  readonly #quarantine = new Set<string>();
  readonly #retiring = new Set<Deferred.Deferred<void>>();
  readonly #aborting = new Set<Deferred.Deferred<void>>();
  readonly #retiringActive: Ref.Ref<number>;
  readonly #scope: Scope.Closeable;
  readonly #opSemaphore: Semaphore.Semaphore;
  readonly #transitionHandle: FiberHandle.FiberHandle<unknown, DiCellError>;
  readonly #retirementFibers: FiberSet.FiberSet<unknown, DiCellError>;
  readonly #backgroundFibers: FiberMap.FiberMap<string, unknown, DiCellError>;
  #controller: AbortController | undefined;
  #prepared: DiPreparedNode<R, T> | undefined;
  #pending: { readonly pendingDesired: R; readonly missingContracts: readonly string[] } | undefined;
  #confirmed: R | undefined;
  #barrier = false;
  #generation = 0;
  #disposed = false;
  #idle: DiNodeState = 'pending';

  constructor(
    private readonly coordinator: DiTransactionCoordinator<M>,
    private readonly options: DiNodeOptions,
  ) {
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0) throw new Error('Invalid retirement timeout');
    this.#slot = coordinator.factory.createCell({ epoch: 0, active: undefined });
    this.#retiringActive = Ref.makeUnsafe(0);
    this.#scope = Scope.makeUnsafe('sequential');
    this.#opSemaphore = Semaphore.makeUnsafe(1);
    this.#transitionHandle = Effect.runSync(
      Effect.provideService(FiberHandle.make<unknown, DiCellError>(), Scope.Scope, this.#scope),
    );
    this.#retirementFibers = Effect.runSync(
      Effect.provideService(FiberSet.make<unknown, DiCellError>(), Scope.Scope, this.#scope),
    );
    this.#backgroundFibers = Effect.runSync(
      Effect.provideService(FiberMap.make<string, unknown, DiCellError>(), Scope.Scope, this.#scope),
    );
  }

  get active() {
    return this.#slot.read().active;
  }

  get state(): DiNodeState {
    if (this.active) return 'active';
    if (this.#retiring.size || Ref.getUnsafe(this.#retiringActive) > 0) return 'retiring';
    if (this.#issues.size) return 'failed';
    if (this.#prepared) return 'mounting';
    return this.#idle;
  }

  get epoch() {
    return this.#slot.read().epoch;
  }

  get unresolved() {
    return [...this.#issues];
  }

  get pending() {
    return (
      this.#pending && {
        ...this.#pending,
        outcome: this.active ? ('active_with_pending_replacement' as const) : ('pending_initial' as const),
      }
    );
  }

  get lastConfirmedRecipe() {
    return this.active?.probation.status === 'confirmed' ? this.active.recipe : this.#confirmed;
  }

  get lineageForwardMigrationBarrier() {
    return this.#barrier && this.active?.probation.status !== 'confirmed';
  }

  get supervisionStatus(): DiSupervisionSnapshot {
    return {
      activeTransition: Option.isSome(FiberHandle.getUnsafe(this.#transitionHandle)),
      retiringCount: Effect.runSync(FiberSet.size(this.#retirementFibers)),
      backgroundCount: Effect.runSync(FiberMap.size(this.#backgroundFibers)),
      disposed: this.#disposed,
    };
  }

  isQuarantined(identity: string) {
    return this.#quarantine.has(identity);
  }

  /** Run a keyed background probe or supervision fiber owned by this cell's scope. */
  runBackgroundEffect<A, E>(key: string, effect: Effect.Effect<A, E>): Effect.Effect<void> {
    if (this.#disposed) return Effect.void;
    return FiberMap.run(this.#backgroundFibers, key, Effect.mapError(effect, diBoundaryFailure)).pipe(Effect.asVoid);
  }

  /** Stop and interrupt a keyed background probe or supervision fiber. */
  stopBackgroundEffect(key: string): Effect.Effect<void> {
    return FiberMap.remove(this.#backgroundFibers, key);
  }

  /** Close the cell's supervision scope, interrupting owned fibers and marking it retired. */
  disposeEffect(): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.#disposed) return Effect.void;
      this.#disposed = true;
      this.#controller?.abort(makeAbortError('Node cell disposed'));
      this.#idle = 'retired';
      return Scope.close(this.#scope, Exit.void);
    });
  }

  dispose(): Promise<void> {
    return runDiPromise(this.disposeEffect());
  }

  record(key: DiProbationKey, kind: DiProbationEvent) {
    const watch = this.active?.probation;
    if (!watch) return 'ignored';
    const result = watch.record(key, kind, this.#now());
    if (result === 'confirmed') {
      this.#confirmed = this.active?.recipe;
      this.#barrier = false;
    }
    if (result === 'tripped') {
      const identity = watch.recipe.effectiveBuildIdentity;
      this.#quarantine.add(identity);
      // Fence an extracted swap too, without invalidating a different replacement build.
      const staged = this.#prepared?.candidate;
      if (staged && staged !== this.active && staged.recipe.effectiveBuildIdentity === identity)
        this.#replace({ ...this.#slot.read() });
      if (this.#quarantine.size > 1024) this.#quarantine.delete(this.#quarantine.values().next().value!);
    }
    return result;
  }

  #now() {
    return this.options.now?.() ?? Date.now();
  }

  #replace(next: Snapshot<R, T>) {
    const tx = this.coordinator.begin();
    tx.prepareCommit([this.coordinator.factory.createSwap(this.#slot, this.#slot.read(), next)]);
    if (!tx.commit()) throw new Error('Stale node');
  }

  #assertRollbackTarget(generationId: number, incarnation?: symbol) {
    const active = this.active;
    if (
      active?.generationId !== generationId ||
      active.probation.status === 'confirmed' ||
      (incarnation !== undefined && active.incarnation !== incarnation)
    ) {
      throw new Error('Stale rollback');
    }
  }

  #awaitDeferredSet(set: Set<Deferred.Deferred<void>>): Effect.Effect<void> {
    return Effect.whileLoop({
      while: () => set.size > 0,
      body: () =>
        Effect.forEach([...set], Deferred.await, {
          concurrency: 'unbounded',
          discard: true,
        }),
      step: () => undefined,
    });
  }

  // Do not retain the staging closure (and through it, the previous generation).
  #closer(generationId: number, steps: RetirementStep[]): () => Effect.Effect<void> {
    let closing: Deferred.Deferred<void> | undefined;
    return () =>
      Effect.suspend(() => {
        if (closing) return Deferred.await(closing);
        const done = Deferred.makeUnsafe<void>();
        closing = done;
        this.#retiring.add(done);
        return this.#closeEffect(generationId, steps).pipe(
          Effect.ensuring(
            Deferred.succeed(done, undefined).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  this.#retiring.delete(done);
                }),
              ),
            ),
          ),
        );
      });
  }

  #closeEffect(generationId: number, steps: RetirementStep[]): Effect.Effect<void> {
    return Effect.acquireUseRelease(
      Ref.update(this.#retiringActive, (count) => count + 1),
      () =>
        Effect.gen({ self: this }, function* () {
          while (steps.length) {
            const { close, timeoutMs } = steps.pop()!;
            const issue: DiUnresolvedRetirement = { generationId, nodeKey: this.options.nodeKey, reason: 'timeout' };
            const settled = yield* Deferred.make<boolean>();
            const closeTask = Effect.try({
              try: () => {
                const result = close();
                return isPromiseLike(result)
                  ? Effect.tryPromise({
                      try: () => Promise.resolve(result),
                      catch: diBoundaryFailure,
                    })
                  : Effect.void;
              },
              catch: diBoundaryFailure,
            }).pipe(
              Effect.flatten,
              Effect.matchEffect({
                onFailure: () =>
                  Effect.sync(() => {
                    (issue as { reason: string }).reason = 'failed';
                  }).pipe(Effect.andThen(Deferred.succeed(settled, false)), Effect.asVoid),
                onSuccess: () =>
                  Effect.sync(() => {
                    this.#issues.delete(issue);
                  }).pipe(Effect.andThen(Deferred.succeed(settled, true)), Effect.asVoid),
              }),
            );
            yield* FiberSet.run(this.#retirementFibers, closeTask);
            const ok = yield* Effect.raceFirst(
              Deferred.await(settled),
              Effect.sleep(Duration.millis(timeoutMs)).pipe(Effect.as(false)),
            );
            if (!ok) {
              this.#issues.add(issue);
              try {
                this.options.report?.(issue);
              } catch {
                /* Diagnostics cannot skip later cleanups. */
              }
            }
          }
        }),
      () => Ref.update(this.#retiringActive, (count) => count - 1),
    );
  }

  // Change the revision synchronously: even an already extracted swap cannot commit after supersession.
  // Serialize transitions with Semaphore permits while aborting superseded operations immediately.
  #runEffect<A>(work: (signal: AbortSignal) => Effect.Effect<A, DiCellError>): Effect.Effect<A, DiCellError> {
    return Effect.suspend(() => {
      if (this.#disposed) return Effect.fail(makeAbortError('Node cell disposed'));
      this.#replace({ epoch: this.epoch + 1, active: this.active });
      const previous = this.#controller;
      const controller = new AbortController();
      this.#controller = controller;
      const abortPrevious = () => {
        previous?.abort(makeAbortError('Operation superseded'));
      };
      const task = this.#opSemaphore.withPermit(
        Effect.gen({ self: this }, function* () {
          if (controller.signal.aborted) {
            return yield* Effect.fail(makeAbortError(controller.signal.reason));
          }
          const prior = this.#prepared;
          if (prior) {
            const hooks = this.#preparedEffects.get(prior);
            if (hooks) {
              yield* prior.candidate === this.active ? hooks.afterCommitEffect() : hooks.abortEffect();
            } else {
              yield* Effect.tryPromise({
                try: () => (prior.candidate === this.active ? prior.afterCommit() : prior.abort()),
                catch: diBoundaryFailure,
              });
            }
          }
          if (controller.signal.aborted) {
            return yield* Effect.fail(makeAbortError(controller.signal.reason));
          }
          return yield* work(controller.signal).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (this.#controller === controller) this.#controller = undefined;
              }),
            ),
          );
        }),
      );
      abortPrevious();
      return task;
    });
  }

  deferEffect(
    recipe: R,
    missingContracts: readonly string[],
  ): Effect.Effect<DiPendingNode<R> | undefined, DiCellError> {
    return this.#runEffect(() =>
      Effect.sync(() => {
        this.#idle = 'pending';
        this.#pending = { pendingDesired: recipe, missingContracts: [...missingContracts] };
        return this.pending;
      }),
    );
  }

  defer(recipe: R, missingContracts: readonly string[]) {
    return runDiPromise(this.deferEffect(recipe, missingContracts));
  }

  #stopInlineEffect(signal: AbortSignal): Effect.Effect<void, DiCellError> {
    return Effect.gen({ self: this }, function* () {
      const active = this.active;
      yield* this.#awaitDeferredSet(this.#retiring);
      if (signal.aborted) return yield* Effect.fail(makeAbortError(signal.reason));
      if (!active) return;
      this.#confirmed = this.lastConfirmedRecipe;
      this.#barrier = this.lineageForwardMigrationBarrier;
      this.#replace({ epoch: this.epoch, active: undefined });
      const retireEff = this.#retireEffect.get(active);
      if (retireEff) {
        yield* retireEff();
      }
    });
  }

  stopEffect(): Effect.Effect<void, DiCellError> {
    return this.#runEffect((signal) =>
      Effect.gen({ self: this }, function* () {
        this.#pending = undefined;
        yield* this.#stopInlineEffect(signal);
        this.#idle = 'retired';
      }),
    );
  }

  stop() {
    return runDiPromise(this.stopEffect());
  }

  prepareRollbackEffect(
    generationId: number,
    policy: DiSwapPolicy,
    mount: DiNodeMount<R, T>,
    incarnation?: symbol,
  ): Effect.Effect<DiPreparedNode<R, T> | { readonly outcome: 'failed_lost'; readonly previous: 'lost' }, DiCellError> {
    return Effect.suspend(() => {
      try {
        this.#assertRollbackTarget(generationId, incarnation);
      } catch (error) {
        return Effect.fail(diBoundaryFailure(error));
      }
      return this.prepareRestoreEffect(policy, mount);
    });
  }

  prepareRollback(generationId: number, policy: DiSwapPolicy, mount: DiNodeMount<R, T>, incarnation?: symbol) {
    this.#assertRollbackTarget(generationId, incarnation);
    return this.prepareRestore(policy, mount);
  }

  prepareRestoreEffect(
    policy: DiSwapPolicy,
    mount: DiNodeMount<R, T>,
  ): Effect.Effect<DiPreparedNode<R, T> | { readonly outcome: 'failed_lost'; readonly previous: 'lost' }, DiCellError> {
    return Effect.gen({ self: this }, function* () {
      const recipe = this.lastConfirmedRecipe;
      if (
        !recipe ||
        this.isQuarantined(recipe.effectiveBuildIdentity) ||
        this.lineageForwardMigrationBarrier ||
        this.#issues.size
      ) {
        yield* this.stopEffect();
        return { outcome: 'failed_lost', previous: 'lost' } as const;
      }
      return yield* this.prepareEffect(recipe, policy, mount, true);
    });
  }

  prepareRestore(policy: DiSwapPolicy, mount: DiNodeMount<R, T>) {
    return runDiPromise(this.prepareRestoreEffect(policy, mount));
  }

  /**
   * Prepare rollback for an entire affected dependency closure from last-confirmed recipes.
   * Fences every entry against newer committed generations before preparing any replacement.
   * If any node cannot be restored, all prepared stages in this batch are aborted.
   */
  static prepareClosureRollbackEffect<R extends DiBuildRecipe, T, M = unknown>(
    entries: readonly DiClosureRollbackEntry<R, T, M>[],
  ): Effect.Effect<DiClosureRollbackResult<R, T>, DiCellError> {
    return Effect.gen(function* () {
      for (const entry of entries) {
        try {
          entry.cell.#assertRollbackTarget(entry.generationId, entry.incarnation);
        } catch (error) {
          return yield* Effect.fail(diBoundaryFailure(error));
        }
      }
      const stages: DiPreparedNode<R, T>[] = [];
      for (const entry of entries) {
        const prepared = yield* entry.cell.prepareRestoreEffect(entry.policy, entry.mount);
        if (!('swap' in prepared)) {
          yield* Effect.forEach(
            stages.map((stage, index) => {
              const hooks = entries[index]!.cell.#preparedEffects.get(stage);
              return hooks
                ? hooks.abortEffect()
                : Effect.tryPromise({ try: () => stage.abort(), catch: diBoundaryFailure });
            }),
            (abortStage) => Effect.exit(abortStage),
            { concurrency: 'unbounded', discard: true },
          );
          return { outcome: 'failed_lost' as const, failedNodeKey: entry.cell.options.nodeKey };
        }
        stages.push(prepared);
      }
      return { outcome: 'prepared' as const, stages };
    });
  }

  static prepareClosureRollback<R extends DiBuildRecipe, T, M = unknown>(
    entries: readonly DiClosureRollbackEntry<R, T, M>[],
  ): Promise<DiClosureRollbackResult<R, T>> {
    return runDiPromise(DiNodeCell.prepareClosureRollbackEffect(entries));
  }

  prepareEffect(
    recipe: R,
    policy: DiSwapPolicy,
    mount: DiNodeMount<R, T>,
    confirmed = false,
  ): Effect.Effect<DiPreparedNode<R, T>, DiCellError> {
    return this.#runEffect((signal) =>
      Effect.gen({ self: this }, function* () {
        if (this.isQuarantined(recipe.effectiveBuildIdentity)) {
          return yield* Effect.fail(new DiRefusal({ message: 'Quarantined build' }));
        }
        this.#pending = undefined;
        if (this.active) this.record(this.active, 'tick');
        if (policy === 'stop-first') {
          yield* this.#stopInlineEffect(signal);
        } else if (this.#aborting.size) {
          // Overlap can coexist with draining live leases, but not an abandoned mount's teardown.
          yield* this.#awaitDeferredSet(this.#aborting);
        }
        if (signal.aborted) return yield* Effect.fail(makeAbortError(signal.reason));
        if (this.#issues.size) return yield* Effect.fail(new DiRefusal({ message: 'Unresolved retirement' }));
        const expected = this.#slot.read();
        const generationId = ++this.#generation;
        const incarnation = Symbol(`po-di:${this.options.scopeId}:${this.options.nodeKey}:${generationId}`);
        const key: DiProbationKey = {
          scopeId: this.options.scopeId,
          nodeKey: this.options.nodeKey,
          generationId,
          incarnation,
        };
        const steps: RetirementStep[] = [];
        const closeEffect = this.#closer(generationId, steps);
        this.#idle = 'mounting';
        const retirementTimeout = this.options.timeoutMs;
        let mounting = true;
        const mountContext: DiMountContext = {
          ...key,
          incarnation,
          signal,
          own: (step, timeoutMs = retirementTimeout) => {
            if (!mounting) throw new DiRefusal({ message: 'Mount finished' });
            if (!Number.isFinite(timeoutMs) || timeoutMs < 0)
              throw new DiRefusal({ message: 'Invalid retirement timeout' });
            steps.push({ close: step, timeoutMs });
          },
          admitForwardMigration: () => {
            if (signal.aborted) throw makeAbortError(signal.reason);
            if (!mounting || policy !== 'stop-first')
              throw new DiRefusal({ message: 'Forward migration requires stop-first' });
            this.#barrier = true;
          },
        };
        return yield* Effect.tryPromise({
          try: () => mount(recipe, mountContext),
          catch: diBoundaryFailure,
        }).pipe(
          Effect.flatMap((value) =>
            Effect.suspend(() => {
              if (signal.aborted) return Effect.fail(makeAbortError(signal.reason));
              if (this.isQuarantined(recipe.effectiveBuildIdentity))
                return Effect.fail(new DiRefusal({ message: 'Quarantined build' }));
              const probation = new DiProbation(key, recipe, undefined, this.options.probation);
              if (confirmed && !this.#barrier) probation.confirm();
              const candidate: DiNodeGeneration<R, T> = { ...key, incarnation, recipe, value, probation };
              this.#retireEffect.set(candidate, closeEffect);
              const swap = this.coordinator.factory.createSwap(this.#slot, expected, {
                ...expected,
                active: candidate,
              });
              const abortEffect = (): Effect.Effect<void, DiCellError> =>
                Effect.suspend(() => {
                  if (this.active === candidate) return Effect.fail(new DiRefusal({ message: 'Already committed' }));
                  if (this.#prepared === prepared) {
                    this.#replace({ ...this.#slot.read() });
                    this.#prepared = undefined;
                    this.#idle = 'pending';
                  }
                  const done = Deferred.makeUnsafe<void>();
                  this.#aborting.add(done);
                  return closeEffect().pipe(
                    Effect.ensuring(
                      Deferred.succeed(done, undefined).pipe(
                        Effect.andThen(
                          Effect.sync(() => {
                            this.#aborting.delete(done);
                          }),
                        ),
                      ),
                    ),
                  );
                });
              const afterCommitEffect = (): Effect.Effect<void, DiCellError> =>
                Effect.suspend(() => {
                  if (this.#prepared !== prepared) return Effect.void;
                  if (this.active !== candidate) return Effect.fail(new DiRefusal({ message: 'Not committed' }));
                  this.#prepared = undefined;
                  // Do NOT start probation on commit: probation starts only on qualifying execution evidence.
                  if (expected.active) {
                    const retirePrevious = this.#retireEffect.get(expected.active);
                    if (retirePrevious) return retirePrevious();
                  }
                  return Effect.void;
                });
              const prepared: DiPreparedNode<R, T> = {
                candidate,
                swap,
                abort: () => runDiPromise(abortEffect()),
                afterCommit: () => runDiPromise(afterCommitEffect()),
              };
              this.#preparedEffects.set(prepared, { abortEffect, afterCommitEffect });
              this.#confirmed = this.lastConfirmedRecipe;
              this.#barrier = this.lineageForwardMigrationBarrier;
              this.#prepared = prepared;
              return Effect.succeed(prepared);
            }),
          ),
          Effect.catch((error) =>
            Effect.gen({ self: this }, function* () {
              this.#idle = 'failed';
              mounting = false;
              yield* closeEffect();
              return yield* Effect.fail(error);
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              mounting = false;
            }),
          ),
        );
      }),
    );
  }

  prepare(recipe: R, policy: DiSwapPolicy, mount: DiNodeMount<R, T>, confirmed = false): Promise<DiPreparedNode<R, T>> {
    return runDiPromise(this.prepareEffect(recipe, policy, mount, confirmed));
  }
}
