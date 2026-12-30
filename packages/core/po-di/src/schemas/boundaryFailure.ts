import { Cause, Effect, Exit } from 'effect';

import { DiBoundaryFailure } from '../dataTypes/boundaryFailureErrors';

export function diBoundaryFailure(cause: unknown): DiBoundaryFailure {
  return cause instanceof DiBoundaryFailure ? cause : new DiBoundaryFailure({ cause });
}

/** The original value behind a {@link DiBoundaryFailure}; any other value is returned unchanged. */
export function diBoundaryCause(error: unknown): unknown {
  return error instanceof DiBoundaryFailure ? error.cause : error;
}

/** Like `Effect.runPromise`, but rejects with the original caller error instead of its DI carrier. */
export async function runDiPromise<A, E>(
  effect: Effect.Effect<A, E>,
  options?: { readonly signal?: AbortSignal },
): Promise<A> {
  const exit = await Effect.runPromiseExit(effect, options);
  if (Exit.isSuccess(exit)) return exit.value;
  throw diBoundaryCause(Cause.squash(exit.cause));
}

/** Like `Effect.runSync`, but throws the original caller error instead of its DI carrier. */
export function runDiSync<A, E>(effect: Effect.Effect<A, E>): A {
  const exit = Effect.runSyncExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw diBoundaryCause(Cause.squash(exit.cause));
}
