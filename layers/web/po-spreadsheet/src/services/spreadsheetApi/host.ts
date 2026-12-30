import { Effect, Exit } from 'effect';

import { InflateLimitExceeded } from '../../dataTypes/inflateErrors';
import { inflateError } from './inflateError';

/** Count output without buffering the expanded entry, and stop at the output cap. */
export function inflatedLength(body: Uint8Array, limit: number) {
  return Effect.acquireUseRelease(
    Effect.try({
      try: () =>
        new Blob([new Uint8Array(body)]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader(),
      catch: inflateError,
    }),
    (reader) =>
      Effect.gen(function* () {
        let length = 0;
        for (;;) {
          const chunk = yield* Effect.tryPromise({ try: () => reader.read(), catch: inflateError });
          if (chunk.done) return length;
          length += chunk.value.byteLength;
          if (length > limit)
            return yield* Effect.fail(
              new InflateLimitExceeded({ cause: new RangeError('Workbook part exceeds its declared size') }),
            );
        }
      }),
    (reader, exit) =>
      Effect.gen(function* () {
        if (Exit.isFailure(exit))
          yield* Effect.ignore(Effect.tryPromise({ try: () => reader.cancel(), catch: inflateError }));
        reader.releaseLock();
      }),
  );
}
