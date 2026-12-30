import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, type Context, Effect, Exit } from 'effect';

import { ArtifactDiscoveryError } from '../../dataTypes/ArtifactDiscoveryError';

export type ArtifactInvocation = Context.Service.Shape<typeof PoInvocation>;

/** Host requests bound independent roots and propagate interruption to each active reader. */
export async function discoverArtifacts<A, B>(
  invocation: ArtifactInvocation | undefined,
  inputs: readonly A[],
  signal: AbortSignal,
  read: (input: A, signal: AbortSignal) => Promise<B>,
): Promise<B[]> {
  signal.throwIfAborted();
  // Direct Promise consumers have no plugin scope.
  if (!invocation) return Promise.all(inputs.map((input) => read(input, signal)));
  const exit = await invocation.runExit(
    Effect.forEach(
      inputs,
      (input) =>
        Effect.tryPromise({
          try: (childSignal) => read(input, childSignal),
          catch: (cause) => new ArtifactDiscoveryError({ cause }),
        }),
      { concurrency: 4 },
    ),
    { signal },
  );
  if (Exit.isSuccess(exit)) return exit.value;
  signal.throwIfAborted();
  const failure = exit.cause.reasons.find(Cause.isFailReason);
  if (failure) throw failure.error.cause;
  throw Cause.squash(exit.cause);
}
