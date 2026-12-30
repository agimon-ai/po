import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Context, Effect, Exit, Logger } from 'effect';

import { HelpSourceError } from '../../dataTypes/helpSourceError';

/** Exported, standalone Help clients have no mounted host or service requirements.
 * Server contributions instead use their host invocation or mount context. */
export const runStandaloneHelp = Effect.runPromiseWith(Context.make(Logger.LogToStderr, true));

export type HelpInvocation = Context.Service.Shape<typeof PoInvocation>;
export async function runHelp<A, E>(
  invocation: HelpInvocation | undefined,
  program: Effect.Effect<A, E>,
  signal?: AbortSignal,
): Promise<A> {
  if (!invocation) return runStandaloneHelp(program, { signal });
  const result = await invocation.runExit(program, { signal });
  if (Exit.isSuccess(result)) return result.value;
  signal?.throwIfAborted();
  const failure = Cause.squash(result.cause);
  throw failure instanceof Error ? failure : helpError(failure);
}

export function helpError(error: unknown): HelpSourceError {
  return error instanceof HelpSourceError
    ? error
    : new HelpSourceError({ message: error instanceof Error ? error.message : String(error), cause: error });
}
export function helpIo<A>(read: () => Promise<A>) {
  return Effect.tryPromise({ try: read, catch: helpError });
}

/** Undefined means the limit was crossed. Release the reader on every exit;
 * do not wait indefinitely for cancellation from an uncooperative stream. */
export const readHelpBody = Effect.fnUntraced(function* (body: ReadableStream<Uint8Array>, limit: number) {
  let finished = false;
  const reader = yield* Effect.acquireRelease(Effect.try({ try: () => body.getReader(), catch: helpError }), (reader) =>
    Effect.sync(() => {
      if (!finished) void reader.cancel().catch(() => undefined); // The read already failed or was interrupted.
      reader.releaseLock();
    }),
  );
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const part = yield* helpIo(() => reader.read());
    if (part.done) {
      finished = true;
      break;
    }
    size += part.value.byteLength;
    if (size > limit) return undefined;
    if (part.value.byteLength) chunks.push(part.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}, Effect.scoped);
