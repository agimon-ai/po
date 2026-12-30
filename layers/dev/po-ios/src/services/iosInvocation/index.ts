import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, type Context, type Effect, Exit } from 'effect';

import { DevicePoolFailure } from '../../dataTypes/iosErrors';

export type IosInvocation = Context.Service.Shape<typeof PoInvocation>;

/** Preserve native and database errors at the Promise API, including the caller's abort reason. */
export async function invokeIos<A, E>(
  invocation: IosInvocation,
  program: Effect.Effect<A, E>,
  signal?: AbortSignal,
): Promise<A> {
  signal?.throwIfAborted();
  const exit = await invocation.runExit(program, { signal });
  if (Exit.isSuccess(exit)) return exit.value;
  if (Exit.hasInterrupts(exit)) signal?.throwIfAborted();
  const failure = Cause.squash(exit.cause);
  throw failure instanceof DevicePoolFailure || Cause.isUnknownError(failure) ? failure.cause : failure;
}
