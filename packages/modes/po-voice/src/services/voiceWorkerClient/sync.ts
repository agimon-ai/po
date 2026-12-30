import type { PoWorkerThreadsService } from '@agimon-ai/po-core/serverPlugin';
import { Context, Deferred, Effect, type Path, Result } from 'effect';

import { WorkerStartupError } from '../../dataTypes/voiceServiceErrors';
import type { IVoiceMediaHostConnection } from '../../types';
import type { VoiceLogger } from '../voiceLogger';
import { serveVoiceWorkerMedia } from '../voiceWorkerMedia/sync';
import {
  VOICE_WORKER_DRAIN_TIMEOUT_CAPABILITY,
  VOICE_WORKER_INTENTIONAL_BARGE_IN_CAPABILITY,
  VOICE_WORKER_PROTOCOL_VERSION,
  VOICE_WORKER_RANKED_BARGE_IN_CAPABILITY,
  VOICE_WORKER_TRANSCRIPTION_TIMEOUT_CAPABILITY,
  type VoiceCandidateOutcome,
  type VoiceFinalizeReason,
  type VoiceWorkerCaptureConfiguration,
  type VoiceWorkerCommandPayload,
  type VoiceWorkerEvent,
  type VoiceWorkerMode,
} from '../voiceWorkerProtocol';
import { type VoiceWorkerHandle, VoiceWorkerSupervisor } from '../voiceWorkerSupervisor';

export interface VoiceWorkerClientOptions {
  spoolDirectory: string;
  clientMedia?: IVoiceMediaHostConnection;
  environment?: Record<string, string | undefined>;
  activityHz?: number;
  shutdownTimeoutMs?: number;
  onEvent: (event: VoiceWorkerEvent) => void;
  canRestart?: () => boolean;
  onRestart?: (reason: 'error' | 'exit' | 'heartbeat') => void;
  onExhausted?: (reason: 'error' | 'exit' | 'heartbeat') => void;
  workerFactory?: () => VoiceWorkerHandle;
  workerThreads?: Pick<PoWorkerThreadsService, 'startVoiceWorker'>;
  workerUrlRuntime?: VoiceWorkerUrlRuntime;
  importUrl?: string | URL;
  logger?: VoiceLogger;
}

export interface VoiceWorkerUrlRuntime {
  readonly path: Pick<Path.Path, 'dirname' | 'join'>;
  readonly exists: (filePath: string) => boolean;
  readonly fileURLToPath: (url: string | URL) => string;
  readonly pathToFileURL: (filePath: string) => URL;
}

export interface BeginVoiceCaptureInput {
  sessionId: string;
  captureId: string;
  mode: VoiceWorkerMode;
  turnId: string;
  config: VoiceWorkerCaptureConfiguration;
  maxDurationMs: number;
  utteranceIdleMs: number;
  transcriptionTimeoutMs?: number;
}

interface ActiveVoiceCapture {
  input: BeginVoiceCaptureInput;
  phase: 'capturing' | 'finalization-requested' | 'frozen' | 'candidate-observed' | 'acknowledgement-pending';
  finalizeReason?: VoiceFinalizeReason;
  boundedDrain?: boolean;
  revision?: number;
  pendingAcknowledgement?: { revision: number; outcome: Exclude<VoiceCandidateOutcome, 'retry'> };
}

export function findVoiceWorkerUrl(importFileUrl: string | URL, runtime?: VoiceWorkerUrlRuntime): URL {
  if (!runtime) throw new Error('Voice worker lookup requires host path and filesystem access.');
  const importFilePath = runtime.fileURLToPath(importFileUrl);
  let directory = runtime.path.dirname(importFilePath);

  while (true) {
    const workerPath = runtime.path.join(directory, 'voiceWorker.mjs');
    if (runtime.exists(workerPath)) return runtime.pathToFileURL(workerPath);

    const parent = runtime.path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }

  throw new Error(`Cannot find voiceWorker.mjs by walking from ${importFilePath}.`);
}

function createHostWorker(
  mediaClosers: Set<() => Promise<void>>,
  workerThreads?: Pick<PoWorkerThreadsService, 'startVoiceWorker'>,
  workerUrlRuntime?: VoiceWorkerUrlRuntime,
  importUrl?: string | URL,
  clientMedia?: IVoiceMediaHostConnection,
  environment?: Record<string, string | undefined>,
  logger?: VoiceLogger,
): VoiceWorkerHandle {
  const startVoiceWorker = workerThreads?.startVoiceWorker;
  if (!startVoiceWorker) throw new Error('Voice worker requires an injected workerThreads service or workerFactory.');
  const workerUrl = importUrl
    ? findVoiceWorkerUrl(importUrl, workerUrlRuntime)
    : findVoiceWorkerUrl(import.meta.url, workerUrlRuntime);
  const env = { ...environment };
  const handle = startVoiceWorker({
    moduleUrl: workerUrl.href,
    environment: env,
    withMediaChannel: Boolean(clientMedia),
  });
  if (!clientMedia || !handle.mediaPort) return handle as VoiceWorkerHandle;
  const close = serveVoiceWorkerMedia(handle.mediaPort, clientMedia, logger);
  mediaClosers.add(close);
  const closeOnce = () => {
    void close();
  };
  handle.on('exit', closeOnce);
  handle.on('error', closeOnce);
  return Object.assign(handle, { closeMedia: close }) as VoiceWorkerHandle;
}

export class VoiceWorkerClient {
  private readonly options: VoiceWorkerClientOptions;
  private readonly supervisor: VoiceWorkerSupervisor;
  private sequence = 0;
  private started = false;
  private ready: Promise<void> | undefined;
  private readonly mediaClosers = new Set<() => Promise<void>>();
  private stopping = false;
  private shutdownBarrier: Promise<void> | undefined;
  private startup: Deferred.Deferred<void, WorkerStartupError> | undefined;
  private activeCapture: ActiveVoiceCapture | undefined;
  private activePlayback:
    | {
        sessionId: string;
        playbackGeneration: number;
        referenceText?: string;
        startPhrases?: readonly string[];
        stopPhrases?: readonly string[];
      }
    | undefined;
  private workerCapabilities = new Set<string>();
  private readyCount = 0;

  public constructor(options: VoiceWorkerClientOptions) {
    if (!options.spoolDirectory) throw new Error('Voice requires an admitted spool directory.');
    this.options = options;
    this.supervisor = new VoiceWorkerSupervisor({
      createWorker:
        options.workerFactory ??
        (() =>
          createHostWorker(
            this.mediaClosers,
            options.workerThreads,
            options.workerUrlRuntime,
            options.importUrl,
            options.clientMedia,
            options.environment,
            options.logger,
          )),
      ...(options.logger ? { logger: options.logger } : {}),
      onEvent: (event) => this.receive(event),
      onSpawn: () => this.initializeWorker(),
      // Never reacquire capture or restart a drain budget after a bounded stop.
      canRestart: () => !this.activeCapture?.boundedDrain && (options.canRestart?.() ?? true),
      ...(options.onRestart ? { onRestart: options.onRestart } : {}),
      onExhausted: (reason) => {
        const startup = this.startup;
        this.started = false;
        this.ready = undefined;
        this.startup = undefined;
        this.activeCapture = undefined;
        this.activePlayback = undefined;
        this.workerCapabilities.clear();
        this.readyCount = 0;
        if (startup)
          Deferred.doneUnsafe(
            startup,
            Effect.fail(new WorkerStartupError({ message: `Voice worker supervision exhausted after ${reason}.` })),
          );
        options.onExhausted?.(reason);
      },
    });
  }

  public start(): Promise<void> {
    if (this.stopping)
      return Promise.reject(new WorkerStartupError({ message: 'Voice worker shutdown is not confirmed.' }));
    if (this.ready) return this.ready;
    this.shutdownBarrier = undefined;
    this.started = true;
    const startup = Deferred.makeUnsafe<void, WorkerStartupError>();
    this.startup = startup;
    this.ready = Effect.runPromiseWith(Context.empty())(Deferred.await(startup));
    const ready = this.ready;
    try {
      this.supervisor.start();
    } catch (error) {
      this.started = false;
      Deferred.doneUnsafe(
        startup,
        Effect.fail(
          new WorkerStartupError({ message: error instanceof Error ? error.message : String(error), cause: error }),
        ),
      );
      this.ready = undefined;
      this.startup = undefined;
    }
    return ready;
  }

  public beginCapture(input: BeginVoiceCaptureInput): void {
    this.activeCapture = { input, phase: 'capturing' };
    this.sendBeginCapture(input);
  }

  public finalizeCapture(
    sessionId: string,
    captureId: string,
    reason: VoiceFinalizeReason,
    drainTimeoutMs?: number,
  ): void {
    if (this.activeCapture?.input.sessionId === sessionId && this.activeCapture.input.captureId === captureId) {
      this.activeCapture.finalizeReason = reason;
      if (drainTimeoutMs !== undefined) this.activeCapture.boundedDrain = true;
      if (this.activeCapture.phase === 'capturing') this.activeCapture.phase = 'finalization-requested';
    }
    this.send({
      kind: 'finalize-capture',
      sessionId,
      captureId,
      reason,
      ...(drainTimeoutMs !== undefined && this.workerCapabilities.has(VOICE_WORKER_DRAIN_TIMEOUT_CAPABILITY)
        ? { drainTimeoutMs }
        : {}),
    });
  }

  public cancelCapture(sessionId: string, captureId: string): void {
    if (this.activeCapture?.input.sessionId === sessionId && this.activeCapture.input.captureId === captureId)
      this.activeCapture = undefined;
    this.send({ kind: 'cancel-capture', sessionId, captureId });
  }

  public acknowledgeCandidate(
    sessionId: string,
    turnId: string,
    revision: number,
    outcome: VoiceCandidateOutcome,
  ): void {
    const active = this.activeCapture;
    if (
      outcome !== 'retry' &&
      active?.input.sessionId === sessionId &&
      active.input.turnId === turnId &&
      active.revision === revision &&
      (active.phase === 'candidate-observed' || active.phase === 'acknowledgement-pending')
    ) {
      active.phase = 'acknowledgement-pending';
      active.pendingAcknowledgement = { revision, outcome };
    }
    this.send({ kind: 'acknowledge-candidate', sessionId, turnId, revision, outcome });
  }

  public setPlaybackState(
    sessionId: string,
    playbackGeneration: number,
    active: boolean,
    reference?: { text: string; startPhrases: readonly string[]; stopPhrases: readonly string[] },
  ): void {
    if (active) {
      this.activePlayback = {
        sessionId,
        playbackGeneration,
        ...(reference
          ? {
              referenceText: reference.text,
              startPhrases: [...reference.startPhrases],
              stopPhrases: [...reference.stopPhrases],
            }
          : {}),
      };
    } else if (
      this.activePlayback?.sessionId === sessionId &&
      playbackGeneration >= this.activePlayback.playbackGeneration
    ) {
      this.activePlayback = undefined;
    }
    this.sendPlaybackState(sessionId, playbackGeneration, active, reference);
  }

  public confirmBargeIn(
    sessionId: string,
    captureId: string,
    turnId: string,
    playbackGeneration: number,
    outcome: 'promote' | 'discard',
  ): void {
    if (!this.workerCapabilities.has(VOICE_WORKER_RANKED_BARGE_IN_CAPABILITY)) return;
    this.send({ kind: 'confirm-barge-in', sessionId, captureId, turnId, playbackGeneration, outcome });
  }

  public shutdown(reason: 'session-shutdown' | 'extension-dispose'): Promise<void> {
    if (this.shutdownBarrier) return this.shutdownBarrier;
    this.stopping = true;
    const startup = this.startup;
    this.shutdownBarrier = Effect.runPromiseWith(Context.empty())(
      Effect.sync(() => {
        if (this.started) this.send({ kind: 'shutdown', reason });
      }).pipe(
        Effect.ensuring(
          Effect.promise(() => {
            this.started = false;
            this.ready = undefined;
            this.startup = undefined;
            this.activeCapture = undefined;
            this.activePlayback = undefined;
            this.workerCapabilities.clear();
            this.readyCount = 0;
            if (startup)
              Deferred.doneUnsafe(
                startup,
                Effect.fail(
                  new WorkerStartupError({ message: 'Voice worker startup was cancelled by ' + reason + '.' }),
                ),
              );
            return this.supervisor.stopGracefully(this.options.shutdownTimeoutMs ?? 2_000);
          }),
        ),
        Effect.ensuring(
          Effect.gen({ self: this }, function* () {
            const releases = yield* Effect.forEach(
              this.mediaClosers,
              (close) =>
                Effect.result(
                  Effect.tryPromise({
                    try: close,
                    catch: (cause) =>
                      new WorkerStartupError({ message: 'Voice worker capture release failed.', cause }),
                  }),
                ),
              { concurrency: 'unbounded' },
            );
            this.mediaClosers.clear();
            for (const release of releases) if (Result.isFailure(release)) return yield* Effect.die(release.failure);
          }),
        ),
        Effect.tap(() =>
          Effect.sync(() => {
            this.stopping = false;
          }),
        ),
      ),
    );
    return this.shutdownBarrier;
  }

  private receive(event: VoiceWorkerEvent): void {
    if (event.kind === 'ready') {
      const restarted = this.readyCount > 0;
      this.workerCapabilities = new Set(event.capabilities);
      this.readyCount += 1;
      if (this.startup) Deferred.doneUnsafe(this.startup, Effect.void);
      this.startup = undefined;
      if (restarted && this.options.canRestart?.() === false) {
        this.options.onExhausted?.('error');
        return;
      }
      if (restarted) this.resumeActiveCapture();
    } else if (event.kind === 'failure' && event.code === 'initialization_failed') {
      if (this.startup)
        Deferred.doneUnsafe(
          this.startup,
          Effect.fail(new WorkerStartupError({ message: 'Voice worker initialization failed.' })),
        );
    } else {
      this.observeCaptureProgress(event);
    }
    this.options.onEvent(event);
  }

  private resumeActiveCapture(): void {
    const active = this.activeCapture;
    if (active) {
      if (active.phase === 'capturing' || active.phase === 'finalization-requested' || active.phase === 'frozen')
        this.sendBeginCapture(active.input);
      if (active.phase === 'finalization-requested' && active.finalizeReason)
        this.send({
          kind: 'finalize-capture',
          sessionId: active.input.sessionId,
          captureId: active.input.captureId,
          reason: active.finalizeReason,
        });
      if (active.phase === 'acknowledgement-pending' && active.pendingAcknowledgement)
        this.send({
          kind: 'acknowledge-candidate',
          sessionId: active.input.sessionId,
          turnId: active.input.turnId,
          ...active.pendingAcknowledgement,
        });
    }
    const playback = this.activePlayback;
    if (playback)
      this.sendPlaybackState(
        playback.sessionId,
        playback.playbackGeneration,
        true,
        playback.referenceText
          ? {
              text: playback.referenceText,
              startPhrases: playback.startPhrases ?? [],
              stopPhrases: playback.stopPhrases ?? [],
            }
          : undefined,
      );
  }

  private observeCaptureProgress(event: VoiceWorkerEvent): void {
    const active = this.activeCapture;
    if (!active || !('sessionId' in event) || event.sessionId !== active.input.sessionId) return;
    if ('captureId' in event && event.captureId !== active.input.captureId) return;
    if ('turnId' in event && event.turnId !== active.input.turnId) return;
    if (event.kind === 'drained' && event.revision !== undefined && event.revision > 0) {
      active.phase = 'frozen';
      active.revision = event.revision;
      return;
    }
    if (
      (event.kind === 'transcript-candidate' || (event.kind === 'failure' && event.revision !== undefined)) &&
      active.revision === event.revision
    ) {
      active.phase = 'candidate-observed';
      return;
    }
    if (
      event.kind === 'candidate-acknowledged' &&
      active.phase === 'acknowledgement-pending' &&
      active.pendingAcknowledgement?.revision === event.revision &&
      active.pendingAcknowledgement.outcome === event.outcome
    )
      this.activeCapture = undefined;
  }

  private sendPlaybackState(
    sessionId: string,
    playbackGeneration: number,
    active: boolean,
    reference?: { text: string; startPhrases: readonly string[]; stopPhrases: readonly string[] },
  ): void {
    const supportsBargeIn = this.workerCapabilities.has(VOICE_WORKER_RANKED_BARGE_IN_CAPABILITY);
    const supportsIntentionalAddress = this.workerCapabilities.has(VOICE_WORKER_INTENTIONAL_BARGE_IN_CAPABILITY);
    this.send({
      kind: 'playback-state',
      sessionId,
      playbackGeneration,
      active,
      ...(active && reference && supportsBargeIn
        ? {
            referenceText: reference.text,
            ...(supportsIntentionalAddress ? { startPhrases: [...reference.startPhrases] } : {}),
            stopPhrases: [...reference.stopPhrases],
          }
        : {}),
    });
  }

  private sendBeginCapture(input: BeginVoiceCaptureInput): void {
    const { transcriptionTimeoutMs, ...compatibleInput } = input;
    this.send({
      kind: 'begin-capture',
      ...compatibleInput,
      ...(transcriptionTimeoutMs !== undefined &&
      this.workerCapabilities.has(VOICE_WORKER_TRANSCRIPTION_TIMEOUT_CAPABILITY)
        ? { transcriptionTimeoutMs }
        : {}),
    });
  }

  private initializeWorker(): void {
    this.send({
      kind: 'initialize',
      spoolDirectory: this.options.spoolDirectory,
      activityHz: this.options.activityHz ?? 8,
    });
  }

  private send(command: VoiceWorkerCommandPayload): void {
    if (!this.started) throw new Error('Voice worker client has not been started.');
    // During retirement, activeCapture and activePlayback are the replay source.
    if (!this.supervisor.running) return;
    this.supervisor.postMessage({
      ...command,
      version: VOICE_WORKER_PROTOCOL_VERSION,
      sequence: this.sequence,
    });
    this.sequence += 1;
  }
}
