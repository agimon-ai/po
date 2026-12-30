import { Cache, Cause, Context, Duration, Effect, Exit } from 'effect';

import { RecoveryLoadFailure } from '../../dataTypes/recoveryCacheErrors';
/** One cache per server and operation. Supply the loader only to the lookup fiber,
 * so retained entries hold neither session closures nor a caller's abort signal. */
export function createRecoveryCache<A>(
  lifetime: 'generation' | 'in-flight',
  retain: (value: A) => boolean = () => true,
) {
  const Load = Context.Service<() => Promise<A>>('po/server/recoveryCache/load');
  const lookup = (_key: string) =>
    Effect.flatMap(Load, (load) =>
      Effect.tryPromise({ try: () => load(), catch: (cause) => new RecoveryLoadFailure({ cause }) }),
    );
  const options = { capacity: 256, requireServicesAt: 'lookup' } as const;
  const cache = Effect.runSync(
    lifetime === 'generation'
      ? Cache.makeWith(lookup, {
          ...options,
          timeToLive: (exit) => (Exit.isSuccess(exit) && retain(exit.value) ? Duration.infinity : Duration.zero),
        })
      : Cache.make({ ...options, lookup, timeToLive: Duration.zero }),
  );
  return {
    async get(key: string, load: () => Promise<A>, signal?: AbortSignal): Promise<A> {
      const exit = await Effect.runPromiseExit(Effect.provideService(Cache.get(cache, key), Load, load), { signal });
      if (Exit.isSuccess(exit)) return exit.value;
      const error = Cause.squash(exit.cause);
      throw error instanceof RecoveryLoadFailure ? error.cause : error;
    },
    invalidateAll: () => Effect.runSync(Cache.invalidateAll(cache)),
  };
}
