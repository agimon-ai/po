import { Context, Effect, References, Stream } from 'effect';

import { HEARTBEAT_MS } from '../../constants/runnerLogApi';
import { RUNNER_LOG_PING_EVENT, RUNNER_LOG_STREAM_EVENT, RUNNER_SCREEN_EVENT } from '../../constants/webRunnerLog';
import type { OutputPart } from '../../types/logTail';
import { createLineFramer } from '../logTail';

const encoder = new TextEncoder();

export function base64(bytes: Uint8Array): string {
  if ('toBase64' in bytes && typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function followOutput<E>(
  read: Effect.Effect<OutputPart | undefined, E>,
  from: number,
  screen: boolean,
  idleMs: number,
) {
  let framer = createLineFramer(from);
  let lastFrame = Date.now();
  const pull = Effect.gen(function* () {
    for (;;) {
      const part = yield* read;
      if (!part) return undefined;
      if (part.bytes.length || part.reset || part.ended) {
        if (part.reset) framer = createLineFramer(part.start);
        const payload = screen
          ? { chunk: base64(part.bytes), offset: part.offset }
          : framer.push(part.bytes, part.start, part.ended === true);
        lastFrame = Date.now();
        if ('lines' in payload && !payload.lines.length && !part.reset && !part.ended) {
          // A partial line has no delivered offset, but still consumes a pull.
          return [encoder.encode(': partial line\n\n'), false] as const;
        }
        const event = screen ? RUNNER_SCREEN_EVENT : RUNNER_LOG_STREAM_EVENT;
        return [
          encoder.encode(
            `event: ${event}\ndata: ${JSON.stringify({
              ...payload,
              generation: part.generation,
              reset: part.reset || undefined,
              truncated: part.truncated || ('truncated' in payload ? payload.truncated : undefined),
              incomplete: part.incomplete || undefined,
              ended: part.ended || undefined,
            })}\n\n`,
          ),
          part.ended === true,
        ] as const;
      }
      if (Date.now() - lastFrame >= HEARTBEAT_MS) {
        lastFrame = Date.now();
        return [encoder.encode(`event: ${RUNNER_LOG_PING_EVENT}\ndata:\n\n`), false] as const;
      }
      yield* Effect.sleep(idleMs);
    }
  });
  return Stream.unfold(false as boolean, (ended) => (ended ? Effect.undefined : pull));
}

export function sseResponse<E>(stream: Stream.Stream<Uint8Array, E>, signal: AbortSignal): Response {
  return new Response(
    Stream.toReadableStreamWith(stream, Context.make(References.MinimumLogLevel, 'Info'), {
      signal,
      strategy: { highWaterMark: 0 },
    }),
    {
      headers: { 'Content-Type': 'text/event-stream; charset=UTF-8', 'Cache-Control': 'no-cache, no-transform' },
    },
  );
}
