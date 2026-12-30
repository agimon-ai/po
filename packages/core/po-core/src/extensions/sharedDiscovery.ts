import { Data, Effect, type Scope } from 'effect';

import { ContextualCache } from './contextualCache';

/** Host-admitted workspace inputs only. Never include secrets or session grants. */
export interface SharedDiscoveryKey {
  readonly root: string;
  readonly checkout: string;
  readonly fingerprint: string;
  readonly compositionRevision: string;
  readonly sourceRevision: string;
}

class DiscoveryError extends Data.TaggedError('DiscoveryError')<{ message: string; cause: unknown }> {}

interface Discovery<T> {
  readonly get: (key: SharedDiscoveryKey) => Effect.Effect<T, DiscoveryError>;
  readonly invalidate: Effect.Effect<void>;
}

/** Construct once in the ancestor root. Load immutable, authority-free inventory;
 * apply each session's grants separately after borrowing. */
export function makeSharedDiscovery<T>(options: {
  readonly capacity?: number;
  readonly load: (key: SharedDiscoveryKey, signal: AbortSignal) => Promise<T>;
  readonly onDiscovery?: (result: 'hit' | 'miss' | 'coalesced', durationMs: number) => void;
}): Effect.Effect<Discovery<T>, never, Scope.Scope> {
  return Effect.gen(function* () {
    const cache = yield* ContextualCache.make<string, T, DiscoveryError>(options.capacity ?? 32);
    let generation = 0;
    const invalidate = Effect.suspend(() => {
      generation++;
      return cache.clear();
    });
    const get = (key: SharedDiscoveryKey) =>
      Effect.suspend(() => {
        const started = performance.now();
        const current = generation;
        const { root, checkout, fingerprint, compositionRevision, sourceRevision } = key;
        const snapshot = Object.freeze({ root, checkout, fingerprint, compositionRevision, sourceRevision });
        if (Object.values(snapshot).some((value) => typeof value !== 'string' || !value)) {
          return Effect.fail(new DiscoveryError({ message: 'Incomplete discovery key', cause: undefined }));
        }
        let result: 'miss' | 'hit' | 'coalesced' | undefined;
        const read = cache.read(
          JSON.stringify(snapshot),
          () =>
            Effect.tryPromise({
              try: (signal) => options.load(snapshot, signal),
              catch: (cause) =>
                new DiscoveryError({ message: cause instanceof Error ? cause.message : 'Discovery failed', cause }),
            }),
          (outcome) => {
            result = outcome;
          },
        );
        return read.pipe(
          Effect.flatMap((value) => (current === generation ? Effect.succeed(value) : Effect.interrupt)),
          Effect.ensuring(
            Effect.sync(() => {
              try {
                if (result) options.onDiscovery?.(result, performance.now() - started);
              } catch {
                // Observation must not change a read's outcome.
              }
            }),
          ),
        );
      });
    return { get, invalidate };
  });
}
