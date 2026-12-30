import { Duration, Effect, Result } from 'effect';

import { cliHost } from '../../bin/hostBootstrap';
import { SessionBundleLoadFailure } from '../../dataTypes/sessionBundleLoadErrors';
import { createRecoveryCache } from './recoveryCache';

function loaderError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === 'string' ? reason : 'Session bundle load failed', { cause: reason });
}
// Promise loaders cannot be interrupted safely. Capture failures as values and
// observe cancellation at the join, while the creation permit is still held.
const timed = <A>(load: () => Promise<A>) =>
  Effect.timed(
    Effect.result(Effect.tryPromise({ try: load, catch: (cause) => new SessionBundleLoadFailure({ cause }) })),
  );

export async function loadSessionBundles<A, B>(
  loadComposition: () => Promise<A>,
  loadMcp: () => Promise<B>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const [elapsed, [[compositionTime, composition], [mcpTime, mcp]]] = await cliHost.run(
    Effect.timed(Effect.all([timed(loadComposition), timed(loadMcp)], { concurrency: 2 })),
  );
  signal?.throwIfAborted();
  if (Result.isFailure(composition)) throw loaderError(composition.failure.cause);
  if (Result.isFailure(mcp)) throw loaderError(mcp.failure.cause);
  return {
    bundle: composition.success,
    mcpBundle: mcp.success,
    bundleMs: Duration.toMillis(compositionTime),
    mcpMs: Duration.toMillis(mcpTime),
    elapsedMs: Duration.toMillis(elapsed),
  };
}

interface InventorySelection {
  watchGeneration: number;
  compositionRoot: string;
  scope: string;
  preset: string;
  activeLayers: readonly string[];
  extraLayers?: readonly string[] | undefined;
  configHomeDirectory?: string | undefined;
  configEnvironment?: Record<string, string | undefined> | undefined;
}

export function createSessionBundleCache<A, B>(
  onLookup?: (bundle: A, reused: boolean) => void,
  retain?: (bundle: A) => boolean,
) {
  // Classify joins by completion order, not elapsed time or a second cache lookup.
  let completed = 0;
  const cache = createRecoveryCache<Awaited<ReturnType<typeof loadSessionBundles<A, B>>> & { completion: number }>(
    'generation',
    ({ bundle }) => retain?.(bundle) ?? true,
  );
  return {
    invalidateAll: cache.invalidateAll,
    async get(
      input: InventorySelection,
      loadComposition: () => Promise<A>,
      loadMcp: () => Promise<B>,
      signal?: AbortSignal,
    ) {
      signal?.throwIfAborted();
      const started = performance.now();
      // Layer order determines precedence. Environment property order does not.
      const key = JSON.stringify([
        input.watchGeneration,
        input.compositionRoot,
        input.scope,
        input.preset,
        input.activeLayers,
        input.extraLayers,
        input.configHomeDirectory,
        Object.keys(input.configEnvironment ?? {})
          .sort()
          .map((key) => [key, input.configEnvironment?.[key]]),
      ]);
      // Keep the creation permit until both non-interruptible loaders have joined.
      try {
        const before = completed;
        let reused = true;
        const result = await cache.get(key, () => {
          reused = false;
          return loadSessionBundles(loadComposition, loadMcp).then((loaded) => ({
            ...loaded,
            completion: ++completed,
          }));
        });
        onLookup?.(result.bundle, reused);
        // A joiner waits for the shared load but starts neither loader. Never charge
        // a warm open the original caller's durations from the cached result.
        return {
          bundle: result.bundle,
          mcpBundle: result.mcpBundle,
          reused,
          discovery: !reused ? 'miss' : result.completion > before ? 'coalesced' : 'hit',
          bundleMs: reused ? 0 : result.bundleMs,
          mcpMs: reused ? 0 : result.mcpMs,
          elapsedMs: performance.now() - started,
        };
      } finally {
        signal?.throwIfAborted();
      }
    },
  };
}

/** A wake must not consume a partial package inventory. Nested pickups and merged syncs share one fence. */
export function createWakeBarrier() {
  let active = 0;
  let generation = 0;
  let quiet = Promise.withResolvers<void>();
  const wakes = new Set<Promise<void>>();
  const begin = () => {
    if (!active++) quiet = Promise.withResolvers<void>();
    generation++;
    return () => {
      if (!--active) quiet.resolve();
    };
  };
  const pending = () =>
    Object.assign(new Error('Package publication started during session recovery. Retry wake.'), {
      lifecycleReason: 'workspace_not_ready',
    });
  const stable = Effect.gen(function* () {
    while (active) yield* Effect.promise(() => quiet.promise);
    return generation;
  });
  return {
    begin,
    // Reserve the next quiet gap before waiting for the current publication to finish.
    beginWake() {
      const { promise, resolve } = Promise.withResolvers<void>();
      wakes.add(promise);
      return () => {
        wakes.delete(promise);
        resolve();
      };
    },
    async publishScopeCheck<A>(run: () => Promise<A>): Promise<A> {
      // A live sync owns its nested pickup. Never wait on a wake that is waiting on us.
      // Snapshot this batch so later wakes cannot starve the watcher. A stalled wake
      // loses priority after one bounded window, but still checks the revision.
      if (wakes.size && !active) {
        await cliHost.run(Effect.promise(() => Promise.all(wakes)).pipe(Effect.timeoutOption(Duration.seconds(30))));
      }
      return this.publish(run);
    },
    async publish<A>(run: () => Promise<A>): Promise<A> {
      const end = begin();
      try {
        return await run();
      } finally {
        end();
      }
    },
    async wait(signal: AbortSignal): Promise<number> {
      signal.throwIfAborted();
      try {
        return await cliHost.run(
          stable.pipe(
            Effect.timeout(Duration.seconds(45)),
            Effect.mapError((cause) =>
              Object.assign(
                new Error('Timed out waiting for package publication during session recovery.', { cause }),
                {
                  lifecycleReason: 'workspace_not_ready',
                },
              ),
            ),
          ),
          {
            signal,
          },
        );
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      }
    },
    async prepare<A>(signal: AbortSignal, run: (checkPublication: () => void) => Promise<A>): Promise<A> {
      const maxPreparations = 2;
      for (let pass = 1; ; pass++) {
        const revision = await this.wait(signal);
        const stale = pending();
        try {
          return await run(() => {
            signal.throwIfAborted();
            if (generation !== revision) throw stale;
          });
        } catch (error) {
          if (error !== stale || pass >= maxPreparations) throw error;
        }
      }
    },
    assertCurrent(revision: number): void {
      if (generation !== revision) throw pending();
    },
  };
}
