import type { ResolvedVoiceConfig, VoiceTtsConfig } from '@agimon-ai/po-config';
import { Cause, Context, Deferred, Effect, Result } from 'effect';

import {
  rethrowVoiceCause,
  voiceBoundaryCause,
  voiceBoundaryFailure,
  VoiceRefusal,
} from '../../dataTypes/voiceBoundaryFailure';
import type {
  IClock,
  IPcmAudioRecorder,
  ITtsAdapter,
  IVoiceMediaHostConnection,
  LiveRecordingHandle,
  PcmAudioRecorderStartOptions,
  ProcessResult,
  TtsPlayback,
  TtsPlaybackReference,
  TtsPlaybackResult,
  TtsSpeakRequest,
} from '../../types';
import type { VoiceMediaPlaybackDelivery, VoiceMediaPlaybackResult } from '../../types/clientMedia';
import { PcmFrameAssembler } from '../pcm';

// Recording and playback handles are the synchronous entry points owned by the host.
const runHandle = Effect.runPromiseWith(Context.empty());
function hostIo<A>(operation: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: voiceBoundaryFailure });
}
const CAPTURE_ID_PREFIX = 'client-capture';
const PLAYBACK_ID_PREFIX = 'client-playback';
const PLAYBACK_AUDIO_CHUNK_BYTES = 64 * 1024;

export interface ClientNarrationSynthesizer {
  /** Ordered whole PCM16 samples, mono at 16 kHz. */
  synthesizeStream?(request: TtsSpeakRequest, signal: AbortSignal): AsyncIterable<Uint8Array>;
  synthesize(request: TtsSpeakRequest, signal: AbortSignal): Promise<Uint8Array>;
}

/** Uses an injected browser/device media host without crossing an internal HTTP boundary. */
export function voiceMediaHostConnection(host?: IVoiceMediaHostConnection): IVoiceMediaHostConnection | undefined {
  return host;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failedProcess(error: unknown): ProcessResult {
  return { code: 1, stdout: '', stderr: describeError(error) };
}

class ClientPcmRecording implements LiveRecordingHandle {
  public readonly completion: Promise<ProcessResult>;
  private readonly captureId = `${CAPTURE_ID_PREFIX}-${crypto.randomUUID()}`;
  readonly #assembler = new PcmFrameAssembler();
  readonly #started: ReturnType<IVoiceMediaHostConnection['startCapture']>;
  private readonly aborted = Deferred.makeUnsafe<void>();
  private stopOperation: Promise<Uint8Array> | undefined;
  private abortOperation: Promise<Uint8Array> | undefined;

  readonly #options: PcmAudioRecorderStartOptions;
  readonly #connection: IVoiceMediaHostConnection;
  public constructor(
    connection: IVoiceMediaHostConnection,
    onFrame: (frame: Uint8Array) => void,
    options: PcmAudioRecorderStartOptions,
  ) {
    this.#options = options;
    this.#connection = connection;
    this.#started = connection.startCapture(this.captureId, options.capture);
    this.completion = runHandle(
      Effect.gen({ self: this }, function* () {
        // Leave initial PCM in the bounded host queue until this generation knows its endpoint owner.
        const control = yield* hostIo(() => this.#started);
        if (!Deferred.isDoneUnsafe(this.aborted)) {
          this.#options.onActivityControl?.(control);
          const consume = Effect.gen({ self: this }, function* () {
            while (true) {
              const batch = yield* hostIo(() => this.#connection.readCapture(this.captureId));
              if (Deferred.isDoneUnsafe(this.aborted)) return;
              if (control === 'client' && batch.activity !== undefined)
                this.#options.onClientActivity?.(batch.activity);
              for (const frame of this.#assembler.push(batch.pcm)) {
                if (Deferred.isDoneUnsafe(this.aborted)) return;
                onFrame(frame);
              }
              if (batch.state === 'stopped') return;
            }
          });
          yield* Effect.raceFirst(consume, Deferred.await(this.aborted));
        }
        return { code: 0, stdout: '', stderr: '' };
      }).pipe(Effect.catchCause((cause) => Effect.succeed(failedProcess(voiceBoundaryCause(Cause.squash(cause)))))),
    );
  }

  public stop(): Promise<Uint8Array> {
    return (this.stopOperation ??= runHandle(
      Effect.gen({ self: this }, function* () {
        yield* hostIo(() => this.#started);
        yield* hostIo(() => this.#connection.stopCapture(this.captureId));
        const result = yield* Effect.promise(() => this.completion);
        if (result.code !== 0)
          return yield* Effect.fail(
            new VoiceRefusal({ message: result.stderr || 'Voice media client stopped unexpectedly.' }),
          );
        return this.#assembler.flush();
      }),
    ).catch(rethrowVoiceCause));
  }

  public abort(): Promise<Uint8Array> {
    Deferred.doneUnsafe(this.aborted, Effect.void);
    return (this.abortOperation ??= runHandle(
      Effect.gen({ self: this }, function* () {
        const started = yield* Effect.result(hostIo(() => this.#started));
        if (Result.isSuccess(started)) yield* hostIo(() => this.#connection.abortCapture(this.captureId));
        yield* Effect.promise(() => this.completion);
        return this.#assembler.flush();
      }),
    ).catch(rethrowVoiceCause));
  }
}

export class ClientPcmAudioRecorder implements IPcmAudioRecorder {
  public constructor(private readonly connection: IVoiceMediaHostConnection) {}

  public preflight(_config: ResolvedVoiceConfig): void {}

  public start(
    _config: ResolvedVoiceConfig,
    onFrame: (frame: Uint8Array) => void,
    options: PcmAudioRecorderStartOptions = {
      capture: { mode: 'manual', activityControl: 'host' },
    },
  ): LiveRecordingHandle {
    return new ClientPcmRecording(this.connection, onFrame, options);
  }
}

class ClientTtsPlayback implements TtsPlayback {
  public readonly reference: TtsPlaybackReference;
  public readonly completion: Promise<TtsPlaybackResult>;
  readonly #started: Promise<VoiceMediaPlaybackDelivery | void>;
  private readonly cancelled = Deferred.makeUnsafe<void>();
  private stopOperation: Promise<void> | undefined;
  private abortOperation: Promise<void> | undefined;

  readonly #synthesizer?: ClientNarrationSynthesizer;
  readonly #connection: IVoiceMediaHostConnection;
  readonly #playbackId: string;
  readonly #request: TtsSpeakRequest;
  public constructor(
    request: TtsSpeakRequest,
    playbackId: string,
    connection: IVoiceMediaHostConnection,
    private readonly clock: IClock,
    synthesizer?: ClientNarrationSynthesizer,
  ) {
    this.#synthesizer = synthesizer;
    this.#connection = connection;
    this.#playbackId = playbackId;
    this.#request = request;
    this.reference = {
      id: request.id,
      kind: request.kind,
      text: request.text,
      startedAt: clock.now(),
    };
    this.#started = connection.startPlayback({
      playbackId,
      text: request.text,
      ...(request.config.voice ? { voice: request.config.voice } : {}),
      ...(request.config.rate === undefined ? {} : { rate: request.config.rate }),
    });
    this.completion = runHandle(
      Effect.gen({ self: this }, function* () {
        const delivery = yield* hostIo(() => this.#started);
        if (delivery === 'streamed') yield* this.#uploadNarration();
        let result: VoiceMediaPlaybackResult | undefined;
        while (!result) result = yield* hostIo(() => this.#connection.readPlayback(this.#playbackId));
        return {
          outcome: result.outcome,
          reference: { ...this.reference, endedAt: this.clock.now() },
          process: { code: result.outcome === 'failed' ? 1 : 0, stdout: '', stderr: result.error ?? '' },
        };
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.succeed({
            outcome: 'failed' as const,
            reference: { ...this.reference, endedAt: this.clock.now() },
            process: failedProcess(voiceBoundaryCause(Cause.squash(cause))),
          }),
        ),
      ),
    );
  }

  public stop(): Promise<void> {
    this.stopOperation ??= this.stopPlayback(false);
    return this.stopOperation;
  }

  public abort(): Promise<void> {
    this.abortOperation ??= this.stopPlayback(true);
    return this.abortOperation;
  }

  #uploadNarration() {
    return Effect.gen({ self: this }, function* () {
      const send = this.#connection.sendPlaybackAudio?.bind(this.#connection);
      const seal = this.#connection.sealPlaybackAudio?.bind(this.#connection);
      const synthesizer = this.#synthesizer;
      if (!seal) return;
      if (!send || !synthesizer) {
        yield* hostIo(() => seal(this.#playbackId, 'Backend narration synthesis is unavailable.'));
        return;
      }
      const upload = hostIo(async (signal) => {
        if (Deferred.isDoneUnsafe(this.cancelled)) throw new Error('Voice playback was cancelled.');
        const chunks = synthesizer.synthesizeStream
          ? synthesizer.synthesizeStream(this.#request, signal)
          : [await synthesizer.synthesize(this.#request, signal)];
        let bytes = 0;
        for await (const pcm of chunks) {
          signal.throwIfAborted();
          bytes += pcm.byteLength;
          if (bytes > 32 * 1024 * 1024) throw new Error('Voice playback audio is too large.');
          if (pcm.byteLength % 2) throw new Error('Voice playback audio has an incomplete sample.');
          for (let offset = 0; offset < pcm.byteLength; offset += PLAYBACK_AUDIO_CHUNK_BYTES) {
            signal.throwIfAborted();
            await send(this.#playbackId, pcm.subarray(offset, offset + PLAYBACK_AUDIO_CHUNK_BYTES));
          }
        }
        if (!bytes) throw new Error('Voice playback audio is empty.');
      });
      const cancelled = Deferred.await(this.cancelled).pipe(
        Effect.andThen(Effect.fail(new VoiceRefusal({ message: 'Voice playback was cancelled.' }))),
      );
      const result = yield* Effect.result(Effect.raceFirst(upload, cancelled));
      const error = Result.isFailure(result) ? describeError(voiceBoundaryCause(result.failure)) : undefined;
      yield* hostIo(() => seal(this.#playbackId, error));
    });
  }

  private stopPlayback(abort: boolean): Promise<void> {
    Deferred.doneUnsafe(this.cancelled, Effect.void);
    return runHandle(
      Effect.gen({ self: this }, function* () {
        yield* hostIo(() => this.#started);
        yield* hostIo(() =>
          abort ? this.#connection.abortPlayback(this.#playbackId) : this.#connection.stopPlayback(this.#playbackId),
        );
        yield* Effect.promise(() => this.completion);
      }),
    ).catch(rethrowVoiceCause);
  }
}

export class ClientTtsAdapter implements ITtsAdapter {
  public constructor(
    private readonly connection: IVoiceMediaHostConnection,
    private readonly clock: IClock,
    private readonly synthesizer?: ClientNarrationSynthesizer,
  ) {}

  public preflight(_config: VoiceTtsConfig): void {}

  public speak(request: TtsSpeakRequest): TtsPlayback {
    const text = request.text.trim();
    if (!text) throw new Error('Voice narration text must not be empty');
    return new ClientTtsPlayback(
      { ...request, text },
      `${PLAYBACK_ID_PREFIX}-${String(request.id)}-${crypto.randomUUID()}`,
      this.connection,
      this.clock,
      this.synthesizer,
    );
  }
}
