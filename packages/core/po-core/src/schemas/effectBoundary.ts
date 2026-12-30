import { Cause, Effect, Exit } from 'effect';

import { PoBoundaryFailure } from '../dataTypes/effectBoundaryErrors.ts';
export function poBoundaryFailure(cause: unknown): PoBoundaryFailure {
  return cause instanceof PoBoundaryFailure ? cause : new PoBoundaryFailure({ cause });
}

/** The original value behind a {@link PoBoundaryFailure}; any other value is returned unchanged. */
export function poBoundaryCause(error: unknown): unknown {
  return error instanceof PoBoundaryFailure ? error.cause : error;
}

/** Like `Effect.runPromise`, but rejects with the original error instead of its po-core carrier. */
export async function runPoBoundaryPromise<A, E>(
  effect: Effect.Effect<A, E>,
  options?: { readonly signal?: AbortSignal },
): Promise<A> {
  const exit = await Effect.runPromiseExit(effect, options);
  if (Exit.isSuccess(exit)) return exit.value;
  throw poBoundaryCause(Cause.squash(exit.cause));
}
