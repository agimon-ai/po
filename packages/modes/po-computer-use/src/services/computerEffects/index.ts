import { PluginRetiredError, type PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { isReloading } from '@agimon-ai/po-core/sessionProtocol';
import { Cause, Context, Effect, Exit, Logger } from 'effect';

import {
  computerBoundaryCause,
  computerBoundaryFailure,
  rethrowComputerCause,
} from '../../models/computerBoundaryFailure';

export type ComputerInvocation = Context.Service.Shape<typeof PoInvocation>;

export function computerError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}
export function computerIo<A>(operation: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: computerBoundaryFailure });
}

/** Only standalone exported clients and test fixtures lack a plugin generation. */
const standalone = Effect.runPromiseWith(Context.make(Logger.LogToStderr, true));
export async function runComputer<A, E>(
  invocation: ComputerInvocation | undefined,
  program: Effect.Effect<A, E>,
  signal?: AbortSignal,
): Promise<A> {
  if (!invocation) return standalone(program, { signal }).catch(rethrowComputerCause);
  const exit = await invocation.runExit(program, { signal });
  if (Exit.isSuccess(exit)) return exit.value;
  signal?.throwIfAborted();
  throw computerError(computerBoundaryCause(Cause.squash(exit.cause)));
}

/** A retired invocation no longer has access to host callbacks. */
export function isComputerRetired(error: unknown): boolean {
  const cause = computerBoundaryCause(error);
  return isReloading(cause) || cause instanceof PluginRetiredError;
}
