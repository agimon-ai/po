import { Clock, Context, Deferred, Effect, Queue, References, Schedule } from 'effect';

/** Synchronous wire callbacks must be able to revoke an old deadline before returning. */
export type RemoteTimer = (action: () => void, delayMs: number, repeat?: boolean) => () => void;

/** Host-owned runner for Effect work bridged into Promise-returning APIs. */
export type RemoteRunEffect = <A, E>(work: Effect.Effect<A, E>) => Promise<A>;

/** Standalone, synchronous callers do not supply a host Effect context. */
export const standaloneRunEffect: RemoteRunEffect = Effect.runPromiseWith(
  Context.make(References.MinimumLogLevel, 'Info'),
);

/** Captures the host runtime context for Effect work bridged back into Promise APIs. */
export const acquireRemoteRunEffect: Effect.Effect<RemoteRunEffect> = Effect.map(
  Effect.context<never>(),
  (context): RemoteRunEffect => Effect.runPromiseWith(context),
);

/** Standalone, synchronous createRemoteRuntime callers do not supply a host scope. */
export const standaloneTimer: RemoteTimer = (action, delayMs, repeat) => {
  const timer = repeat ? setInterval(action, delayMs) : setTimeout(action, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
};

/** The host owns the dispatcher and all its children, including jobs still waiting for a deadline. */
export const acquireRemoteTimer = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const jobs = yield* Queue.unbounded<Effect.Effect<void>>();
  yield* Effect.addFinalizer(() => Queue.shutdown(jobs));
  yield* Queue.take(jobs).pipe(
    Effect.flatMap((job) => Effect.forkChild(job, { startImmediately: true })),
    Effect.forever,
    Effect.forkScoped,
  );
  const schedule: RemoteTimer = (action, delayMs, repeat) => {
    const deadline = clock.currentTimeMillisUnsafe() + delayMs;
    const cancelled = Deferred.makeUnsafe<void>();
    let active = true;
    const run = Effect.sync(() => {
      if (active) action();
    });
    Queue.offerUnsafe(
      jobs,
      Effect.suspend(() => {
        if (!active) return Effect.void;
        const timer = repeat
          ? Effect.schedule(run, Schedule.fixed(delayMs))
          : Effect.delay(run, Math.max(0, deadline - clock.currentTimeMillisUnsafe()));
        return Effect.raceFirst(timer, Deferred.await(cancelled)).pipe(Effect.asVoid);
      }),
    );
    return () => {
      active = false;
      Deferred.doneUnsafe(cancelled, Effect.void);
    };
  };
  return schedule;
});
