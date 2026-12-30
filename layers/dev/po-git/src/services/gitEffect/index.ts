import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Effect, Exit, type Context } from 'effect';

export type GitInvocation = Context.Service.Shape<typeof PoInvocation>;

/** Mounted callbacks borrow the host. Standalone callers use Po's Promise seam. */
export async function runGitProgram<A, E>(
  program: Effect.Effect<A, E>,
  invocation?: GitInvocation,
  signal?: AbortSignal,
): Promise<A> {
  signal?.throwIfAborted();
  const exit = invocation
    ? await invocation.runExit(program, signal ? { signal } : undefined)
    : await runAtBoundary(Effect.exit(signal ? Effect.raceFirst(program, cancelled(signal)) : program));
  if (Exit.isFailure(exit)) {
    signal?.throwIfAborted();
    const error = Cause.squash(exit.cause);
    throw Cause.isUnknownError(error) ? error.cause : error;
  }
  return exit.value;
}

function cancelled(signal: AbortSignal) {
  return Effect.callback<never>((resume) => {
    const abort = () => resume(Effect.interrupt);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    return Effect.sync(() => signal.removeEventListener('abort', abort));
  });
}

/** Join a cancelled child before its owning fiber or lock can finish. */
export const joined = Effect.fnUntraced(function* <A>(start: (signal: AbortSignal) => Promise<A>) {
  let pending: Promise<A> | undefined;
  return yield* Effect.tryPromise({
    try: (signal) => (pending = start(signal)),
    catch: (cause) => new Cause.UnknownError(cause),
  }).pipe(
    Effect.onInterrupt(() =>
      Effect.promise(async () => {
        await pending?.catch(() => undefined);
      }),
    ),
  );
});
