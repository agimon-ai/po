import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Context, Effect, Exit, Logger } from 'effect';

import { GoalIoError } from '../../dataTypes/goalErrors';

export type GoalInvocation = Context.Service.Shape<typeof PoInvocation>;
export const goalError = (cause: unknown): GoalIoError =>
  cause instanceof GoalIoError
    ? cause
    : new GoalIoError({ message: cause instanceof Error ? cause.message : String(cause), cause });
export const goalIo = <A>(operation: () => Promise<A>) => Effect.tryPromise({ try: operation, catch: goalError });

// Promise compatibility for consumers constructing the exported standalone
// checker/store/server without a plugin generation. Only closed effects (R =
// never) can cross this boundary: no runtime, layer, services or shared scope
// are allocated here. Both mounted roots supply PoInvocation; an interrupted
// host run must never fall back to standalone execution.
export async function runGoal<A, E>(
  program: Effect.Effect<A, E>,
  invocation?: GoalInvocation,
  signal?: AbortSignal,
  admission?: 'accepted-switch',
): Promise<A> {
  if (!invocation)
    return Effect.runPromiseWith(Context.make(Logger.LogToStderr, true))(Effect.mapError(program, unwrapGoalError), {
      signal,
    });
  const result = await invocation.runExit(
    program,
    admission === 'accepted-switch' ? { signal, detached: true, awaitPublication: true } : { signal },
  );
  if (Exit.isSuccess(result)) return result.value;
  signal?.throwIfAborted();
  throw unwrapGoalError(Cause.squash(result.cause));
}

function unwrapGoalError(error: unknown) {
  if (error instanceof GoalIoError && error.cause instanceof Error) return error.cause;
  return error instanceof Error ? error : goalError(error);
}
