import { Context, Effect } from 'effect';

import { voiceBoundaryFailure } from '../../dataTypes/voiceBoundaryFailure';
import type { AsrDecodingEvidence, IClock, TimerHandle, TranscriptionAdapterOutput } from '../../types';

export const DEFAULT_TRANSCRIPTION_TIMEOUT_MS = 120_000;

export type TurnTranscriptionOutcome =
  | { kind: 'success'; transcript: string; evidence?: AsrDecodingEvidence }
  | { kind: 'empty'; evidence?: AsrDecodingEvidence }
  | { kind: 'timeout' }
  | { kind: 'failure'; code: 'transcription_aborted' | 'transcription_failed' };

export interface TurnTranscriptionRequest {
  transcribe(signal: AbortSignal): Promise<TranscriptionAdapterOutput>;
  retryNormalized?(this: void, signal: AbortSignal): Promise<TranscriptionAdapterOutput>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Use the injected recorder clock for one deadline across all provider passes. */
export function boundedTranscription<A, E>(
  operation: Effect.Effect<A, E>,
  clock: IClock,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  timeout: Error,
  cancelled: Error,
) {
  const deadline = Effect.gen(function* () {
    let timer: TimerHandle | undefined;
    let abort: (() => void) | undefined;
    return yield* Effect.callback<never, Error>((resume) => {
      abort = () => resume(Effect.fail(cancelled));
      timer = clock.setTimeout(() => resume(Effect.fail(timeout)), timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (timer !== undefined) clock.clear(timer);
          if (abort) signal?.removeEventListener('abort', abort);
        }),
      ),
    );
  });
  return Effect.suspend(() => (signal?.aborted ? Effect.fail(cancelled) : Effect.raceFirst(deadline, operation)));
}

function normalizedOutput(output: TranscriptionAdapterOutput): { transcript: string; evidence?: AsrDecodingEvidence } {
  if (typeof output === 'string') return { transcript: output.trim() };
  const transcript = output.transcript.trim();
  return { transcript, ...(output.evidence ? { evidence: output.evidence } : {}) };
}
export class TurnTranscriber {
  public constructor(private readonly clock: IClock) {}

  public transcribe(request: TurnTranscriptionRequest): Promise<TurnTranscriptionOutcome> {
    return Effect.runPromiseWith(Context.empty())(this.transcribeEffect(request));
  }

  public transcribeEffect(request: TurnTranscriptionRequest): Effect.Effect<TurnTranscriptionOutcome> {
    const timeout = new Error('Voice transcription timed out.');
    const cancelled = new Error('Voice transcription was cancelled.');
    const pass = (transcribe: TurnTranscriptionRequest['transcribe']) =>
      Effect.tryPromise({ try: (owned) => transcribe(owned), catch: voiceBoundaryFailure }).pipe(
        Effect.flatMap((output) => Effect.try({ try: () => normalizedOutput(output), catch: voiceBoundaryFailure })),
      );
    const operation = Effect.gen(function* () {
      const first = yield* pass((signal) => request.transcribe(signal));
      if (request.signal?.aborted) return yield* Effect.fail(cancelled);
      const result = !first.transcript && request.retryNormalized ? yield* pass(request.retryNormalized) : first;
      if (result.transcript) return { kind: 'success' as const, ...result };
      const evidence = result.evidence ?? first.evidence;
      return { kind: 'empty' as const, ...(evidence ? { evidence } : {}) };
    });
    return boundedTranscription(
      operation,
      this.clock,
      request.timeoutMs ?? DEFAULT_TRANSCRIPTION_TIMEOUT_MS,
      request.signal,
      timeout,
      cancelled,
    ).pipe(
      Effect.catch((error) =>
        Effect.succeed<TurnTranscriptionOutcome>(
          error === timeout
            ? { kind: 'timeout' }
            : {
                kind: 'failure',
                code: error === cancelled ? 'transcription_aborted' : 'transcription_failed',
              },
        ),
      ),
    );
  }
}
