import { Context, Effect } from 'effect';

import { VOICE_MEDIA_CONTENT_TYPE, VOICE_MEDIA_PLAYBACK_STATE_HEADER } from '../types/clientMedia';
import { voiceBoundaryCause, voiceErrorFailure, VoiceRefusal } from './voiceBoundaryFailure';

const MAX_PLAYBACK_BYTES = 32 * 1024 * 1024;
const MAX_CHUNK_BYTES = 64 * 1024;

const readChunk = Effect.fnUntraced(function* (response: Response, remaining: number) {
  const limit = Math.min(MAX_CHUNK_BYTES, remaining);
  const overflow = new Error('Voice playback audio is too large.');
  const declared = Number(response.headers.get('content-length'));
  // Native hosts can expose a finite, already-buffered response without a stream API.
  if (!response.body?.getReader) {
    if (declared > limit) return yield* Effect.fail(overflow);
    const bytes = yield* Effect.tryPromise({ try: () => response.arrayBuffer(), catch: voiceErrorFailure });
    if (bytes.byteLength > limit) return yield* Effect.fail(overflow);
    return new Uint8Array(bytes);
  }
  let drained = false;
  const reader = yield* Effect.acquireRelease(
    Effect.sync(() => response.body!.getReader()),
    (reader) =>
      Effect.sync(() => {
        if (!drained) void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }),
  );
  if (declared > limit) return yield* Effect.fail(overflow);
  let pcm = new Uint8Array(0);
  let size = 0;
  while (true) {
    const item = yield* Effect.tryPromise({ try: () => reader.read(), catch: voiceErrorFailure });
    if (item.done) {
      drained = true;
      return size === pcm.byteLength ? pcm : pcm.slice(0, size);
    }
    if (size + item.value.byteLength > limit) return yield* Effect.fail(overflow);
    if (!size) pcm = new Uint8Array(item.value);
    else {
      if (size + item.value.byteLength > pcm.byteLength) {
        const expanded = new Uint8Array(limit);
        expanded.set(pcm);
        pcm = expanded;
      }
      pcm.set(item.value, size);
    }
    size += item.value.byteLength;
  }
}, Effect.scoped);

/** A playback owns one ordered reader. Never poll ahead of a partially consumed response. */
export function readVoicePlaybackStream(
  signal: AbortSignal,
  poll: () => Promise<Response>,
  retryMs: number,
  responseError?: (response: Response) => Promise<Error>,
): AsyncIterable<Uint8Array> {
  // Avoid async generators and for-await so Hermes can evaluate the native voice bundle.
  let size = 0;
  let done = false;
  const run = Effect.runPromiseWith(Context.empty());
  const playback = Effect.gen(function* () {
    while (true) {
      const response = yield* Effect.tryPromise({
        try: (interrupt) =>
          poll().then((result) => {
            if (interrupt.aborted) void result.body?.cancel?.().catch(() => undefined);
            return result;
          }),
        catch: voiceErrorFailure,
      });
      if (response.status === 200 && response.headers.get('content-type')?.startsWith(VOICE_MEDIA_CONTENT_TYPE)) {
        const chunk = yield* readChunk(response, MAX_PLAYBACK_BYTES - size);
        if (!chunk.byteLength || chunk.byteLength % 2 !== 0)
          return yield* Effect.fail(new VoiceRefusal({ message: 'Voice playback response is invalid.' }));
        return chunk;
      } else if (response.status === 204 && response.headers.get(VOICE_MEDIA_PLAYBACK_STATE_HEADER) === 'sealed') {
        return undefined;
      } else if (response.status === 204) {
        if (retryMs) yield* Effect.sleep(retryMs);
      } else {
        const error = responseError
          ? yield* Effect.tryPromise({ try: () => responseError(response), catch: voiceErrorFailure })
          : new VoiceRefusal({ message: 'Voice playback response is invalid.' });
        return yield* Effect.fail(error);
      }
    }
  });
  const finish = async (): Promise<IteratorResult<Uint8Array>> => {
    done = true;
    return { value: undefined, done: true };
  };
  const iterator: AsyncIterableIterator<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return iterator;
    },
    async next(): Promise<IteratorResult<Uint8Array>> {
      if (done) return { value: undefined, done: true };
      try {
        if (!signal.aborted) {
          const chunk = await run(playback, { signal });
          if (!signal.aborted) {
            if (!chunk) return finish();
            size += chunk.byteLength;
            return { value: chunk, done: false };
          }
        }
      } catch (error) {
        done = true;
        if (!signal.aborted) throw voiceBoundaryCause(error);
      }
      done = true;
      throw Object.assign(new Error('Voice playback was aborted.'), { name: 'AbortError' });
    },
    return: finish,
    async throw(error?: unknown): Promise<IteratorResult<Uint8Array>> {
      done = true;
      throw error;
    },
  };
  return iterator;
}

export async function bufferVoicePlayback(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const iterator = stream[Symbol.asyncIterator]();
  let abrupt = false;
  try {
    while (true) {
      const item = await iterator.next();
      if (item.done) break;
      abrupt = true;
      chunks.push(item.value);
      size += item.value.byteLength;
      abrupt = false;
    }
  } finally {
    if (abrupt) await iterator.return?.();
  }
  const pcm = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    pcm.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return pcm;
}
