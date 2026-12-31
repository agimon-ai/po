import { MAX_NARRATION_TEXT_CHARACTERS } from '@agimon-ai/po-session/narration';
import { Effect } from 'effect';
import { Base64 } from 'effect/encoding';
import {
  MANUAL_TRANSCRIPTION_MAX_AUDIO_BYTES,
  MANUAL_TRANSCRIPTION_MAX_DURATION_MS,
  MANUAL_TRANSCRIPTION_MAX_TRANSCRIPT_BYTES,
  ManualTranscriptionError,
} from 'virtual:po-worker-bindings';

import type { VoiceSpeech } from '../../workerBindings';

const TRANSCRIBER = '@cf/openai/whisper-large-v3-turbo';
const NARRATOR = '@cf/deepgram/aura-2-en';
const SAMPLE_RATE = 16_000;
const MAX_WAV_BYTES = (MANUAL_TRANSCRIPTION_MAX_DURATION_MS / 1000) * SAMPLE_RATE * 2 + 44;
const MAX_TRANSCRIPTION_RESPONSE_BYTES = 1024 * 1024;
const MAX_NARRATION_BYTES = SAMPLE_RATE * 2 * 300;
const INFERENCE_TIMEOUT_MS = 120_000;

export interface CloudVoiceEnv {
  readonly AI?: Pick<Ai, 'run'>;
  readonly PO_CLOUD_VOICE?: string;
}

export function cloudVoiceEnabled(env: CloudVoiceEnv): boolean {
  if (typeof __PO_PERSONAL__ !== 'undefined' && __PO_PERSONAL__) return false;
  return env.AI !== undefined && env.PO_CLOUD_VOICE === 'on';
}

async function* readBounded(response: Response, limit: number, signal: AbortSignal) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Workers AI returned no successful audio response.');
  }
  const reader = response.body.getReader();
  // A second cancel can resolve before the underlying source finishes its first cancellation.
  let cancellation: Promise<void> | undefined;
  const cancel = () => (cancellation ??= reader.cancel().catch(() => undefined));
  signal.addEventListener('abort', cancel, { once: true });
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return;
      size += value.byteLength;
      if (size > limit)
        throw new ManualTranscriptionError({
          kind: 'output_too_large',
          message: 'Workers AI output exceeds the limit.',
        });
      if (value.byteLength) yield new Uint8Array(value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    await cancel();
    reader.releaseLock();
  }
}

/** Owned by one session object, not by its replaceable config bindings. */
export class CloudVoiceState {
  readonly inFlight = new Set<string>();
  #role = new AbortController();
  readonly roleSignal = () => this.#role.signal;

  fence() {
    this.#role.abort(new Error('Session role is changing.'));
  }

  resume() {
    if (this.#role.signal.aborted) this.#role = new AbortController();
  }
}

/** Fixed models, bounded output, and no retries. A cancelled upstream request still occupies its lane. */
export function createCloudVoiceSpeech(
  ai: Pick<Ai, 'run'>,
  language: () => string | undefined,
  lifetime?: AbortSignal,
  state = new CloudVoiceState(),
  sessionId = '',
): VoiceSpeech & Pick<CloudVoiceState, 'roleSignal'> {
  const { inFlight, roleSignal } = state;
  const infer = async <T>(
    kind: 'transcription' | 'narration',
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    signal = AbortSignal.any([roleSignal(), ...(signal ? [signal] : []), ...(lifetime ? [lifetime] : [])]);
    signal.throwIfAborted();
    const lane = kind + ':' + sessionId;
    if (inFlight.has(lane))
      throw new ManualTranscriptionError({ kind: 'unavailable', message: 'Speech inference is still in progress.' });
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(
      () => controller.abort(new ManualTranscriptionError({ kind: 'timeout', message: 'Speech inference timed out.' })),
      INFERENCE_TIMEOUT_MS,
    );
    inFlight.add(lane);
    const upstream = Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        return run(controller.signal);
      })
      .finally(() => inFlight.delete(lane));
    try {
      const aborted = Effect.callback<never, unknown>((resume) => {
        const rejectAbort = () => resume(Effect.fail(controller.signal.reason));
        if (controller.signal.aborted) {
          rejectAbort();
          return;
        }
        controller.signal.addEventListener('abort', rejectAbort, { once: true });
        return Effect.sync(() => {
          controller.signal.removeEventListener('abort', rejectAbort);
        });
      });
      return await Effect.runPromise(
        Effect.raceFirst(Effect.tryPromise({ try: () => upstream, catch: (error) => error }), aborted),
      );
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
  };

  const synthesizeStream: NonNullable<VoiceSpeech['narration']['synthesizeStream']> = async function* (
    request,
    signal,
  ) {
    const role = roleSignal();
    const text = request.text.trim();
    if (!text || text.length > MAX_NARRATION_TEXT_CHARACTERS)
      throw new Error('Narration text is empty or exceeds the limit.');
    // Backpressure keeps the inference lane and deadline active through the last sample.
    const pipe = new TransformStream<Uint8Array, Uint8Array>();
    const writer = pipe.writable.getWriter();
    const reader = pipe.readable.getReader();
    const stop = new AbortController();
    const pumping = infer('narration', AbortSignal.any([signal, stop.signal]), async (active) => {
      const response = await ai.run(
        NARRATOR,
        { text, encoding: 'linear16', container: 'none', sample_rate: SAMPLE_RATE },
        { returnRawResponse: true },
      );
      if (/mpeg|mp3|aac|opus|ogg|wav|flac|json|text/i.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel();
        throw new ManualTranscriptionError({ kind: 'unavailable', message: 'Workers AI returned invalid PCM audio.' });
      }
      let carry: number | undefined;
      let emitted = false;
      for await (const chunk of readBounded(response, MAX_NARRATION_BYTES, active)) {
        const pcm = carry === undefined ? chunk : new Uint8Array(chunk.length + 1);
        if (carry !== undefined) {
          pcm[0] = carry;
          pcm.set(chunk, 1);
        }
        const length = pcm.length - (pcm.length % 2);
        carry = pcm[length];
        if (length) {
          await writer.write(pcm.subarray(0, length));
          emitted = true;
        }
      }
      if (!emitted || carry !== undefined)
        throw new ManualTranscriptionError({ kind: 'unavailable', message: 'Workers AI returned invalid PCM audio.' });
    }).then(
      () => writer.close(),
      (error) =>
        writer.abort(
          signal.reason ??
            lifetime?.reason ??
            role.reason ??
            (error instanceof ManualTranscriptionError ? error : new Error('Workers AI narration failed.')),
        ),
    );
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        signal.throwIfAborted();
        lifetime?.throwIfAborted();
        role.throwIfAborted();
        yield new Uint8Array(value);
      }
    } finally {
      stop.abort();
      await reader.cancel().catch(() => undefined);
      await pumping;
    }
  };

  return {
    roleSignal,
    transcription: {
      async transcribe(audio, mediaType, signal) {
        const limit = mediaType === 'audio/wav' ? MAX_WAV_BYTES : MANUAL_TRANSCRIPTION_MAX_AUDIO_BYTES;
        if (!['audio/webm', 'audio/mp4', 'audio/wav'].includes(mediaType) || audio.length === 0 || audio.length > limit)
          throw new ManualTranscriptionError({
            kind: 'invalid_audio',
            message: 'Audio is empty, unsupported or exceeds the limit.',
          });
        try {
          return await infer('transcription', signal, async (active) => {
            const currentLanguage = language();
            const response = await ai.run(
              TRANSCRIBER,
              {
                audio: Base64.encode(audio),
                ...(currentLanguage ? { language: currentLanguage } : {}),
              },
              { returnRawResponse: true },
            );
            const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
            let json = '';
            for await (const part of readBounded(response, MAX_TRANSCRIPTION_RESPONSE_BYTES, active)) {
              json += decoder.decode(part, { stream: true });
            }
            const output: unknown = JSON.parse(json + decoder.decode());
            if (!output || typeof output !== 'object' || !('text' in output) || typeof output.text !== 'string')
              throw new ManualTranscriptionError({
                kind: 'unavailable',
                message: 'Workers AI returned an invalid transcript.',
              });
            const transcript = output.text.trim();
            if (new TextEncoder().encode(transcript).byteLength > MANUAL_TRANSCRIPTION_MAX_TRANSCRIPT_BYTES)
              throw new ManualTranscriptionError({
                kind: 'output_too_large',
                message: 'Transcript exceeds the limit.',
              });
            if (!transcript)
              throw new ManualTranscriptionError({ kind: 'empty_transcript', message: 'No speech was transcribed.' });
            active.throwIfAborted();
            return { transcript };
          });
        } catch (error) {
          signal?.throwIfAborted();
          lifetime?.throwIfAborted();
          if (error instanceof ManualTranscriptionError) throw error;
          throw new ManualTranscriptionError({ kind: 'unavailable', message: 'Workers AI transcription failed.' });
        }
      },
    },
    narration: {
      synthesizeStream,
      async synthesize(request, signal) {
        const parts: Uint8Array[] = [];
        for await (const part of synthesizeStream(request, signal)) parts.push(part);
        const pcm = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
        let offset = 0;
        for (const part of parts) {
          pcm.set(part, offset);
          offset += part.byteLength;
        }
        return pcm;
      },
    },
  };
}

declare const __PO_PERSONAL__: boolean;
