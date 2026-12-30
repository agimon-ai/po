/**
 * One live plugin generation, swapped without losing the last good one.
 *
 * DESIGN PATTERNS:
 * - Two-phase swap: build the candidate in a forked scope, publish it, then retire the old generation.
 *   A failed candidate closes only its own scope, so the running generation never noticed.
 * - `exclusive: true` is for plugins that cannot overlap (a port, a lock, a forward migration): the old
 *   generation stops first, and a failed candidate restores the previous recipe. A per-swap `beforeAcquire`
 *   step (a migration) runs inside that window, so its failure restores the previous recipe too.
 * - Callers hold a lease for the length of a tool round; retiring waits for leases before closing, so
 *   an in-flight round finishes on the generation it started on.
 * - `asyncRetire: true` drains the old generation on a cell-owned task after the swap commits, so the next
 *   swap or a rollback never waits behind a slow call. The fiber is tracked and awaited when the cell stops.
 * - `requireConfirm: true` keeps a candidate on probation: `rollback()` returns to the last confirmed build
 *   and never remounts the faulty one; `confirm()` graduates the current build.
 * - Every drain is bounded. A finalizer that never returns is left running detached and reported as
 *   `PluginShutdownTimeoutError` instead of blocking the next reload; one that fails is reported as
 *   `failed`, never as drained. A failed candidate's own scope closes under the same bound.
 *
 * AVOID:
 * - Interrupting a retiring generation's in-flight work before its drain bound.
 * - Two swaps at once: one permit serialises them per cell.
 */

import {
  DI_DEFAULT_PROBATION,
  DiNodeCell,
  type DiMountContext,
  type DiNodeMount,
  type DiPreparedNode,
} from '@agimon-ai/po-di/lifecycle';
import { DiTransactionCoordinator } from '@agimon-ai/po-di/transaction';
import { type Cause, Deferred, Effect, Exit, Fiber, Option, Scope, Semaphore } from 'effect';

import { PluginMountError, PluginShutdownTimeoutError, ServiceUnavailableError } from '../dataTypes/effectErrors';

export const PLUGIN_DRAIN_TIMEOUT_MS = 5_000;
/** Bound on waiting for leases while a stop-first swap holds the scope's queue. */
export const PLUGIN_STOP_FIRST_LEASE_DRAIN_TIMEOUT_MS = 5_000;

export interface PoPluginCellOptions {
  readonly id: string;
  /** Stop the old generation before building the next one, for every swap. */
  readonly exclusive?: boolean;
  /** Bound for closing a retired generation's scope (hung finalizers); also the default lease bound. */
  readonly drainTimeoutMs?: number;
  /** Bound for waiting on leases during a two-phase retirement; defaults to `drainTimeoutMs`. */
  readonly leaseDrainTimeoutMs?: number;
  /** Bound for waiting on leases during a stop-first swap, which holds the swap permit meanwhile. */
  readonly stopFirstLeaseDrainTimeoutMs?: number;
  /** Retire the previous generation on a cell-owned task after a two-phase swap commits. */
  readonly asyncRetire?: boolean;
  /** Keep each new build on probation until `confirm()`; `rollback()` returns to the last confirmed build. */
  readonly requireConfirm?: boolean;
  /** Optional shared transaction coordinator owned by the enclosing scope tree. */
  readonly coordinator?: DiTransactionCoordinator<unknown>;
}

/** Per-swap overrides. */
export interface PoPluginSwapOptions {
  /** Stop the old generation first for this swap only (an exclusive root, a forward migration). */
  readonly exclusive?: boolean;
  /**
   * Runs after the old generation retired and before the candidate builds, only on a stop-first swap. A failure
   * restores the previous recipe, exactly like a failed build.
   */
  readonly beforeAcquire?: Effect.Effect<void, unknown>;
}

export type PoDrainResult =
  | { readonly kind: 'drained'; readonly generation: number }
  | { readonly kind: 'failed'; readonly generation: number; readonly cause: Cause.Cause<unknown> }
  | { readonly kind: 'timeout'; readonly generation: number; readonly error: PluginShutdownTimeoutError };

export interface PoSwapResult {
  readonly generation: number;
  /** How the previous generation ended; undefined for the first one or while it retires asynchronously. */
  readonly drained: PoDrainResult | undefined;
  /** The previous generation still drains on the cell's task (`asyncRetire`). */
  readonly retiring?: true;
}

export interface PoPluginCell<TValue, TError> {
  /** Builds a generation from `build` and makes it current. */
  swap(
    build: Effect.Effect<TValue, TError, Scope.Scope>,
    options?: PoPluginSwapOptions,
  ): Effect.Effect<PoSwapResult, PluginMountError>;
  /** Rebuilds the last generation that started successfully. */
  restore(): Effect.Effect<PoSwapResult, PluginMountError>;
  /** Graduates the current build: later rollbacks return to it. */
  readonly confirm: Effect.Effect<void>;
  /**
   * Swaps back to the last confirmed build without rebuilding the current (faulty) one. Fails when nothing was
   * ever confirmed or the current build is the confirmed one.
   */
  rollback(options?: PoPluginSwapOptions): Effect.Effect<PoSwapResult, PluginMountError>;
  /** The current value, held until the calling scope closes even if a swap retires it meanwhile. */
  readonly lease: Effect.Effect<TValue, ServiceUnavailableError, Scope.Scope>;
  readonly current: Effect.Effect<Option.Option<TValue>>;
  readonly generation: Effect.Effect<number>;
  /** Live leases on the current generation. */
  readonly leases: Effect.Effect<number>;
  /** Whether the current build is still on probation (`requireConfirm`). */
  readonly probation: Effect.Effect<boolean>;
  /** Retires the current generation and waits for every asynchronous retirement; the cell can be swapped again. */
  readonly stop: Effect.Effect<PoDrainResult | undefined>;
}

interface Generation<TValue> {
  readonly number: number;
  readonly value: TValue;
  readonly scope: Scope.Closeable;
  leaseBound: number;
  drained?: PoDrainResult;
  leases: number;
  retired: boolean;
  readonly idle: Deferred.Deferred<void>;
}

export function makePluginCell<TValue, TError>(
  options: PoPluginCellOptions,
): Effect.Effect<PoPluginCell<TValue, TError>, never, Scope.Scope> {
  const timeoutMs = options.drainTimeoutMs ?? PLUGIN_DRAIN_TIMEOUT_MS;
  const leaseTimeoutMs = options.leaseDrainTimeoutMs ?? timeoutMs;
  const stopFirstLeaseTimeoutMs = options.stopFirstLeaseDrainTimeoutMs ?? PLUGIN_STOP_FIRST_LEASE_DRAIN_TIMEOUT_MS;
  return Effect.gen(function* () {
    // Generations are children of the owner's scope, so closing the owner closes the live one.
    const parent = yield* Scope.Scope;
    const lock = yield* Semaphore.make(1);
    type Recipe = { effectiveBuildIdentity: string; build: Effect.Effect<TValue, TError, Scope.Scope> };
    const coordinator = options.coordinator ?? new DiTransactionCoordinator(() => false);
    const node = new DiNodeCell<Recipe, Generation<TValue>>(coordinator, {
      scopeId: options.id,
      nodeKey: options.id,
      timeoutMs,
      // The public cell graduates only on explicit confirmation, never on a timer.
      probation: { ...DI_DEFAULT_PROBATION, windowMs: Infinity },
    });
    const current = Effect.sync(() => node.active?.value);
    let lastGood: Recipe | undefined;
    let counter = 0;

    /** Closes `scope` detached and waits at most the drain bound; None when it did not finish in time. */
    const closeBounded = (scope: Scope.Closeable, exit: Exit.Exit<unknown, unknown>) =>
      Effect.flatMap(Effect.forkDetach(Scope.close(scope, exit)), (closing) =>
        Effect.timeoutOption(Fiber.await(closing), timeoutMs),
      );

    const acquire = (build: Effect.Effect<TValue, TError, Scope.Scope>, exclusiveMount?: DiMountContext) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const scope = yield* Scope.fork(parent);
          const exit = yield* Effect.exit(restore(Effect.provideService(build, Scope.Scope, scope)));
          if (Exit.isFailure(exit)) {
            if (exclusiveMount) {
              // A failed exclusive candidate can still hold a lock. Fence restoration until physical close.
              const run = Effect.runPromiseWith(yield* Effect.context<never>());
              exclusiveMount.own(() => run(Scope.close(scope, exit)));
              return yield* new PluginMountError({ pluginId: options.id, cause: exit.cause });
            }
            // A hung finalizer in the half-built candidate must not hold the swap permit forever; how its
            // cleanup ended is logged, while the build failure stays the reported cause.
            const closed = yield* closeBounded(scope, exit);
            if (Option.isNone(closed))
              yield* Effect.logWarning(
                `${options.id} failed candidate cleanup timed out after ${String(timeoutMs)} ms`,
              );
            else if (Exit.isFailure(closed.value))
              yield* Effect.logWarning(`${options.id} failed candidate cleanup failed`, closed.value.cause);
            return yield* Effect.fail(new PluginMountError({ pluginId: options.id, cause: exit.cause }));
          }
          const idle = yield* Deferred.make<void>();
          const generation: Generation<TValue> = {
            number: ++counter,
            value: exit.value,
            scope,
            leaseBound: leaseTimeoutMs,
            leases: 0,
            retired: false,
            idle,
          };
          return generation;
        }),
      );

    const timedOut = (generation: Generation<TValue>): PoDrainResult => ({
      kind: 'timeout',
      generation: generation.number,
      error: new PluginShutdownTimeoutError({ pluginId: options.id, timeoutMs }),
    });

    // Register in reverse order. The node must observe physical close, not a timeout wrapper,
    // so a hung finalizer fences exclusive acquisition until it really settles.
    const ownGeneration = (
      context: DiMountContext,
      generation: Generation<TValue>,
      run: <A>(effect: Effect.Effect<A>) => Promise<A>,
    ) => {
      context.own(async () => {
        const closed = await run(Effect.exit(Scope.close(generation.scope, Exit.void)));
        if (Exit.isFailure(closed)) {
          generation.drained = { kind: 'failed', generation: generation.number, cause: closed.cause };
          throw closed.cause;
        }
        generation.drained ??= { kind: 'drained', generation: generation.number };
      });
      context.own(
        async () => {
          generation.retired = true;
          if (!generation.leases) return;
          const settled = await run(Effect.timeoutOption(Deferred.await(generation.idle), generation.leaseBound));
          if (Option.isNone(settled)) generation.drained = timedOut(generation);
        },
        Math.max(leaseTimeoutMs, stopFirstLeaseTimeoutMs) + timeoutMs,
      );
    };

    const mountError = (cause: unknown) =>
      cause instanceof PluginMountError ? cause : new PluginMountError({ pluginId: options.id, cause });

    const publish = (recipe: Recipe, swapOptions?: PoPluginSwapOptions, rollingBack = false) =>
      Effect.gen(function* () {
        const services = yield* Effect.context<never>();
        const run = Effect.runPromiseWith(services);
        const previous = node.active;
        const exclusive = options.exclusive === true || swapOptions?.exclusive === true;
        const policy = exclusive ? 'stop-first' : 'overlap';
        if (previous && exclusive) previous.value.leaseBound = stopFirstLeaseTimeoutMs;
        return yield* Effect.tryPromise({
          try: async (signal): Promise<PoSwapResult> => {
            const mount: DiNodeMount<Recipe, Generation<TValue>> = async (target, context) => {
              const before = (exclusive && target === recipe ? swapOptions?.beforeAcquire : undefined) as unknown as
                | Effect.Effect<void, PluginMountError>
                | undefined;
              const candidate = acquire(target.build, exclusive ? context : undefined);
              const program = before ? Effect.andThen(Effect.mapError(before, mountError), candidate) : candidate;
              const generation = await run(program, { signal });
              ownGeneration(context, generation, run);
              signal.throwIfAborted();
              return generation;
            };
            const prepare = () =>
              rollingBack && previous
                ? node.prepareRollback(previous.generationId, policy, mount)
                : node.prepare(
                    recipe,
                    policy,
                    mount,
                    options.requireConfirm !== true || recipe === node.lastConfirmedRecipe,
                  );
            const prepared = await prepare().catch(async (error: unknown) => {
              if (exclusive && previous && !rollingBack && !signal.aborted && node.lastConfirmedRecipe) {
                try {
                  const restored = await node.prepareRestore(policy, mount);
                  if ('candidate' in restored) {
                    await commit(restored);
                    lastGood = restored.candidate.recipe;
                  }
                } catch (restoreError) {
                  throw mountError({ build: mountError(error).cause, restore: mountError(restoreError).cause });
                }
              }
              throw error;
            });
            if (!('candidate' in prepared)) throw mountError('no confirmed build to restore');
            if (signal.aborted) {
              await prepared.abort();
              signal.throwIfAborted();
            }
            const retiring = previous !== undefined && !exclusive && options.asyncRetire === true;
            await commit(prepared, retiring);
            lastGood = prepared.candidate.recipe;
            return {
              generation: prepared.candidate.value.number,
              drained: retiring || !previous ? undefined : (previous.value.drained ?? timedOut(previous.value)),
              ...(retiring ? { retiring: true } : {}),
            };
          },
          catch: mountError,
        });
      });

    const commit = async (prepared: DiPreparedNode<Recipe, Generation<TValue>>, background = false) => {
      const tx = coordinator.begin();
      try {
        tx.prepareCommit([prepared.swap]);
        if (!tx.commit()) throw mountError('stale generation');
      } catch (error) {
        await prepared.abort();
        throw error;
      }
      const draining = prepared.afterCommit();
      if (!background) await draining;
    };
    const serial = Semaphore.withPermits(lock, 1);
    return {
      swap: (build, swapOptions) =>
        serial(Effect.suspend(() => publish({ build, effectiveBuildIdentity: String(node.epoch + 1) }, swapOptions))),
      restore: () =>
        serial(
          Effect.suspend(() =>
            lastGood ? publish(lastGood) : Effect.fail(mountError('no generation has started yet')),
          ),
        ),
      confirm: Effect.sync(() => node.active?.probation.confirm()),
      rollback: (swapOptions) =>
        serial(
          Effect.suspend(() => {
            const target = node.lastConfirmedRecipe;
            if (!target) return Effect.fail(mountError('no confirmed build to restore'));
            if (node.active?.recipe === target) return Effect.fail(mountError('the current build is confirmed'));
            return publish(target, swapOptions, true);
          }),
        ),
      lease: Effect.acquireRelease(
        Effect.flatMap(current, (generation) => {
          if (generation === undefined) {
            return Effect.fail(new ServiceUnavailableError({ serviceId: options.id, reason: 'no live generation' }));
          }
          generation.leases += 1;
          return Effect.succeed(generation);
        }),
        (generation) =>
          Effect.suspend(() => {
            generation.leases -= 1;
            return generation.retired && generation.leases === 0
              ? Deferred.succeed(generation.idle, undefined)
              : Effect.void;
          }),
      ).pipe(Effect.map((generation) => generation.value)),
      current: Effect.map(current, (generation) => Option.fromNullishOr(generation?.value)),
      generation: Effect.map(current, (generation) => generation?.number ?? 0),
      leases: Effect.map(current, (generation) => generation?.leases ?? 0),
      probation: Effect.sync(() => node.active?.probation.status === 'watching'),
      stop: serial(
        Effect.promise(async () => {
          const previous = node.active;
          await node.stop();
          return previous ? (previous.value.drained ?? timedOut(previous.value)) : undefined;
        }),
      ),
    };
  });
}
