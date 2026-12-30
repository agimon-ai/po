import type { ResolvedVoiceConfig } from '@agimon-ai/po-config';
import { Cause, Context, Deferred, Effect, Result } from 'effect';

import {
  voiceBoundaryCause,
  voiceErrorFailure,
  voiceFailureError,
  VoiceRefusal,
} from '../../dataTypes/voiceBoundaryFailure';
import type { IClock, IPcmAudioRecorder, LiveRecordingHandle, TimerHandle } from '../../types';
import type { VoiceMediaCaptureActivity, VoiceMediaCaptureConfiguration } from '../../types/clientMedia';
import type { ITurnSpool, TurnSnapshot } from '../../types/turnSpool';
import { PCM_BYTES_PER_SAMPLE } from '../pcm';
import { allocateAudio } from '../voiceBytes/sync';

const DEFAULT_FIRST_FRAME_TIMEOUT_MS = 8_000;
const DEFAULT_LIVENESS_CHECK_MS = 1_000;
const DEFAULT_STALE_FRAME_MS = 4_000;
const DEFAULT_MAX_RECOVERY_ATTEMPTS = 3;

export type CaptureSessionState = 'idle' | 'starting' | 'capturing' | 'recovering' | 'draining' | 'closed';

export interface CaptureSessionOptions {
  recorder: IPcmAudioRecorder;
  config: ResolvedVoiceConfig;
  spool: ITurnSpool;
  clock: IClock;
  firstFrameTimeoutMs?: number;
  livenessCheckMs?: number;
  staleFrameMs?: number;
  maxRecoveryAttempts?: number;
  onFrame?: (frame: Uint8Array, captureGeneration: number) => void;
  capture?: VoiceMediaCaptureConfiguration;
  onActivityControl?(control: VoiceMediaCaptureConfiguration['activityControl'], captureGeneration: number): void;
  onClientActivity?: (activity: VoiceMediaCaptureActivity, captureGeneration: number) => void;
  shouldPersistPcm?(captureGeneration: number): boolean;
  onGap?: (gapCount: number) => void;
  onRecoveryExhausted?: (error: Error, captureGeneration: number) => void;
  onStateChange?: (state: CaptureSessionState) => void;
}

function captureError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function processError(result: { code: number; stderr: string }): Error {
  return new Error(result.stderr || `Voice recorder exited with code ${result.code}.`);
}

export class CaptureSession {
  private readonly options: CaptureSessionOptions;
  private handle: LiveRecordingHandle | undefined;
  private livenessTimer: TimerHandle | undefined;
  private startupTimer: TimerHandle | undefined;
  private recovery: Deferred.Deferred<void> | undefined;
  #startup: Deferred.Deferred<void> | undefined;
  #startupReadiness: Deferred.Deferred<void, Error> | undefined;
  private terminalOperation: Deferred.Deferred<TurnSnapshot | undefined, Error> | undefined;
  private captureGeneration = 0;
  #recoveryAttempts = 0;
  private lastFrameAt = 0;
  #releaseFailure: Error | undefined;
  #accepting = false;
  private stopping = false;
  private recoveryExhaustionReported = false;
  private currentState: CaptureSessionState = 'idle';

  public constructor(options: CaptureSessionOptions) {
    this.options = options;
    this.captureGeneration = options.spool.snapshotManifest().captureGeneration;
  }

  public get state(): CaptureSessionState {
    return this.currentState;
  }

  public start(): Promise<void> {
    return Effect.runPromiseWith(Context.empty())(this.startEffect());
  }

  public startEffect(): Effect.Effect<void, Error> {
    return Effect.suspend(() => {
      if (this.currentState !== 'idle')
        return Effect.fail(new VoiceRefusal({ message: 'Voice capture session has already started.' }));
      this.#accepting = true;
      this.stopping = false;
      const startup = Deferred.makeUnsafe<void>();
      this.#startup = startup;
      return this.launchWithRecovery().pipe(
        Effect.ensuring(
          Effect.sync(() => {
            this.#startup = undefined;
            Deferred.doneUnsafe(startup, Effect.void);
          }),
        ),
        // Release the startup latch before joining a concurrent abort. Bound only
        // interrupted startup cleanup; normal drain must preserve all final samples.
        Effect.onInterrupt(() =>
          this.abortEffect().pipe(
            Effect.timeoutOrElse({
              duration: this.options.firstFrameTimeoutMs ?? DEFAULT_FIRST_FRAME_TIMEOUT_MS,
              orElse: () => Effect.fail(new VoiceRefusal({ message: 'Voice recorder startup cleanup timed out.' })),
            }),
          ),
        ),
      );
    }).pipe(Effect.mapError(voiceFailureError));
  }

  public drain(): Promise<TurnSnapshot> {
    return Effect.runPromiseWith(Context.empty())(this.drainEffect());
  }

  public drainEffect(): Effect.Effect<TurnSnapshot, Error> {
    return Effect.gen({ self: this }, function* () {
      if (!this.terminalOperation && this.currentState !== 'capturing' && this.currentState !== 'recovering')
        return yield* Effect.fail(new VoiceRefusal({ message: 'Voice capture session is not active.' }));
      const snapshot = yield* this.terminate('drain');
      if (!snapshot) return yield* Effect.fail(new VoiceRefusal({ message: 'Voice capture session was aborted.' }));
      return snapshot;
    }).pipe(Effect.mapError(voiceFailureError));
  }

  public abort(): Promise<void> {
    return Effect.runPromiseWith(Context.empty())(this.abortEffect());
  }

  public abortEffect(): Effect.Effect<void, Error> {
    return Effect.suspend(() =>
      this.currentState !== 'closed' || this.terminalOperation ? Effect.asVoid(this.terminate('abort')) : Effect.void,
    ).pipe(Effect.mapError(voiceFailureError));
  }

  // Deferred.complete atomically publishes even an interruption, while the recorder wait stays interruptible.
  private terminate(kind: 'drain' | 'abort') {
    if (this.terminalOperation) return Deferred.await(this.terminalOperation);
    // Reserve before calling any external hook: a synchronous re-entry must join this operation.
    const terminal = Deferred.makeUnsafe<TurnSnapshot | undefined, Error>();
    this.terminalOperation = terminal;
    const perform = Effect.gen({ self: this }, function* () {
      this.stopping = true;
      if (kind === 'drain') this.setState('draining');
      else this.#accepting = false;
      this.clearStartup();
      this.clearLiveness();
      if (this.#startupReadiness)
        yield* Deferred.fail(this.#startupReadiness, new Error('Voice capture startup was aborted.'));
      if (this.#startup) yield* Deferred.await(this.#startup);
      if (this.recovery) yield* Deferred.await(this.recovery);
      if (this.#releaseFailure) return yield* Effect.fail(this.#releaseFailure);
      const handle = this.handle;
      this.handle = undefined;
      if (kind === 'abort') {
        if (handle) yield* Effect.tryPromise({ try: () => handle.abort(), catch: voiceErrorFailure });
        return undefined;
      }
      const remainder = handle
        ? yield* Effect.tryPromise({ try: () => handle.stop(), catch: voiceErrorFailure })
        : allocateAudio(0);
      const discardedBytes = this.appendCompleteSamples(remainder, this.captureGeneration);
      if (discardedBytes > 0)
        return yield* Effect.fail(
          new VoiceRefusal({ message: 'Voice recorder returned an incomplete trailing PCM sample.' }),
        );
      return this.options.spool.createSnapshot();
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          this.#accepting = false;
          this.setState('closed');
          if (kind === 'abort') this.options.spool.close();
        }),
      ),
    );
    return Effect.andThen(Deferred.complete(terminal, perform), Deferred.await(terminal));
  }

  #releaseFailedRecorder() {
    const handle = this.handle;
    this.handle = undefined;
    if (!handle) return Effect.void;
    return Effect.tryPromise({ try: () => handle.abort(), catch: voiceErrorFailure }).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          // Ownership is uncertain. Never launch a second recorder after a failed release.
          this.#releaseFailure = error;
          this.#accepting = false;
          if (!this.stopping) this.setState('closed');
        }),
      ),
      Effect.map((remainder) => {
        if (remainder) this.appendCompleteSamples(remainder, this.captureGeneration);
      }),
    );
  }

  private launchWithRecovery() {
    return Effect.gen({ self: this }, function* () {
      let lastError: Error | undefined;
      while (
        !this.stopping &&
        this.#recoveryAttempts <= (this.options.maxRecoveryAttempts ?? DEFAULT_MAX_RECOVERY_ATTEMPTS)
      ) {
        const result = yield* Effect.result(this.#launchRecorder());
        if (Result.isSuccess(result)) {
          this.#recoveryAttempts = 0;
          return;
        }
        lastError = result.failure;
        if (this.stopping) break;
        yield* this.#releaseFailedRecorder();
        if (this.stopping) break;
        this.#recordGap();
        this.#recoveryAttempts++;
        this.setState('recovering');
      }
      this.#accepting = false;
      this.setState('closed');
      return yield* Effect.fail(lastError ?? new VoiceRefusal({ message: 'Voice recorder recovery was exhausted.' }));
    });
  }

  #launchRecorder() {
    return Effect.gen({ self: this }, function* () {
      this.setState('starting');
      if (this.stopping) return yield* Effect.fail(new VoiceRefusal({ message: 'Voice capture startup was aborted.' }));
      const generation = this.captureGeneration + 1;
      this.captureGeneration = generation;
      this.options.spool.setCaptureGeneration(generation);
      const ready = Deferred.makeUnsafe<void, Error>();
      this.#startupReadiness = ready;
      let sawFirstFrame = false;
      const handle = yield* Effect.try({
        try: () =>
          this.options.recorder.start(
            this.options.config,
            (frame) => {
              if (!this.#accepting || generation !== this.captureGeneration) return;
              if (this.options.shouldPersistPcm?.(generation) !== false) this.options.spool.append(frame);
              this.lastFrameAt = this.options.clock.now();
              this.options.onFrame?.(frame, generation);
              if (!sawFirstFrame) {
                sawFirstFrame = true;
                Deferred.doneUnsafe(ready, Effect.void);
              }
            },
            {
              capture: this.options.capture ?? { mode: 'manual', activityControl: 'host' },
              onActivityControl: (control) => {
                if (this.#accepting && generation === this.captureGeneration)
                  this.options.onActivityControl?.(control, generation);
              },
              onClientActivity: (activity) => {
                if (this.#accepting && generation === this.captureGeneration)
                  this.options.onClientActivity?.(activity, generation);
              },
            },
          ),
        catch: voiceErrorFailure,
      });
      this.handle = handle;
      this.startupTimer = this.options.clock.setTimeout(() => {
        if (!sawFirstFrame && generation === this.captureGeneration)
          Deferred.doneUnsafe(
            ready,
            Effect.fail(new VoiceRefusal({ message: 'Voice recorder did not produce its first PCM frame in time.' })),
          );
      }, this.options.firstFrameTimeoutMs ?? DEFAULT_FIRST_FRAME_TIMEOUT_MS);

      void handle.completion.then(
        (result) => {
          if (this.stopping || this.handle !== handle || generation !== this.captureGeneration) return;
          if (!sawFirstFrame) {
            Deferred.doneUnsafe(ready, Effect.fail(processError(result)));
            return;
          }
          this.recover();
        },
        (error: unknown) => {
          if (this.stopping || this.handle !== handle || generation !== this.captureGeneration) return;
          const recorderError = error instanceof Error ? error : new VoiceRefusal({ message: String(error) });
          if (!sawFirstFrame) Deferred.doneUnsafe(ready, Effect.fail(recorderError));
          else this.recover();
        },
      );

      yield* Deferred.await(ready);
      if (this.stopping || generation !== this.captureGeneration) return;
      this.setState('capturing');
      if (!this.stopping) this.#startLiveness(generation);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          this.#startupReadiness = undefined;
          this.clearStartup();
        }),
      ),
    );
  }

  private recover(): void {
    if (this.stopping || this.recovery) return;
    const completed = Deferred.makeUnsafe<void>();
    this.recovery = completed;
    const recover = Effect.gen({ self: this }, function* () {
      this.clearLiveness();
      this.setState('recovering');
      yield* this.#releaseFailedRecorder();
      if (this.stopping) return;
      this.#recordGap();
      this.#recoveryAttempts++;
      yield* this.launchWithRecovery();
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          if (this.stopping || this.recoveryExhaustionReported) return;
          this.recoveryExhaustionReported = true;
          this.options.onRecoveryExhausted?.(
            captureError(voiceBoundaryCause(Cause.squash(cause))),
            this.captureGeneration,
          );
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          this.recovery = undefined;
          Deferred.doneUnsafe(completed, Effect.void);
        }),
      ),
    );
    Effect.runCallbackWith(Context.empty())(recover);
  }

  private appendCompleteSamples(pcm: Uint8Array, captureGeneration: number): number {
    const completeBytes = pcm.length - (pcm.length % PCM_BYTES_PER_SAMPLE);
    if (completeBytes > 0 && this.options.shouldPersistPcm?.(captureGeneration) !== false)
      this.options.spool.append(pcm.subarray(0, completeBytes));
    return pcm.length - completeBytes;
  }

  #recordGap(): void {
    this.options.spool.recordGap();
    this.options.onGap?.(this.options.spool.snapshotManifest().gapCount);
  }

  #startLiveness(generation: number): void {
    this.clearLiveness();
    this.lastFrameAt = this.options.clock.now();
    this.livenessTimer = this.options.clock.setInterval(() => {
      if (this.stopping || generation !== this.captureGeneration) return;
      const staleMs = this.options.staleFrameMs ?? DEFAULT_STALE_FRAME_MS;
      if (this.options.clock.now() - this.lastFrameAt > staleMs) this.recover();
    }, this.options.livenessCheckMs ?? DEFAULT_LIVENESS_CHECK_MS);
  }

  private clearStartup(): void {
    if (this.startupTimer === undefined) return;
    this.options.clock.clear(this.startupTimer);
    this.startupTimer = undefined;
  }

  private clearLiveness(): void {
    if (this.livenessTimer === undefined) return;
    this.options.clock.clear(this.livenessTimer);
    this.livenessTimer = undefined;
  }

  private setState(state: CaptureSessionState): void {
    if (this.currentState === state) return;
    this.currentState = state;
    this.options.onStateChange?.(state);
  }
}
