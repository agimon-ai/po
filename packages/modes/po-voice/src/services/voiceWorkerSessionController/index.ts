import { type IPoConfigLoader, type ResolvedVoiceConfig } from '@agimon-ai/po-config/types';
import type { PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';
import { createPoTelemetry } from '@agimon-ai/po-core/telemetry';
import { Cause, Context, Effect } from 'effect';

import {
  rethrowVoiceCause,
  voiceBoundaryCause,
  type VoiceBoundaryFailure,
  voiceBoundaryFailure,
  voiceErrorFailure,
} from '../../dataTypes/voiceBoundaryFailure';
import type {
  IClock,
  IVoiceSessionController,
  TimerHandle,
  VoiceActivityUpdate,
  VoiceState,
  VoiceUi,
} from '../../types';
import { DEFAULT_TRANSCRIPTION_TIMEOUT_MS } from '../turnTranscriber';
import { sameDictationRegistration, type VoiceDictationDelivery } from '../voiceMediaHubChannel/dictation';
import type { VoiceWorkerAutoCaptureTelemetrySink } from '../voiceWorkerAutoCaptureController';
import type { BeginVoiceCaptureInput, VoiceWorkerClientOptions } from '../voiceWorkerClient/sync';
import type {
  VoiceCandidateOutcome,
  VoiceFinalizeReason,
  VoiceWorkerCaptureConfiguration,
  VoiceWorkerEvent,
} from '../voiceWorkerProtocol';
import {
  defaultSpoolDirectory,
  type SessionControllerHarnessOptions,
  type SessionControllerPath,
  terminalConfig,
} from './sync';

export type { SessionControllerHarnessOptions, SessionControllerPath };

const executeController = Effect.runPromiseWith(Context.empty());
const runController = <A>(effect: Effect.Effect<A, VoiceBoundaryFailure>): Promise<A> =>
  executeController(effect).catch(rethrowVoiceCause);
const controllerIo = (action: () => void | Promise<void>) =>
  Effect.tryPromise({
    try: () => Promise.resolve(action()),
    catch: voiceBoundaryFailure,
  });
const STATUS_KEY = 'po-voice';
const ACTIVITY_INTERVAL_MS = 120;
const MAX_RECORDING_MS = 300_000;

function identifier(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

function workerConfiguration(config: ResolvedVoiceConfig): VoiceWorkerCaptureConfiguration {
  return {
    engine: config.engine,
    language: config.language,
    recorder: { ...config.recorder },
    adapters: { ...config.adapters },
  };
}

export interface VoiceWorkerSessionClient {
  start(): Promise<void>;
  beginCapture(input: BeginVoiceCaptureInput): void;
  finalizeCapture(sessionId: string, captureId: string, reason: VoiceFinalizeReason): void;
  cancelCapture(sessionId: string, captureId: string): void;
  acknowledgeCandidate(sessionId: string, turnId: string, revision: number, outcome: VoiceCandidateOutcome): void;
  setPlaybackState?(
    sessionId: string,
    playbackGeneration: number,
    active: boolean,
    reference?: { text: string; stopPhrases: readonly string[] },
  ): void;
  confirmBargeIn?(
    sessionId: string,
    captureId: string,
    turnId: string,
    playbackGeneration: number,
    outcome: 'promote' | 'discard',
  ): void;
  shutdown(reason: 'session-shutdown'): Promise<void>;
}

export type VoiceWorkerSessionClientFactory = (options: VoiceWorkerClientOptions) => VoiceWorkerSessionClient;

export class VoiceWorkerSessionController implements IVoiceSessionController {
  private currentState: VoiceState = 'idle';
  private client: VoiceWorkerSessionClient | undefined;
  private config: ResolvedVoiceConfig | undefined;
  private sessionId = identifier('session');
  private captureId: string | undefined;
  private turnId: string | undefined;
  private startedAt = 0;
  #generation = 0;
  private activityFrame = 0;
  private activityTimer: TimerHandle | undefined;
  private readonly telemetry: VoiceWorkerAutoCaptureTelemetrySink;

  private registration?: PoHubMediaRegistration;
  private delivering = false;
  private activeUi: VoiceUi | undefined;
  private sessionCwd: string | undefined;

  public constructor(
    private readonly configs: IPoConfigLoader,
    private readonly clock: IClock,
    private readonly clientFactory?: VoiceWorkerSessionClientFactory,
    private readonly options?: {
      dictation?: VoiceDictationDelivery;
      loadConfig?(): ResolvedVoiceConfig;
      spoolDirectory?: string;
      path?: SessionControllerPath;
      harness?: SessionControllerHarnessOptions;
      environment: Record<string, string | undefined>;
      telemetry?: VoiceWorkerAutoCaptureTelemetrySink;
    },
  ) {
    this.telemetry =
      options?.telemetry ??
      createPoTelemetry({
        serviceName: 'po-voice',
        packageName: '@agimon-ai/po-voice',
        env: options?.environment ?? {},
        enableLogs: true,
        enableTraces: true,
      });
  }

  public get state(): VoiceState {
    return this.currentState;
  }

  public setSessionCwd(cwd: string): void {
    this.sessionCwd = cwd;
  }

  public toggle(ui: VoiceUi, registration?: PoHubMediaRegistration): Promise<void> {
    return runController(
      Effect.gen({ self: this }, function* () {
        const dictation = this.options?.dictation;
        if (dictation) {
          if (!registration) throw new Error('Manual dictation requires an authenticated media registration.');
          const failure = dictation.failure(registration);
          if (failure) throw new Error(failure.reason);
          if (this.registration && !sameDictationRegistration(this.registration, registration)) {
            throw new Error('registration_rotated');
          }
          this.registration ??= Object.freeze({ ...registration });
        }
        // Each RPC command receives a new UI bridge. Worker events arrive after the
        // command that started capture has returned, so they must use the bridge from
        // the latest toggle (normally the explicit stop) rather than the stale starter.
        this.activeUi = ui;
        if (this.currentState === 'transcribing') {
          ui.notify('Voice transcription is already running', 'info');
          return;
        }
        if (this.currentState === 'recording') {
          this.#finalize(ui);
          return;
        }
        yield* this.#begin(ui);
      }),
    );
  }

  public shutdown(ui?: VoiceUi): Promise<void> {
    return runController(
      Effect.gen({ self: this }, function* () {
        this.#generation += 1;
        this.clearActivity();
        const client = this.client;
        const captureId = this.captureId;
        this.activeUi = undefined;
        yield* Effect.sync(() => {
          if (client && captureId) client.cancelCapture(this.sessionId, captureId);
        }).pipe(
          Effect.ensuring(client ? Effect.promise(() => client.shutdown('session-shutdown')) : Effect.void),
          Effect.ensuring(
            Effect.sync(() => {
              if (this.client !== client) return;
              this.client = undefined;
              this.reset(ui);
            }),
          ),
          Effect.ensuring(Effect.promise(() => this.telemetry.shutdown())),
        );
      }),
    );
  }

  #loadTerminalConfig(): Promise<ResolvedVoiceConfig> {
    return terminalConfig(
      this.configs,
      this.sessionCwd ?? this.options?.environment.PI_PROJECT_ROOT,
      this.options?.harness
        ? { ...this.options.harness, environment: this.options.harness.environment ?? this.options.environment }
        : undefined,
    );
  }

  readonly #begin = Effect.fnUntraced(function* (this: VoiceWorkerSessionController, ui: VoiceUi) {
    const generation = this.#generation + 1;
    this.#generation = generation;
    yield* Effect.gen({ self: this }, function* () {
      const config =
        this.options?.loadConfig?.() ??
        (yield* Effect.tryPromise({
          try: () => this.#loadTerminalConfig(),
          catch: voiceErrorFailure,
        }));
      const captureId = identifier('capture');
      const turnId = identifier('turn');
      const client = this.client ?? this.#createClient();
      this.client = client;
      yield* controllerIo(() => client.start());
      if (generation !== this.#generation) return;
      const failure = this.registration && this.options?.dictation?.failure(this.registration);
      if (failure) return yield* voiceBoundaryFailure(new Error(failure.reason));
      this.config = config;
      this.captureId = captureId;
      this.turnId = turnId;
      this.startedAt = this.clock.now();
      this.currentState = 'recording';
      this.startActivity(ui);
      client.beginCapture({
        sessionId: this.sessionId,
        captureId,
        turnId,
        mode: 'manual',
        config: workerConfiguration(config),
        maxDurationMs: MAX_RECORDING_MS,
        utteranceIdleMs: config.autoCapture?.utteranceIdleMs ?? 3_000,
        transcriptionTimeoutMs: config.autoCapture?.transcriptionTimeoutMs ?? DEFAULT_TRANSCRIPTION_TIMEOUT_MS,
      });
      void this.telemetry.recordEvent('po_voice.recording_started', {
        engine: config.engine,
        outcome: 'started',
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.gen({ self: this }, function* () {
          const error = voiceBoundaryCause(Cause.squash(cause));
          yield* controllerIo(() =>
            this.telemetry.recordError('po_voice.recording_failed', error, { outcome: 'failed' }),
          );
          if (generation !== this.#generation) return;
          this.reset(ui);
          ui.notify(error instanceof Error ? error.message : String(error), 'error');
        }),
      ),
    );
  });

  #finalize(ui: VoiceUi): void {
    if (!this.client || !this.captureId || this.currentState !== 'recording') return;
    this.currentState = 'transcribing';
    this.startActivity(ui);
    this.client.finalizeCapture(this.sessionId, this.captureId, 'explicit-stop');
    void this.telemetry.recordEvent('po_voice.transcription_started', {
      engine: this.config?.engine ?? 'unknown',
      duration_ms: Math.max(0, this.clock.now() - this.startedAt),
    });
  }

  #createClient(): VoiceWorkerSessionClient {
    if (!this.clientFactory) throw new Error('Voice requires an injected capture client.');
    const withUi = (action: (ui: VoiceUi) => void): void => {
      if (this.client === client && this.activeUi !== undefined) action(this.activeUi);
    };
    const environment = this.options?.environment ?? {};
    const client = this.clientFactory({
      environment,
      spoolDirectory:
        this.options?.spoolDirectory ??
        defaultSpoolDirectory(environment, this.options?.path ?? this.options?.harness?.path),
      canRestart: () => {
        const dictation = this.options?.dictation;
        return !dictation || (!!this.activeUi && !!this.registration && !dictation.failure(this.registration));
      },
      onEvent: (event) => withUi((ui) => this.receive(event, ui)),
      onExhausted: () =>
        withUi((ui) => {
          ui.notify('Voice worker stopped responding', 'error');
          this.reset(ui);
        }),
    });
    return client;
  }

  private receive(event: VoiceWorkerEvent, ui: VoiceUi): void {
    if ('sessionId' in event && event.sessionId !== this.sessionId) return;
    if ('captureId' in event && event.captureId !== undefined && event.captureId !== this.captureId) return;
    if ('turnId' in event && event.turnId !== undefined && event.turnId !== this.turnId) return;
    if (this.delivering) return;
    const dictation = this.options?.dictation;
    const failure = this.registration && dictation?.failure(this.registration);
    if (failure) {
      const capture = this.captureId;
      this.reset(ui);
      if (capture) this.client?.cancelCapture(this.sessionId, capture);
      ui.notify(failure.reason, 'error');
      return;
    }
    if (event.kind === 'capture-state') {
      if (event.state === 'processing' || event.state === 'draining') {
        this.currentState = 'transcribing';
        this.startActivity(ui);
      }
      return;
    }
    if (event.kind === 'transcript-candidate') {
      if (event.turnId !== this.turnId || !event.final) return;
      if (dictation) {
        if (!this.registration) return;
        const registration = this.registration;
        this.delivering = true;
        this.currentState = 'transcribing';
        void dictation.deliver(registration, event.transcript).then((result) => {
          if (this.registration !== registration || this.turnId !== event.turnId || !this.activeUi) return;
          const error = dictation.failure(registration) ?? (!result.delivered ? result : undefined);
          if (error) {
            this.client?.acknowledgeCandidate(event.sessionId, event.turnId, event.revision, 'discarded');
            ui.notify(error.reason, 'error');
            this.reset(ui);
          } else this.commit(event, ui);
        });
        return;
      }
      if (ui.appendText) ui.appendText(event.transcript);
      else {
        const draft = ui.getEditorText?.() ?? '';
        ui.setEditorText?.(`${draft}${draft && !/\s$/u.test(draft) ? ' ' : ''}${event.transcript}`);
      }
      this.commit(event, ui);
      return;
    }
    if (event.kind !== 'failure') return;
    if (event.code === 'empty_transcript' && event.revision !== undefined && event.sessionId && event.turnId) {
      this.client?.acknowledgeCandidate(event.sessionId, event.turnId, event.revision, 'discarded');
      ui.notify('Voice transcription was empty', 'info');
      void this.telemetry.recordEvent('po_voice.transcription_finished', {
        engine: this.config?.engine ?? 'unknown',
        duration_ms: Math.max(0, this.clock.now() - this.startedAt),
        result_characters: 0,
        outcome: 'empty',
      });
    } else {
      // The worker keeps a failed capture active until told otherwise; release it so the next recording can begin.
      if (this.captureId && event.captureId === this.captureId)
        this.client?.cancelCapture(this.sessionId, this.captureId);
      ui.notify(`Voice processing failed: ${event.code}`, 'error');
    }
    this.reset(ui);
  }

  private commit(event: Extract<VoiceWorkerEvent, { kind: 'transcript-candidate' }>, ui: VoiceUi): void {
    this.client?.acknowledgeCandidate(event.sessionId, event.turnId, event.revision, 'committed');
    void this.telemetry.recordEvent('po_voice.transcription_finished', {
      engine: this.config?.engine ?? 'unknown',
      duration_ms: Math.max(0, this.clock.now() - this.startedAt),
      result_characters: event.transcript.length,
      outcome: 'completed',
    });
    this.reset(ui);
  }

  private startActivity(ui: VoiceUi): void {
    this.clearActivity();
    this.activityFrame = 0;
    this.publishActivity(ui);
    this.activityTimer = this.clock.setInterval(() => {
      this.activityFrame += 1;
      this.publishActivity(ui);
    }, ACTIVITY_INTERVAL_MS);
  }

  private publishActivity(ui: VoiceUi): void {
    if (this.currentState === 'idle') return;
    const update: VoiceActivityUpdate = {
      state: this.currentState,
      frameIndex: this.activityFrame,
      ...(this.currentState === 'recording'
        ? { elapsedSeconds: Math.max(0, Math.floor((this.clock.now() - this.startedAt) / 1_000)) }
        : {}),
    };
    ui.setIndicator(update);
    ui.setStatus(STATUS_KEY, this.currentState === 'recording' ? 'voice: recording' : 'voice: transcribing');
  }

  private clearActivity(): void {
    if (this.activityTimer) this.clock.clear(this.activityTimer);
    this.activityTimer = undefined;
  }

  private reset(ui?: VoiceUi): void {
    this.clearActivity();
    this.registration = undefined;
    this.delivering = false;
    this.activeUi = undefined;
    this.config = undefined;
    this.captureId = undefined;
    this.turnId = undefined;
    this.currentState = 'idle';
    this.activityFrame = 0;
    ui?.setIndicator(undefined);
    ui?.setStatus(STATUS_KEY, undefined);
  }
}
