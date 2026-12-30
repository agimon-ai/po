import { resolveVoiceConfig } from '@agimon-ai/po-config/config';
import { type IPoConfigLoader, type ResolvedVoiceConfig } from '@agimon-ai/po-config/types';
import { createPoTelemetry } from '@agimon-ai/po-core/telemetry';
import { PO_VOICE_SOURCE as VOICE_SOURCE } from '@agimon-ai/po-core/voiceTools';
import { Context, Effect } from 'effect';

import {
  STATUS_KEY,
  MAX_RECORDING_MS,
  ACTIVITY_INTERVAL_MS,
  INFO_NOTIFICATION,
  ERROR_NOTIFICATION,
  RECORDING_REQUESTED_EVENT,
  RECORDING_STARTED_EVENT,
  RECORDING_FAILED_EVENT,
  RECORDING_FINISHED_EVENT,
  TRANSCRIPTION_STARTED_EVENT,
  TRANSCRIPTION_FINISHED_EVENT,
  TRANSCRIPTION_FAILED_EVENT,
  IDLE_STATE,
  RECORDING_STATE,
  TRANSCRIBING_STATE,
} from '../../constants/voiceRuntime';
import { VoiceRecordingError } from '../../dataTypes/voiceServiceErrors';
import { formatVoiceActivity } from '../../models/voiceActivity';
import {
  type IAudioAnalyzer,
  type IAudioRecorder,
  type IClock,
  type ITemporaryWorkspace,
  type ITranscriberRegistry,
  type IVoiceSessionController,
  type RecordingHandle,
  type SelectedTranscriber,
  type TimerHandle,
  type VoiceActivityUpdate,
  type VoiceState,
  type VoiceUi,
} from '../../types';
import { defaultVoiceLogger, type VoiceLogger } from '../voiceLogger';

const run = Effect.runPromiseWith(Context.empty());
const recordingError = (cause: unknown) =>
  new VoiceRecordingError({ message: cause instanceof Error ? cause.message : String(cause), cause });
const recordingIo = <A>(operation: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: operation, catch: recordingError });

export class VoiceSessionController implements IVoiceSessionController {
  private currentState: VoiceState = IDLE_STATE;
  private recording?: RecordingHandle;
  private workspace?: string;
  private config?: ResolvedVoiceConfig;
  private selected?: SelectedTranscriber;
  private startedAt = 0;
  private activityFrame = 0;
  private transcription?: AbortController;
  private activityTimer?: TimerHandle;
  private limitTimer?: TimerHandle;
  private readonly telemetry: ReturnType<typeof createPoTelemetry>;
  readonly #analyzer: IAudioAnalyzer;
  constructor(
    private readonly configs: IPoConfigLoader,
    private readonly clock: IClock,
    private readonly workspaces: ITemporaryWorkspace,
    private readonly recorder: IAudioRecorder,
    analyzer: IAudioAnalyzer,
    private readonly registry: ITranscriberRegistry,
    private readonly environment: Readonly<Record<string, string | undefined>> = {},
    readonly logger: VoiceLogger = defaultVoiceLogger,
  ) {
    this.#analyzer = analyzer;
    this.telemetry = createPoTelemetry({
      serviceName: STATUS_KEY,
      packageName: VOICE_SOURCE,
      env: this.environment,
      enableLogs: true,
      enableTraces: true,
    });
  }
  get state(): VoiceState {
    return this.currentState;
  }
  toggle(ui: VoiceUi): Promise<void> {
    if (this.currentState === TRANSCRIBING_STATE) {
      ui.notify('Voice transcription is already running', INFO_NOTIFICATION);
      return Promise.resolve();
    }
    if (this.currentState === RECORDING_STATE) return this.stopAndTranscribe(ui);
    return run(this.startRecording(ui));
  }
  private startRecording(ui: VoiceUi) {
    return Effect.try({
      try: () => {
        const projectRoot = this.environment.PI_PROJECT_ROOT ?? '';
        const loaded = this.configs.load(projectRoot).voice;
        if (!loaded)
          throw new VoiceRecordingError({ message: 'Voice is not configured in the Pi agent configuration.' });
        const config = resolveVoiceConfig(loaded);
        this.recorder.preflight(config);
        const selected = this.registry.select(config);
        void this.telemetry.recordEvent(RECORDING_REQUESTED_EVENT, {
          engine: selected.adapter.engine,
          mode: config.language,
        });
        const workspace = this.workspaces.create();
        this.workspace = workspace;
        this.recording = this.recorder.start(config, workspace);
        this.config = config;
        this.selected = selected;
        this.currentState = RECORDING_STATE;
        this.startedAt = this.clock.now();
        this.startActivity(ui);
        this.limitTimer = this.clock.setTimeout(() => {
          void this.stopAndTranscribe(ui);
        }, MAX_RECORDING_MS);
        void this.telemetry.recordEvent(RECORDING_STARTED_EVENT, {
          engine: selected.adapter.engine,
          outcome: 'started',
        });
      },
      catch: recordingError,
    }).pipe(
      Effect.catch((error) =>
        Effect.gen({ self: this }, function* () {
          const started = this.recording;
          if (started)
            yield* recordingIo(() => started.abort()).pipe(
              Effect.catch((abortError) =>
                Effect.sync(() => this.logger.warn(abortError.message || 'Voice recording abort failed.')),
              ),
            );
          this.reset(ui);
          yield* Effect.promise(() => this.telemetry.recordError(RECORDING_FAILED_EVENT, error, { outcome: 'failed' }));
          ui.notify(error.message, ERROR_NOTIFICATION);
        }),
      ),
    );
  }
  private startActivity(ui: VoiceUi): void {
    this.activityFrame = 0;
    this.publishActivity(ui);
    this.activityTimer = this.clock.setInterval(() => {
      this.activityFrame += 1;
      this.publishActivity(ui);
    }, ACTIVITY_INTERVAL_MS);
  }
  private publishActivity(ui: VoiceUi): void {
    if (this.currentState === IDLE_STATE) return;
    const update: VoiceActivityUpdate = {
      state: this.currentState,
      frameIndex: this.activityFrame,
      ...(this.currentState === RECORDING_STATE
        ? { elapsedSeconds: Math.max(0, Math.floor((this.clock.now() - this.startedAt) / 1_000)) }
        : {}),
    };
    ui.setIndicator(update);
    ui.setStatus(STATUS_KEY, formatVoiceActivity(update).statusText);
  }
  private async stopAndTranscribe(ui: VoiceUi): Promise<void> {
    const recording = this.recording;
    const workspace = this.workspace;
    const config = this.config;
    const selected = this.selected;
    if (!recording || !workspace || !config || !selected || this.currentState !== RECORDING_STATE) return;
    this.clearTimers();
    const recordingStartedAt = this.startedAt;
    this.currentState = TRANSCRIBING_STATE;
    this.startActivity(ui);
    void this.telemetry.recordEvent(TRANSCRIPTION_STARTED_EVENT, {
      engine: selected.adapter.engine,
      duration_ms: Math.max(0, this.clock.now() - recordingStartedAt),
    });
    const controller = new AbortController();
    this.transcription = controller;
    const program = Effect.gen({ self: this }, function* () {
      yield* recordingIo(() => recording.stop());
      const recordingDurationMs = Math.max(0, this.clock.now() - recordingStartedAt);
      const analysis = yield* Effect.try({
        try: () => this.#analyzer.analyze(recording.filePath),
        catch: recordingError,
      });
      if (analysis.silent) {
        yield* Effect.promise(() =>
          this.telemetry.recordEvent(TRANSCRIPTION_FINISHED_EVENT, {
            engine: selected.adapter.engine,
            duration_ms: recordingDurationMs,
            silence: true,
            outcome: 'empty',
          }),
        );
        ui.notify('No speech detected', INFO_NOTIFICATION);
        return;
      }
      const transcription = yield* recordingIo((signal) =>
        selected.adapter.transcribe({
          audioPath: recording.filePath,
          workspace,
          config: selected.config,
          language: config.language,
          signal,
        }),
      );
      const transcript = (typeof transcription === 'string' ? transcription : transcription.transcript).trim();
      if (transcript) {
        const draft = ui.getEditorText?.() ?? '';
        ui.setEditorText?.(draft + (draft && !/\s$/.test(draft) ? ' ' : '') + transcript);
      }
      yield* Effect.promise(() =>
        this.telemetry.recordEvent(TRANSCRIPTION_FINISHED_EVENT, {
          engine: selected.adapter.engine,
          duration_ms: recordingDurationMs,
          empty: !transcript,
          outcome: transcript ? 'completed' : 'empty',
        }),
      );
      if (!transcript) ui.notify('Voice transcription was empty', INFO_NOTIFICATION);
    }).pipe(
      Effect.catch((error) =>
        Effect.gen({ self: this }, function* () {
          yield* Effect.promise(() =>
            this.telemetry.recordError(TRANSCRIPTION_FAILED_EVENT, error, {
              engine: selected.adapter.engine,
              duration_ms: Math.max(0, this.clock.now() - recordingStartedAt),
            }),
          );
          ui.notify(error.message, ERROR_NOTIFICATION);
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (this.transcription === controller) {
            this.transcription = undefined;
            this.reset(ui);
          }
        }),
      ),
    );
    try {
      await run(program, { signal: controller.signal });
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    }
  }
  shutdown(ui?: VoiceUi): Promise<void> {
    this.clearTimers();
    const recording = this.currentState === RECORDING_STATE ? this.recording : undefined;
    const transcription = this.transcription;
    this.transcription = undefined;
    transcription?.abort();
    return run(
      Effect.gen({ self: this }, function* () {
        if (recording) {
          yield* recordingIo(() => recording.abort());
          yield* Effect.promise(() => this.telemetry.recordEvent(RECORDING_FINISHED_EVENT, { outcome: 'aborted' }));
        }
      }).pipe(
        Effect.ensuring(Effect.sync(() => this.reset(ui))),
        Effect.ensuring(Effect.promise(() => this.telemetry.shutdown())),
      ),
    );
  }
  private clearTimers(): void {
    if (this.activityTimer) this.clock.clear(this.activityTimer);
    if (this.limitTimer) this.clock.clear(this.limitTimer);
    this.activityTimer = undefined;
    this.limitTimer = undefined;
  }
  private reset(ui?: VoiceUi): void {
    this.clearTimers();
    if (this.workspace) this.workspaces.remove(this.workspace);
    this.recording = undefined;
    this.workspace = undefined;
    this.config = undefined;
    this.selected = undefined;
    this.currentState = IDLE_STATE;
    this.activityFrame = 0;
    ui?.setIndicator(undefined);
    ui?.setStatus(STATUS_KEY, undefined);
  }
}
