import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { type Context, Effect, Latch, Option, Queue, Schedule } from 'effect';

import { createIdentityHome, type IdentityHomeConfig, type IdentityHomePorts } from '../identityHome';

export function acquireIdentityHome(config: IdentityHomeConfig, ports: IdentityHomePorts) {
  return Effect.acquireRelease(
    Effect.promise(() => createIdentityHome(config, ports)),
    (home) => Effect.promise(() => home.close()),
  );
}

const MINUTE_MS = 60_000;

/** A newer alarm supersedes the old one. One worker drains the outbox even when a tick and alarm coincide. */
export const recoveryScheduler = Effect.gen(function* () {
  const alarms = yield* Queue.sliding<number | undefined>(1);
  const scheduleRecovery = async (dueAt: number | undefined) => {
    Queue.offerUnsafe(alarms, dueAt);
  };
  const start = Effect.fnUntraced(function* (
    recover: () => Promise<void>,
    notice: (message: string) => void,
    deliver: () => Promise<unknown>,
  ) {
    const run = (work: () => Promise<unknown>) =>
      Effect.uninterruptible(Effect.promise(work)).pipe(
        Effect.catchDefect(() =>
          Effect.sync(() => notice('Identity recovery storage failed; pending work will retry.')),
        ),
      );
    const tick = Queue.offer(alarms, 0);
    yield* Effect.forkScoped(
      Effect.sleep(MINUTE_MS).pipe(Effect.andThen(Effect.repeat(tick, Schedule.spaced(MINUTE_MS)))),
    );
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        // Same worker as the alarms: no overlap, and shutdown joins any admitted delivery.
        yield* run(deliver);
        let dueAt = yield* Queue.take(alarms);
        while (true) {
          if (dueAt === undefined) {
            dueAt = yield* Queue.take(alarms);
            continue;
          }
          const delay = Math.min(dueAt - Date.now(), 2_147_483_647);
          if (delay > 0) {
            const update = yield* Queue.take(alarms).pipe(Effect.timeoutOption(delay));
            if (Option.isSome(update)) {
              dueAt = update.value;
              continue;
            }
          }
          yield* run(recover);
          dueAt = yield* Queue.take(alarms);
        }
      }),
    );
  });
  return { scheduleRecovery, start };
});

/** Register last so shutdown drains admitted callbacks before detaching audit and closing SQLite. */
export const identityCallbacks = Effect.fnUntraced(function* (invocation: Context.Service.Shape<typeof PoInvocation>) {
  const idle = yield* Latch.make(true);
  let retiring = false;
  let active = 0;
  const drain = () => {
    retiring = true;
    return idle.await;
  };
  const invoke = async <A>(work: () => Promise<A>, request?: Request): Promise<A | undefined> => {
    let pending: Promise<A> | undefined;
    const admitted = Effect.tryPromise({
      try: () => {
        if (retiring) return Promise.resolve(undefined);
        if (++active === 1) idle.closeUnsafe();
        pending = (async () => {
          try {
            return await work();
          } finally {
            if (--active === 0) idle.openUnsafe();
          }
        })();
        return pending;
      },
      catch: () => undefined,
    });
    await invocation.runExit(
      request
        ? admitted.pipe(
            Effect.match({
              onSuccess: (response) =>
                response instanceof Response
                  ? response.status < 400
                    ? 'allowed'
                    : response.status < 500
                      ? 'refused'
                      : 'failed'
                  : 'refused',
              onFailure: () => 'failed',
            }),
            Effect.flatMap((outcome) => Effect.annotateCurrentSpan('outcome', outcome)),
            Effect.withSpan('po_identity.request', {}, { captureStackTrace: false }),
            // A failing tracer must neither prevent admission nor replay an admitted write.
            Effect.catchDefect(() => (pending ? Effect.void : Effect.asVoid(admitted))),
          )
        : Effect.asVoid(admitted),
      { signal: request?.signal },
    );
    if (!pending) request?.signal.throwIfAborted();
    return pending;
  };
  return { invoke, drain };
});
