import { Context, Effect, Exit } from 'effect';

import { ManualTranscriptionError } from '../../dataTypes/ManualTranscriptionError';
import { rethrowVoiceCause, voiceBoundaryFailure } from '../../dataTypes/voiceBoundaryFailure';
import { TranscriptionCancelled } from '../../dataTypes/voiceServiceErrors';
import type { IClock, ITemporaryWorkspace, ITranscriberRegistry, TranscriptionAdapterOutput } from '../../types';
import {
  MANUAL_TRANSCRIPTION_MAX_TRANSCRIPT_BYTES,
  MANUAL_TRANSCRIPTION_TIMEOUT_MS,
  type IEncodedAudioDecoder,
  type IManualTranscriptionConfigLoader,
  type IManualTranscriptionService,
  type ManualTranscriptionMediaType,
  type ManualTranscriptionResult,
} from '../../types/manualTranscription';
import { boundedTranscription } from '../turnTranscriber';

function transcriptOf(output: TranscriptionAdapterOutput): string {
  return typeof output === 'string' ? output : output.transcript;
}

export class ManualTranscriptionService implements IManualTranscriptionService {
  public constructor(
    private readonly configs: IManualTranscriptionConfigLoader,
    private readonly decoder: IEncodedAudioDecoder,
    private readonly registry: ITranscriberRegistry,
    private readonly workspaces: ITemporaryWorkspace,
    private readonly clock: IClock,
  ) {}

  public transcribe(
    audio: Uint8Array,
    mediaType: ManualTranscriptionMediaType,
    signal?: AbortSignal,
  ): Promise<ManualTranscriptionResult> {
    const { configs, registry, workspaces, decoder, clock } = this;
    const program = Effect.gen(function* () {
      const cancelled = new TranscriptionCancelled({ message: 'Voice transcription was cancelled.' });
      if (signal?.aborted) return yield* Effect.fail(cancelled);
      const config = yield* Effect.tryPromise({
        try: () => Promise.resolve(configs.load()),
        catch: voiceBoundaryFailure,
      });
      if (signal?.aborted) return yield* Effect.fail(cancelled);
      const selected = yield* Effect.try({
        try: () => registry.select(config),
        catch: (error) =>
          new ManualTranscriptionError({
            kind: 'unavailable',
            message: error instanceof Error ? error.message : String(error),
          }),
      });
      let pending: Promise<TranscriptionAdapterOutput> | undefined;
      const workspace = yield* Effect.acquireRelease(
        Effect.sync(() => workspaces.create()),
        (directory) =>
          Effect.sync(() => {
            if (!pending) return workspaces.remove(directory);
            // A provider may outlive interruption. Release private files only after
            // that external process settles, without blocking the deadline.
            const remove = () => workspaces.remove(directory);
            void pending.then(remove, remove).catch(() => undefined);
          }),
      );
      const audioPath = yield* Effect.tryPromise({
        try: () => decoder.decode(audio, mediaType, workspace, config.recorder.binary, signal),
        catch: voiceBoundaryFailure,
      });
      const provider = Effect.tryPromise({
        try: (owned) => {
          pending = selected.adapter.transcribe({
            audioPath,
            workspace,
            config: selected.config,
            language: config.language,
            signal: owned,
          });
          return pending;
        },
        catch: voiceBoundaryFailure,
      }).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (!Exit.hasInterrupts(exit)) pending = undefined;
          }),
        ),
      );
      const output = yield* boundedTranscription(
        provider,
        clock,
        MANUAL_TRANSCRIPTION_TIMEOUT_MS,
        signal,
        new ManualTranscriptionError({ kind: 'timeout', message: 'Voice transcription timed out.' }),
        cancelled,
      );
      const transcript = transcriptOf(output).trim();
      if (!transcript)
        return yield* Effect.fail(
          new ManualTranscriptionError({ kind: 'empty_transcript', message: 'Voice transcription was empty.' }),
        );
      if (new TextEncoder().encode(transcript).byteLength > MANUAL_TRANSCRIPTION_MAX_TRANSCRIPT_BYTES)
        return yield* Effect.fail(
          new ManualTranscriptionError({
            kind: 'output_too_large',
            message: 'Voice transcription output exceeded its limit.',
          }),
        );
      return { transcript };
    });
    // Promise clients distinguish decoder and provider exceptions by identity.
    return Effect.runPromiseWith(Context.empty())(Effect.scoped(program)).catch(rethrowVoiceCause);
  }
}
