import { Effect } from 'effect';

import type { TranscriptRecord } from '../taskStore';
import type { TranscriptDrainInput } from './type';

const MAX_RETRY_MS = 30_000;

/** A kick is a bit, not a promise per record. Only the committed head crosses the host boundary. */
export function transcriptDrain({
  store,
  sessionId,
  signal,
  append,
  report,
  invocation,
}: TranscriptDrainInput): () => void {
  let running = false;
  let requested = false;
  let failures = 0;
  function kick() {
    if (signal.aborted) return;
    requested = true;
    if (running) return;
    running = true;
    const work = drain().pipe(
      Effect.ensuring(
        Effect.sync(() => {
          running = false;
          if (requested) kick();
        }),
      ),
    );
    void invocation.runExit(work, { signal });
  }

  const attempt = <A>(operation: () => Promise<A>) =>
    Effect.tryPromise({ try: operation, catch: (cause) => ({ cause }) });
  const drain = Effect.fnUntraced(function* () {
    let stage: Parameters<TranscriptDrainInput['report']>[0]['stage'] = 'read';
    let head: TranscriptRecord | undefined;
    const diagnose = (stalled: boolean, cause?: unknown) =>
      report({
        stage,
        stalled,
        failures,
        failureKind: stalled ? 'timeout' : cause instanceof Error ? 'error' : 'rejection',
        count: store.transcriptCount ?? head?.count ?? -1,
        ageMs: head ? Math.max(0, Date.now() - head.createdAt) : -1,
      });
    const consume = Effect.fnUntraced(function* () {
      stage = 'read';
      head = undefined;
      head = yield* attempt(() => store.peekTranscript());
      if (!head || signal.aborted) return;
      const record = head;
      stage = 'owner';
      if (record.sessionId !== sessionId)
        return yield* Effect.fail({ cause: new Error('Another session owns this copy') });
      stage = 'unsupported';
      if (!append) return yield* Effect.fail({ cause: new Error('Keyed custom writes unavailable') });
      stage = 'append';
      // Report a stall without racing an uncertain keyed write with a second append.
      const id = yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          const timer = setTimeout(() => diagnose(true), MAX_RETRY_MS);
          timer.unref?.();
          return timer;
        }),
        () =>
          attempt(() =>
            record.metadata !== undefined
              ? append(record.customType, { content: record.content }, record.requestId, record.conversationId, {
                  metadata: record.metadata,
                })
              : record.conversationId === undefined
                ? append(record.customType, { content: record.content }, record.requestId)
                : append(record.customType, { content: record.content }, record.requestId, record.conversationId),
          ),
        (timer) => Effect.sync(() => clearTimeout(timer)),
      );
      if (signal.aborted) return;
      if (!id) return yield* Effect.fail({ cause: new Error('Unconfirmed custom entry') });
      stage = 'ack';
      yield* attempt(() => store.ackTranscript(record.requestId));
      failures = 0;
      requested = true;
    });
    while (requested && !signal.aborted) {
      requested = false;
      yield* consume().pipe(
        Effect.catch(({ cause }) =>
          Effect.gen(function* () {
            if (signal.aborted) return;
            failures++;
            diagnose(false, cause);
            yield* Effect.sleep(Math.min(MAX_RETRY_MS, 250 * 2 ** Math.min(failures - 1, 7)));
            requested = true;
          }),
        ),
      );
    }
  });
  return kick;
}
