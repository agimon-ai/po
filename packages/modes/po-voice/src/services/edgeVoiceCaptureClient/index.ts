import { Context, Deferred, Effect } from 'effect';

import { voiceBoundaryFailure } from '../../dataTypes/voiceBoundaryFailure';
import type { IVoiceMediaHostConnection } from '../../types';
import type { VoiceMediaCaptureActivity } from '../../types/clientMedia';
import type { IManualTranscriptionService } from '../../types/manualTranscription';
import { ClientPcmAudioRecorder } from '../clientMedia';
import { SystemClock } from '../clock';
import { NarrationBargeInMonitor } from '../narrationBargeIn';
import { encodePcm16Wav, PCM_FRAME_BYTES, PCM_FRAME_MS } from '../pcm';
import { analyzePcm16 } from '../transcriptionCoordinator';
import { TurnTranscriber } from '../turnTranscriber';
import { calculatePcmFrameDbfs } from '../vad';
import { copyAudio, joinAudio } from '../voiceBytes';
import type { BeginVoiceCaptureInput, VoiceWorkerClientOptions } from '../voiceWorkerClient/sync';
import {
  VOICE_WORKER_PROTOCOL_VERSION,
  type VoiceCandidateOutcome,
  type VoiceFinalizeReason,
  type VoiceWorkerEventPayload,
} from '../voiceWorkerProtocol';

const runCapture = Effect.runPromiseWith(Context.empty());
const MAX_CAPTURE_MS = 300_000;
const PCM_BYTES_PER_MS = 32;
const MAX_PCM_BYTES = MAX_CAPTURE_MS * PCM_BYTES_PER_MS;
const FIRST_FRAME_TIMEOUT_MS = 25_000;

// Count PCM time, not poll time. Keep no second copy of the bounded capture buffer.
class EdgeHostActivityDetector {
  private onsetMs = 0;
  private silenceMs = 0;
  private speaking = false;
  private ended = false;

  constructor(private readonly hangoverMs: number) {}

  promote(): void {
    this.speaking = true;
    this.silenceMs = 0;
  }

  push(frame: Uint8Array): 'speech' | 'endpoint' | undefined {
    if (this.ended) return;
    if (calculatePcmFrameDbfs(frame) >= -42) {
      this.silenceMs = 0;
      this.onsetMs += PCM_FRAME_MS;
      if (!this.speaking && this.onsetMs >= 100) {
        this.speaking = true;
        return 'speech';
      }
    } else {
      this.onsetMs = 0;
      this.silenceMs += PCM_FRAME_MS;
      if (this.speaking && this.silenceMs >= this.hangoverMs) {
        this.ended = true;
        return 'endpoint';
      }
    }
    return;
  }
}

interface Capture {
  detector?: EdgeHostActivityDetector;
  input: BeginVoiceCaptureInput;
  abort: AbortController;
  chunks: Uint8Array[];
  bytes: number;
  speech: boolean;
  finalized: boolean;
  revision: number;
  activity?: VoiceMediaCaptureActivity;
  recording?: ReturnType<ClientPcmAudioRecorder['start']>;
  bargeIn: NarrationBargeInMonitor;
  overlapMs: number;
  bargeClassifierBaselineMs: number;
  bargeClassifierEpoch?: number;
  monitoring: AbortController;
  firstFrame: Deferred.Deferred<void>;
}

/** The browser owns capture and may supply VAD; the Worker owns bounded utterances and candidate acknowledgement. */
export class EdgeVoiceCaptureClient {
  private active: Capture | undefined;
  private closed = false;
  private releaseBarrier: Promise<void> | undefined;
  private shutdownBarrier: Promise<void> | undefined;
  private sequence = 0;
  private playback:
    | {
        sessionId: string;
        generation: number;
        text: string;
        startPhrases: readonly string[];
        stopPhrases: readonly string[];
      }
    | undefined;
  private readonly recorder: ClientPcmAudioRecorder;
  private readonly transcriber = new TurnTranscriber(new SystemClock());

  constructor(
    private readonly options: VoiceWorkerClientOptions,
    media: IVoiceMediaHostConnection,
    private readonly speech: IManualTranscriptionService,
    private readonly roleSignal?: () => AbortSignal,
  ) {
    this.recorder = new ClientPcmAudioRecorder(media);
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('Voice capture is closed.');
  }

  beginCapture(input: BeginVoiceCaptureInput): void {
    if (this.closed) return;
    if (this.active) this.cancelCapture(this.active.input.sessionId, this.active.input.captureId);
    if (!Number.isSafeInteger(input.maxDurationMs) || input.maxDurationMs < 1 || input.maxDurationMs > MAX_CAPTURE_MS) {
      this.publish({
        kind: 'failure',
        sessionId: input.sessionId,
        captureId: input.captureId,
        code: 'invalid_capture_limit',
        recoverable: false,
      });
      return;
    }
    const capture: Capture = {
      input,
      abort: new AbortController(),
      monitoring: new AbortController(),
      firstFrame: Deferred.makeUnsafe<void>(),
      chunks: [],
      bytes: 0,
      speech: false,
      finalized: false,
      revision: 0,
      overlapMs: 0,
      bargeClassifierBaselineMs: 0,
      bargeIn: new NarrationBargeInMonitor({
        transcribe: (probe, signal) =>
          runCapture(
            this.transcriber
              .transcribeEffect({
                transcribe: async (owned) =>
                  (await this.speech.transcribe(encodePcm16Wav(probe.pcm), 'audio/wav', owned)).transcript,
                signal,
                timeoutMs: 5_000,
              })
              .pipe(Effect.map((outcome) => (outcome.kind === 'success' ? outcome.transcript : ''))),
          ),
        onEvidence: (generation, decision) => {
          if (!this.current(capture) || this.playback?.generation !== generation) return;
          this.publish({
            kind: 'barge-in-evidence',
            ...this.identity(capture),
            playbackGeneration: generation,
            evidence: decision.evidence,
          });
        },
      }),
    };
    this.active = capture;
    const role = this.roleSignal?.();
    if (role?.aborted) return this.fail(capture, 'capture_role_revoked');
    role?.addEventListener('abort', () => this.fail(capture, 'capture_role_revoked'), {
      once: true,
      signal: capture.abort.signal,
    });
    this.beginPlaybackMonitor(capture);
    this.publish({ kind: 'capture-state', ...this.identity(capture), state: 'starting' });
    if (this.releaseBarrier) {
      void this.releaseBarrier.then(
        () => this.startRecording(capture),
        () => this.fail(capture, 'capture_release_failed'),
      );
    } else this.startRecording(capture);
  }

  private startRecording(capture: Capture): void {
    if (!this.current(capture) || capture.finalized) return;
    const { input } = capture;
    try {
      capture.recording = this.recorder.start(
        { mode: 'legacy', ...input.config },
        (frame) => this.frame(capture, frame),
        {
          capture: { mode: input.mode, activityControl: 'client', endpointSilenceMs: input.utteranceIdleMs },
          onActivityControl: (control) => {
            if (control === 'host' && input.mode === 'autonomous')
              capture.detector = new EdgeHostActivityDetector(input.utteranceIdleMs);
          },
          onClientActivity: (activity) => this.activity(capture, activity),
        },
      );
      this.monitor(capture, capture.recording.completion);
      this.publish({ kind: 'capture-state', ...this.identity(capture), state: 'listening' });
    } catch {
      this.fail(capture, 'capture_failed');
    }
  }

  finalizeCapture(sessionId: string, captureId: string, _reason: VoiceFinalizeReason): void {
    const capture = this.active;
    if (!capture || capture.input.sessionId !== sessionId || capture.input.captureId !== captureId || capture.finalized)
      return;
    capture.finalized = true;
    capture.monitoring.abort();
    capture.bargeIn.stop();
    void runCapture(this.finalize(capture), { signal: capture.abort.signal }).catch(() =>
      this.fail(capture, 'transcription_failed'),
    );
  }

  cancelCapture(sessionId: string, captureId: string): void {
    const capture = this.active;
    if (!capture || capture.input.sessionId !== sessionId || capture.input.captureId !== captureId) return;
    this.release(capture);
  }

  private release(capture: Capture): void {
    this.active = undefined;
    capture.abort.abort();
    capture.chunks.length = 0;
    capture.bargeIn.stop();
    capture.monitoring.abort();
    const recording = capture.recording;
    if (!recording) return;
    // Cancellation has no async return channel. Keep failed proof for shutdown too.
    const barrier = recording.abort().then(() => undefined);
    this.releaseBarrier = barrier;
    void barrier.then(
      () => {
        if (this.releaseBarrier === barrier) this.releaseBarrier = undefined;
      },
      () => this.options.onExhausted?.('error'),
    );
  }

  acknowledgeCandidate(sessionId: string, turnId: string, revision: number, outcome: VoiceCandidateOutcome): void {
    const capture = this.active;
    if (
      !capture ||
      capture.input.sessionId !== sessionId ||
      capture.input.turnId !== turnId ||
      capture.revision !== revision ||
      !capture.finalized ||
      outcome === 'retry'
    )
      return;
    this.active = undefined;
    capture.abort.abort();
    capture.chunks.length = 0;
    this.publish({ kind: 'candidate-acknowledged', ...this.identity(capture), revision, outcome });
  }

  setPlaybackState(
    sessionId: string,
    generation: number,
    active: boolean,
    reference?: { text: string; startPhrases?: readonly string[]; stopPhrases: readonly string[] },
  ): void {
    if (active && reference)
      this.playback = {
        sessionId,
        generation,
        text: reference.text,
        startPhrases: reference.startPhrases ?? [],
        stopPhrases: reference.stopPhrases,
      };
    else if (this.playback?.sessionId === sessionId && this.playback.generation === generation)
      this.playback = undefined;
    if (this.active && !this.active.finalized) {
      if (active) this.beginPlaybackMonitor(this.active);
      else this.active.bargeIn.finish(generation);
    }
  }

  confirmBargeIn(
    sessionId: string,
    captureId: string,
    turnId: string,
    generation: number,
    outcome: 'promote' | 'discard',
  ): void {
    const capture = this.active;
    if (
      !capture ||
      !this.current(capture) ||
      capture.finalized ||
      capture.input.sessionId !== sessionId ||
      capture.input.captureId !== captureId ||
      capture.input.turnId !== turnId ||
      this.playback?.generation !== generation
    )
      return;
    if (outcome === 'discard') {
      capture.bargeIn.discard(generation);
      return;
    }
    const pcm = capture.bargeIn.promote(generation);
    if (!pcm) return;
    this.append(capture, pcm);
    if (!this.current(capture)) return;
    capture.detector?.promote();
    capture.overlapMs += pcm.length / PCM_BYTES_PER_MS;
    capture.speech = true;
    this.publish({ kind: 'capture-state', ...this.identity(capture), state: 'speech' });
    if (capture.activity?.state === 'endpoint') this.publish({ kind: 'endpoint-reached', ...this.identity(capture) });
  }

  shutdown(_reason: 'session-shutdown' | 'extension-dispose'): Promise<void> {
    if (this.shutdownBarrier) return this.shutdownBarrier;
    this.closed = true;
    const capture = this.active;
    if (capture) this.release(capture);
    this.shutdownBarrier = this.releaseBarrier ?? Promise.resolve();
    return this.shutdownBarrier;
  }

  private current(capture: Capture): boolean {
    return this.active === capture && !capture.abort.signal.aborted && !this.closed;
  }
  private identity(capture: Capture) {
    const { sessionId, captureId, turnId } = capture.input;
    return { sessionId, captureId, turnId };
  }
  private publish(event: VoiceWorkerEventPayload): void {
    this.options.onEvent({ ...event, version: VOICE_WORKER_PROTOCOL_VERSION, sequence: ++this.sequence });
  }
  private monitor(capture: Capture, completion: Promise<{ code: number }>): void {
    const { signal } = capture.monitoring;
    const started = Deferred.await(capture.firstFrame).pipe(
      Effect.timeoutOrElse({
        duration: FIRST_FRAME_TIMEOUT_MS,
        orElse: () => Effect.sync(() => this.fail(capture, 'capture_client_timeout')),
      }),
    );
    const limit = Effect.delay(
      Effect.sync(() => {
        if (!this.current(capture) || capture.finalized) return;
        const { input } = capture;
        if (input.mode === 'manual') this.finalizeCapture(input.sessionId, input.captureId, 'duration-limit');
        else
          this.publish({
            kind: 'failure',
            ...this.identity(capture),
            code: 'capture_duration_limit',
            recoverable: true,
          });
      }),
      capture.input.maxDurationMs,
    );
    const record = Effect.tryPromise({ try: () => completion, catch: voiceBoundaryFailure }).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          if (result.code !== 0) this.fail(capture, 'capture_failed');
        }),
      ),
    );
    void runCapture(Effect.all([started, limit, record], { concurrency: 3, discard: true }), { signal }).catch(() => {
      if (!signal.aborted) this.fail(capture, 'capture_failed');
    });
  }
  private beginPlaybackMonitor(capture: Capture): void {
    if (this.playback?.sessionId !== capture.input.sessionId) return;
    capture.bargeClassifierBaselineMs = capture.activity?.echoDiscriminatedSpeechMs ?? 0;
    capture.bargeClassifierEpoch = capture.activity?.epoch;
    capture.bargeIn.begin(
      {
        generation: this.playback.generation,
        text: this.playback.text,
        startPhrases: this.playback.startPhrases,
        stopPhrases: this.playback.stopPhrases,
      },
      Date.now(),
    );
  }
  private append(capture: Capture, pcm: Uint8Array): void {
    if (capture.bytes + pcm.length > Math.min(MAX_PCM_BYTES, capture.input.maxDurationMs * PCM_BYTES_PER_MS)) {
      this.fail(capture, 'capture_audio_too_large');
      return;
    }
    capture.chunks.push(copyAudio(pcm));
    capture.bytes += pcm.length;
  }
  private frame(capture: Capture, frame: Uint8Array): void {
    if (!this.current(capture)) return;
    Deferred.doneUnsafe(capture.firstFrame, Effect.void);
    if (this.playback?.sessionId === capture.input.sessionId && !capture.bargeIn.confirmed) {
      if (!capture.finalized && frame.length === PCM_FRAME_BYTES) {
        const classified = Math.max(
          0,
          (capture.activity?.echoDiscriminatedSpeechMs ?? 0) - capture.bargeClassifierBaselineMs,
        );
        capture.bargeIn.observe(frame, Date.now(), undefined, classified, classified >= 120);
      }
      return;
    }
    this.append(capture, frame);
    if (!this.current(capture) || capture.finalized) return;
    const transition = capture.detector?.push(frame);
    if (transition === 'speech') {
      capture.speech = true;
      this.publish({ kind: 'capture-state', ...this.identity(capture), state: 'speech' });
    } else if (transition === 'endpoint') this.publish({ kind: 'endpoint-reached', ...this.identity(capture) });
  }
  private activity(capture: Capture, activity: VoiceMediaCaptureActivity): void {
    if (!this.current(capture) || capture.finalized) return;
    if (activity.epoch !== capture.bargeClassifierEpoch) {
      capture.bargeClassifierBaselineMs = 0;
      capture.bargeClassifierEpoch = activity.epoch;
    }
    capture.activity = activity;
    if (this.playback?.sessionId === capture.input.sessionId && !capture.bargeIn.confirmed) return;
    if (activity.state === 'speech' && !capture.speech) {
      capture.speech = true;
      this.publish({ kind: 'capture-state', ...this.identity(capture), state: 'speech' });
    }
    if (activity.state === 'endpoint' && capture.speech && capture.input.mode === 'autonomous')
      this.publish({ kind: 'endpoint-reached', ...this.identity(capture) });
  }
  private fail(capture: Capture, code: string): void {
    if (!this.current(capture)) return;
    this.cancelCapture(capture.input.sessionId, capture.input.captureId);
    this.publish({ kind: 'failure', ...this.identity(capture), code, recoverable: false });
  }
  private finalize(capture: Capture) {
    return Effect.gen({ self: this }, function* () {
      const recording = capture.recording;
      const remainder = recording
        ? yield* Effect.tryPromise({ try: () => recording.stop(), catch: voiceBoundaryFailure })
        : undefined;
      if (!this.current(capture)) return;
      if (remainder?.length) this.append(capture, remainder);
      if (!this.current(capture)) return;
      const pcm = joinAudio(capture.chunks, capture.bytes);
      capture.chunks.length = 0;
      const revision = ++capture.revision;
      this.publish({ kind: 'drained', ...this.identity(capture), revision });
      this.publish({ kind: 'capture-state', ...this.identity(capture), state: 'processing' });
      const summary = analyzePcm16(pcm);
      const outcome =
        summary.nonZeroSamples === 0 || (capture.input.mode === 'autonomous' && !capture.speech)
          ? { kind: 'empty' as const }
          : yield* this.transcriber.transcribeEffect({
              transcribe: async (signal) =>
                (await this.speech.transcribe(encodePcm16Wav(pcm), 'audio/wav', signal)).transcript,
              signal: capture.abort.signal,
              timeoutMs: capture.input.transcriptionTimeoutMs,
            });
      if (!this.current(capture)) return;
      if (outcome.kind === 'success') {
        this.publish({
          kind: 'transcript-candidate',
          ...this.identity(capture),
          revision,
          transcript: outcome.transcript,
          final: true,
          evidence: {
            durationMs: summary.durationMs,
            voicedMs: summary.voicedMs,
            rmsDbfs: summary.rmsDbfs,
            peakDbfs: summary.peakDbfs,
            signalVariationDb: summary.signalVariationDb,
            nonZeroRatio: summary.nonZeroRatio,
            classifierSpeechMs: capture.activity?.classifiedSpeechMs ?? 0,
            classifier: capture.detector ? 'energy' : 'client',
            gapCount: 0,
            playbackOverlapMs: capture.overlapMs,
          },
        });
      } else
        this.publish({
          kind: 'failure',
          ...this.identity(capture),
          revision,
          code:
            outcome.kind === 'empty'
              ? 'empty_transcript'
              : outcome.kind === 'timeout'
                ? 'transcription_timed_out'
                : outcome.code,
          recoverable: outcome.kind === 'empty',
        });
    });
  }
}
