import { Context, Effect, Exit, Logger, References, Scope } from 'effect';

/** Bind Promise-facing Runner services to the mounting scope and its Effect context. */
export const bindRunnerEffects = Effect.gen(function* () {
  const scope = yield* Scope.fork(yield* Scope.Scope);
  const owner = yield* Effect.context();
  const context = Context.add(
    owner,
    Logger.CurrentLoggers,
    new Set([...Context.get(owner, Logger.CurrentLoggers)].filter((logger) => logger !== Logger.defaultLogger)),
  );
  return {
    scope,
    run: Effect.runPromiseWith(context),
    runSync: Effect.runSyncWith(context),
  };
});

export type RunnerEffects = Effect.Success<typeof bindRunnerEffects>;

/** Bind a standalone RunnerEffects handle for entrypoints without an enclosing Effect scope. */
export async function createStandaloneRunnerEffects(): Promise<{
  readonly effects: RunnerEffects;
  readonly close: () => Promise<void>;
}> {
  const run = Effect.runPromiseWith(Context.make(References.MinimumLogLevel, 'Info'));
  const scope = Scope.makeUnsafe();
  const effects = await run(Scope.provide(bindRunnerEffects, scope));
  return {
    effects,
    close: () => run(Scope.close(scope, Exit.void)),
  };
}

/** Wait for `ms` milliseconds, cancelling the underlying timer if the fiber is interrupted. */
export function sleepEffect(ms: number, options?: { readonly unref?: boolean }): Effect.Effect<void> {
  return Effect.callback<void>((resume) => {
    const timer = setTimeout(() => resume(Effect.void), ms);
    if (options?.unref) timer.unref?.();
    return Effect.sync(() => clearTimeout(timer));
  });
}

/** Wait for `ms` milliseconds on an injected clock, cancelling the scheduled callback on interruption. */
export function clockAfterEffect(
  clock: { after(ms: number, callback: () => void): () => void },
  ms: number,
): Effect.Effect<void> {
  return Effect.callback<void>((resume) => {
    const cancel = clock.after(ms, () => resume(Effect.void));
    return Effect.sync(cancel);
  });
}
