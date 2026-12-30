import { Cause, Deferred, Effect, Exit, Option, TxHashMap, TxRef, type Context } from 'effect';

import type { DiBoundaryFailure } from '../../dataTypes/boundaryFailureErrors';
import { diBoundaryCause, diBoundaryFailure, runDiPromise } from '../../schemas/boundaryFailure';
import type {
  DiBindingVersion,
  DiBuildIdentity,
  DiGenerationId,
  DiModuleToken,
  DiNodeKey,
  DiScopeId,
} from '../../schemas/identity';

export interface DiBuild {
  readonly effectiveBuildIdentity: DiBuildIdentity;
  readonly moduleInstanceToken: DiModuleToken;
}
export interface DiHeldKey {
  readonly ownerScopeId: DiScopeId;
  readonly nodeKey: DiNodeKey;
  readonly ownerGenerationId: DiGenerationId;
  /** Optional opaque incarnation token distinguishing re-created generations with identical numeric IDs. */
  readonly ownerIncarnation?: symbol;
}
export interface DiLayerMetadata extends DiHeldKey, DiBuild {
  readonly dependencyFingerprint: string;
  readonly authorityKey: string;
  readonly coveredLevels: readonly string[];
  readonly stopFirst: boolean;
}
export interface DiHeldContextEntry extends DiLayerMetadata {
  readonly context: Context.Context<never>;
  readonly state: 'provisional' | 'committed' | 'retiring';
  readonly structuralLeaseHolders: ReadonlyMap<symbol, string>;
  readonly activeLeaseCount: number;
}
export interface DiResourceOwner extends DiBuild {
  readonly pluginPackageName: string;
  readonly scopeId: DiScopeId;
  readonly authorityKey?: string;
  readonly signal?: AbortSignal;
  /** Optional generation-incarnation fence checked at both acquisition start and completion. */
  readonly isCurrent?: () => boolean;
}
export interface DiResourceOptions {
  readonly scope?: 'hub' | 'level' | 'authority';
  readonly authorityKey?: string;
  readonly dependsOn?: readonly (Pick<DiBindingVersion, 'scopeId' | 'generationId' | 'structuralVersion'> & {
    readonly contractId: string;
    readonly incarnation?: string;
  })[];
}
export type DiResourceKey = string | readonly (string | number | boolean | null)[];

interface DiHeldState {
  readonly context: Context.Context<never> | undefined;
  readonly state: DiHeldContextEntry['state'];
}

interface DiHeldEntryInternal extends DiHeldContextEntry {
  acquire(holder: string): { context: Context.Context<never>; release(): void };
}

interface DiSharedResourceEntry {
  readonly holders: TxRef.TxRef<number>;
  readonly value: Deferred.Deferred<unknown, DiBoundaryFailure>;
  readonly create: Effect.Effect<unknown, DiBoundaryFailure>;
  readonly dispose: (value: unknown) => Effect.Effect<void, DiBoundaryFailure>;
}

function isPromiseLike<A>(value: unknown): value is PromiseLike<A> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as PromiseLike<A>).then === 'function'
  );
}

/** Boundary adapter running a synchronous or Promise-returning user callback inside Effect. */
function runBoundary<A>(fn: () => A | Promise<A>): Effect.Effect<A, DiBoundaryFailure> {
  return Effect.suspend(() => {
    try {
      const result = fn();
      if (isPromiseLike<A>(result)) {
        return Effect.tryPromise({
          try: () => result,
          catch: diBoundaryFailure,
        });
      }
      return Effect.succeed(result);
    } catch (error) {
      return Effect.fail(diBoundaryFailure(error));
    }
  });
}

function checkOwnerFence(owner: DiResourceOwner): unknown {
  if (owner.signal?.aborted) {
    try {
      owner.signal.throwIfAborted();
    } catch (error) {
      return error;
    }
  }
  if (owner.isCurrent && !owner.isCurrent()) {
    return new Error('Superseded resource owner');
  }
  return undefined;
}

function partition(owner: DiResourceOwner, key: DiResourceKey, options: DiResourceOptions) {
  const authority = options.authorityKey ?? owner.authorityKey;
  if (options.scope === 'authority' && !authority) throw new Error('Missing resource authority');
  const dependencies = options.dependsOn?.map((d) =>
    JSON.stringify(
      d.incarnation !== undefined
        ? [d.contractId, d.scopeId, d.generationId, d.structuralVersion, d.incarnation]
        : [d.contractId, d.scopeId, d.generationId, d.structuralVersion],
    ),
  );
  if (Array.isArray(key) && key.some((part) => typeof part === 'number' && !Number.isFinite(part)))
    throw new Error('Invalid resource key');
  return JSON.stringify([
    owner.pluginPackageName,
    owner.effectiveBuildIdentity,
    key,
    options.scope ?? 'hub',
    options.scope === 'level' ? owner.scopeId : null,
    options.scope === 'authority' ? authority : options.authorityKey,
    [...new Set(dependencies)].sort(),
  ]);
}

const heldKey = (key: DiHeldKey) => JSON.stringify([key.ownerScopeId, key.nodeKey, key.ownerGenerationId]);
const matchesIncarnation = (entry: DiHeldContextEntry, key: DiHeldKey) =>
  entry.ownerIncarnation === undefined
    ? key.ownerIncarnation === undefined
    : entry.ownerIncarnation === key.ownerIncarnation;

/** One instance per hub tree. Neither space is backed by module globals. */
export class DiSharedPool {
  private readonly held = Effect.runSync(TxHashMap.empty<string, DiHeldEntryInternal>());
  private readonly resources = Effect.runSync(
    TxHashMap.empty<DiModuleToken, TxHashMap.TxHashMap<string, DiSharedResourceEntry>>(),
  );

  get heldCount() {
    return Effect.runSync(Effect.tx(TxHashMap.size(this.held)));
  }

  get resourceCount() {
    const resources = this.resources;
    return Effect.runSync(
      Effect.tx(
        Effect.gen(function* () {
          const stores = yield* TxHashMap.values(resources);
          let count = 0;
          for (const store of stores) {
            count += yield* TxHashMap.size(store);
          }
          return count;
        }),
      ),
    );
  }

  borrow(key: DiHeldKey, holder: string) {
    const lookupKey = heldKey(key);
    const held = this.held;
    const entry = Effect.runSync(
      Effect.tx(
        Effect.map(TxHashMap.get(held, lookupKey), (found) =>
          Option.isSome(found) && matchesIncarnation(found.value, key) ? found.value : undefined,
        ),
      ),
    );
    if (!entry) throw new Error('Unknown generation');
    return entry.acquire(holder);
  }

  inspect(key: DiHeldKey): DiHeldContextEntry | undefined {
    const lookupKey = heldKey(key);
    const held = this.held;
    return Effect.runSync(
      Effect.tx(
        Effect.map(TxHashMap.get(held, lookupKey), (found) =>
          Option.isSome(found) && matchesIncarnation(found.value, key) ? found.value : undefined,
        ),
      ),
    );
  }

  /** Reserve before executing any layer code, including during stop-first teardown. */
  reserve(metadata: DiLayerMetadata) {
    const key = heldKey(metadata);
    const held = this.held;
    const holders = Effect.runSync(TxHashMap.empty<symbol, string>());
    const cell = TxRef.makeUnsafe<DiHeldState>({ context: undefined, state: 'provisional' });
    const entry: DiHeldEntryInternal = Object.freeze({
      ...metadata,
      coveredLevels: Object.freeze([...metadata.coveredLevels]),
      acquire(holder: string) {
        const result = Effect.runSync(
          Effect.tx(
            Effect.gen(function* () {
              const current = yield* TxRef.get(cell);
              if (current.context === undefined || current.state === 'retiring') return undefined;
              const token = Symbol();
              yield* TxHashMap.set(holders, token, holder);
              return { context: current.context, token };
            }),
          ),
        );
        if (!result) throw new Error('Unavailable generation');
        return {
          context: result.context,
          release() {
            Effect.runSync(Effect.tx(TxHashMap.remove(holders, result.token)));
          },
        };
      },
      get context() {
        const current = Effect.runSync(Effect.tx(TxRef.get(cell)));
        if (current.context === undefined) throw new Error('Layer not built');
        return current.context;
      },
      get state() {
        return Effect.runSync(Effect.tx(TxRef.get(cell))).state;
      },
      get structuralLeaseHolders() {
        return Effect.runSync(Effect.tx(Effect.map(TxHashMap.entries(holders), (entries) => new Map(entries))));
      },
      get activeLeaseCount() {
        return Effect.runSync(Effect.tx(TxHashMap.size(holders)));
      },
    });
    const error = Effect.runSync(
      Effect.tx(
        Effect.gen(function* () {
          if (yield* TxHashMap.has(held, key)) return 'Duplicate held generation';
          const existingEntries = yield* TxHashMap.values(held);
          for (const other of existingEntries) {
            if (
              other.ownerScopeId === metadata.ownerScopeId &&
              other.nodeKey === metadata.nodeKey &&
              (metadata.stopFirst || other.stopFirst)
            ) {
              return 'Exclusive generation still held';
            }
          }
          yield* TxHashMap.set(held, key, entry);
          return undefined;
        }),
      ),
    );
    if (error) throw new Error(error);
    return {
      publish(value: Context.Context<never>) {
        const ok = Effect.runSync(
          Effect.tx(
            Effect.gen(function* () {
              const current = yield* TxRef.get(cell);
              if (current.context !== undefined || current.state !== 'provisional') return false;
              yield* TxRef.set(cell, { ...current, context: value });
              return true;
            }),
          ),
        );
        if (!ok) throw new Error('Invalid layer publication');
      },
      commit() {
        const ok = Effect.runSync(
          Effect.tx(
            Effect.gen(function* () {
              const current = yield* TxRef.get(cell);
              if (current.context === undefined || current.state !== 'provisional') return false;
              yield* TxRef.set(cell, { ...current, state: 'committed' as const });
              return true;
            }),
          ),
        );
        if (!ok) throw new Error('Invalid layer commit');
      },
      retire() {
        const hasHolders = Effect.runSync(
          Effect.tx(
            Effect.gen(function* () {
              yield* TxRef.update(cell, (current) => ({ ...current, state: 'retiring' as const }));
              return (yield* TxHashMap.size(holders)) > 0;
            }),
          ),
        );
        if (hasHolders) throw new Error('Structural leases still held');
      },
      finish: () => {
        const finishError = Effect.runSync(
          Effect.tx(
            Effect.gen(function* () {
              const current = yield* TxRef.get(cell);
              const size = yield* TxHashMap.size(holders);
              if (current.state !== 'retiring' || size > 0) return 'Generation still live';
              const existing = yield* TxHashMap.get(held, key);
              if (Option.isSome(existing) && existing.value === entry) {
                yield* TxHashMap.remove(held, key);
              }
              return undefined;
            }),
          ),
        );
        if (finishError) throw new Error(finishError);
      },
    };
  }

  /** Effect-native shared resource acquisition coordinated with TxHashMap/TxRef/Deferred. */
  acquireEffect<T>(
    owner: DiResourceOwner,
    key: DiResourceKey,
    create: () => T | Promise<T>,
    dispose?: (value: T) => void | Promise<void>,
    options: DiResourceOptions = {},
  ): Effect.Effect<
    { value: T; release: () => Promise<void>; releaseEffect: Effect.Effect<void, DiBoundaryFailure> },
    DiBoundaryFailure
  > {
    const resources = this.resources;
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const preFenceError = checkOwnerFence(owner);
        if (preFenceError !== undefined) return yield* Effect.fail(diBoundaryFailure(preFenceError));

        const name = yield* Effect.try({
          try: () => partition(owner, key, options),
          catch: diBoundaryFailure,
        });
        const token = owner.moduleInstanceToken;

        const { store, entry, isCreator } = yield* Effect.tx(
          Effect.gen(function* () {
            const existingStoreOpt = yield* TxHashMap.get(resources, token);
            const targetStore = Option.isSome(existingStoreOpt)
              ? existingStoreOpt.value
              : yield* TxHashMap.empty<string, DiSharedResourceEntry>();
            if (Option.isNone(existingStoreOpt)) {
              yield* TxHashMap.set(resources, token, targetStore);
            }
            const existingEntryOpt = yield* TxHashMap.get(targetStore, name);
            const created = Option.isNone(existingEntryOpt);
            const targetEntry: DiSharedResourceEntry = Option.isSome(existingEntryOpt)
              ? existingEntryOpt.value
              : {
                  holders: yield* TxRef.make(0),
                  value: Deferred.makeUnsafe<unknown, DiBoundaryFailure>(),
                  create: runBoundary(create),
                  dispose: (v: unknown) => (dispose ? runBoundary(() => dispose(v as T)) : Effect.void),
                };
            if (created) {
              yield* TxHashMap.set(targetStore, name, targetEntry);
            }
            yield* TxRef.update(targetEntry.holders, (count) => count + 1);
            return { store: targetStore, entry: targetEntry, isCreator: created };
          }),
        );

        const removeTx = Effect.gen(function* () {
          const currentStoreOpt = yield* TxHashMap.get(resources, token);
          if (Option.isSome(currentStoreOpt) && currentStoreOpt.value === store) {
            const currentEntryOpt = yield* TxHashMap.get(store, name);
            if (Option.isSome(currentEntryOpt) && currentEntryOpt.value === entry) {
              yield* TxHashMap.remove(store, name);
            }
            if ((yield* TxHashMap.size(store)) === 0) {
              yield* TxHashMap.remove(resources, token);
            }
          }
        });

        if (isCreator) {
          yield* Effect.forkDetach(
            Effect.yieldNow.pipe(
              Effect.andThen(entry.create),
              Effect.exit,
              Effect.flatMap((exit) => Deferred.done(entry.value, exit)),
            ),
            { startImmediately: false, uninterruptible: false },
          );
        }

        const exit = yield* Effect.exit(restore(Deferred.await(entry.value)));
        if (Exit.isFailure(exit)) {
          if (Cause.hasInterruptsOnly(exit.cause)) {
            const outcome = yield* Effect.exit(Deferred.await(entry.value));
            if (Exit.isFailure(outcome)) {
              yield* Effect.tx(removeTx);
            } else {
              const shouldDispose = yield* Effect.tx(
                Effect.gen(function* () {
                  const remaining = yield* TxRef.modify(entry.holders, (n) => [n - 1, n - 1]);
                  if (remaining === 0) {
                    yield* removeTx;
                    return true;
                  }
                  return false;
                }),
              );
              if (shouldDispose) {
                yield* entry.dispose(outcome.value);
              }
            }
            return yield* Effect.failCause(exit.cause);
          }
          yield* Effect.tx(removeTx);
          return yield* Effect.failCause(exit.cause);
        }

        const value = exit.value as T;
        const released = yield* TxRef.make(false);
        const releaseEffect: Effect.Effect<void, DiBoundaryFailure> = Effect.uninterruptible(
          Effect.gen(function* () {
            const shouldDispose = yield* Effect.tx(
              Effect.gen(function* () {
                if (yield* TxRef.get(released)) return false;
                yield* TxRef.set(released, true);
                const remaining = yield* TxRef.modify(entry.holders, (n) => [n - 1, n - 1]);
                if (remaining === 0) {
                  yield* removeTx;
                  return true;
                }
                return false;
              }),
            );
            if (shouldDispose) {
              yield* entry.dispose(value);
            }
          }),
        );

        const postFenceError = checkOwnerFence(owner);
        if (postFenceError !== undefined) {
          yield* releaseEffect;
          return yield* Effect.fail(diBoundaryFailure(postFenceError));
        }

        const context = yield* Effect.context<never>();
        return {
          value,
          releaseEffect,
          release: () =>
            Effect.runPromiseWith(context)(releaseEffect).catch((error: unknown) => {
              throw diBoundaryCause(error);
            }),
        };
      }),
    );
  }

  /** Boundary-only Promise adapter for shared resource acquisition. */
  acquire<T>(
    owner: DiResourceOwner,
    key: DiResourceKey,
    create: () => T | Promise<T>,
    dispose?: (value: T) => void | Promise<void>,
    options: DiResourceOptions = {},
  ): Promise<{ value: T; release: () => Promise<void> }> {
    return runDiPromise(
      Effect.map(this.acquireEffect(owner, key, create, dispose, options), ({ value, release }) => ({
        value,
        release,
      })),
    );
  }
}
