import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, type Context, Effect, Exit, Stream } from 'effect';

import { asGatewayError, GatewayError } from '../../dataTypes/gatewayErrors';

export type Invocation = Context.Service.Shape<typeof PoInvocation>;

export async function invoke<A, E>(
  invocation: Invocation,
  program: Effect.Effect<A, E>,
  signal?: AbortSignal,
): Promise<A> {
  const exit = await invocation.runExit(program, { signal });
  if (Exit.isSuccess(exit)) return exit.value;
  const error = Cause.squash(exit.cause);
  if (error instanceof GatewayError) {
    if (error.cause instanceof Error) throw error.cause;
    throw new Error(error.message, { cause: error.cause });
  }
  if (error instanceof Error) throw error;
  throw new Error('Gateway operation failed.', { cause: error });
}

/** Never let a stalled transport cancellation hold up a deadline. */
export function readText(body: ReadableStream<Uint8Array>, limit: number, onNotice: (message: string) => void) {
  return Effect.gen(function* () {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0;
    let text = '';
    yield* Stream.fromReadableStream({
      evaluate: () => body,
      onError: (error) => asGatewayError(error),
      releaseLockOnEnd: true,
    }).pipe(
      Stream.runForEach((chunk) =>
        Effect.try({
          try: () => {
            bytes += chunk.byteLength;
            if (bytes > limit) throw new Error('Gateway body too large.');
            text += decoder.decode(chunk, { stream: true });
          },
          catch: (error) => asGatewayError(error),
        }),
      ),
    );
    return yield* Effect.try({
      try: () => text + decoder.decode(),
      catch: (error) => asGatewayError(error),
    });
  }).pipe(
    Effect.onError(() =>
      Effect.sync(() => {
        if (!body.locked)
          void body.cancel().catch((error: unknown) => onNotice('Gateway body cancellation failed: ' + String(error)));
      }),
    ),
  );
}
