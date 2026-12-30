import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Context, Effect, Exit, Logger } from 'effect';

import { PlanFailure } from '../../dataTypes/planErrors';

export type PlanInvocation = Context.Service.Shape<typeof PoInvocation>;

export function planFailure(cause: unknown): PlanFailure {
  if (cause instanceof PlanFailure) return cause;
  return new PlanFailure({ message: cause instanceof Error ? cause.message : String(cause), cause });
}

/** A plan refusal with a caller-visible message, optionally wrapping the error that caused it. */
export function planRefusal(message: string, options?: { readonly cause?: unknown }): PlanFailure {
  return new PlanFailure(options?.cause === undefined ? { message } : { message, cause: options.cause });
}

/** The original host error behind a plan failure, for checks inside the Effect channel. */
export function planCause(error: unknown): unknown {
  return error instanceof PlanFailure && error.cause !== undefined ? error.cause : error;
}

export function planErrorCode(error: unknown): unknown {
  const cause = planCause(error);
  return typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
}

// Preserve host errors (including status, conflict and busy codes) at the ABI.
export function planError(cause: unknown): Error {
  if (cause instanceof PlanFailure) {
    // A wrapped host error carries its message unchanged; a refusal says something else and keeps its own text.
    if (cause.cause instanceof Error && cause.cause.message === cause.message) return cause.cause;
    return new Error(cause.message, cause.cause === undefined ? undefined : { cause: cause.cause });
  }
  return cause instanceof Error ? cause : new Error(String(cause), { cause });
}
export const planIo = <A>(operation: () => Promise<A>) => Effect.tryPromise({ try: operation, catch: planFailure });
export const planTry = <A>(operation: () => A) => Effect.try({ try: operation, catch: planFailure });

// Standalone exported constructors have no plugin generation. A mounted call
// never retries on a standalone runner after cancellation or scope retirement.
export async function runPlan<A, E>(
  program: Effect.Effect<A, E>,
  invocation?: PlanInvocation,
  signal?: AbortSignal,
): Promise<A> {
  const exit = invocation
    ? await invocation.runExit(program, { signal })
    : await Effect.runPromiseExitWith(Context.make(Logger.LogToStderr, true))(program, { signal });
  if (Exit.isSuccess(exit)) return exit.value;
  signal?.throwIfAborted();
  throw planError(Cause.squash(exit.cause));
}
