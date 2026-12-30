import { Deferred, Effect, Exit, Fiber, Scope } from 'effect';

/** Only workspace-owned watches may use this lifetime. Expiration is an absolute timestamp in ms. */
export interface ContextualCacheEntry {
  readonly scope: Scope.Scope;
  stale: boolean;
  expiresAt: number;
}

/**
 * Allocate once in the workspace generation scope. Use a stable non-secret key covering checkout,
 * cwd, configuration, policy, trust, environment and dependency revisions. Only equivalent authorized
 * callers may share a key. Values must be structured-cloneable metadata, never session capabilities.
 * Invalidation retires watches but lets existing readers finish on their original generation.
 */
export interface ContextualCache<K extends string, V, E = never> {
  read(
    key: K,
    load: (entry: ContextualCacheEntry) => Effect.Effect<V, E, Scope.Scope>,
    onLookup?: (result: 'miss' | 'hit' | 'coalesced') => void,
  ): Effect.Effect<V, E>;
  invalidate(key: K): Effect.Effect<void>;
  clear(): Effect.Effect<void>;
}

interface RecordState<V, E> {
  entry: ContextualCacheEntry;
  close: Effect.Effect<void>;
  result: Deferred.Deferred<V, E>;
  waiters: number;
  fiber?: Fiber.Fiber<V, E>;
}

function createState<V, E>(): RecordState<V, E> {
  const scope = Scope.makeUnsafe();
  return {
    entry: { scope, stale: false, expiresAt: Infinity },
    close: Scope.close(scope, Exit.void),
    result: Deferred.makeUnsafe<V, E>(),
    waiters: 0,
  };
}

export const ContextualCache = {
  make: <K extends string, V, E = never>(capacity: number) =>
    Effect.gen(function* () {
      if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('Expected a positive cache capacity');
      const workspace = yield* Effect.scope;
      const entries = new Map<K, RecordState<V, E>>();
      let disposed = false;

      const remove = (key: K, state: RecordState<V, E>) => {
        if (entries.get(key) === state) entries.delete(key);
        return state.close;
      };
      const invalidate = (key: K) =>
        Effect.uninterruptible(
          Effect.suspend(() => {
            const state = entries.get(key);
            return state ? remove(key, state) : Effect.void;
          }),
        );
      const clear = () =>
        Effect.uninterruptible(
          Effect.suspend(() => {
            const previous = [...entries.values()];
            entries.clear();
            return Effect.forEach(previous, (state) => state.close, { discard: true });
          }),
        );
      yield* Effect.addFinalizer(() => {
        disposed = true;
        return clear();
      });

      const read: ContextualCache<K, V, E>['read'] = (key, load, onLookup) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            if (disposed) return yield* Effect.interrupt;
            const previous = entries.get(key);
            const hit = previous && !previous.entry.stale && previous.entry.expiresAt > Date.now();
            onLookup?.(!hit ? 'miss' : previous.fiber ? 'coalesced' : 'hit');
            const state = hit ? previous : createState<V, E>();
            entries.delete(key);
            entries.set(key, state);
            state.waiters++;
            if (!hit) {
              const oldest = entries.size > capacity ? entries.keys().next().value : undefined;
              const retire = previous
                ? previous.close
                : oldest !== undefined
                  ? remove(oldest, entries.get(oldest)!)
                  : Effect.void;
              const scan = Effect.scoped(Effect.suspend(() => load(state.entry))).pipe(
                Effect.map((value) => structuredClone(value)),
                Effect.onExit((exit) => (Exit.isFailure(exit) ? remove(key, state) : Effect.void)),
              );
              const fiber = yield* Effect.forkIn(scan, workspace, { startImmediately: false, uninterruptible: false });
              state.fiber = fiber;
              fiber.addObserver((exit) => {
                delete state.fiber;
                Deferred.doneUnsafe(state.result, exit);
              });
              yield* retire;
            }
            return yield* restore(Deferred.await(state.result)).pipe(
              Effect.ensuring(
                Effect.suspend(() => {
                  if (--state.waiters || !state.fiber) return Effect.void;
                  const close = remove(key, state);
                  return Effect.andThen(Fiber.interrupt(state.fiber), close);
                }),
              ),
              Effect.map((value) => structuredClone(value)),
            );
          }),
        );
      return { read, clear, invalidate } satisfies ContextualCache<K, V, E>;
    }),
};
