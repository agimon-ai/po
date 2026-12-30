import type {
  AutonomousVoiceEffect,
  AutonomousVoiceFailure,
  AutonomousVoiceSnapshot,
} from '../../models/autonomousVoiceMachine';
import type { VoiceOwnershipAction } from '../../types/voiceOwnership';
import { defaultVoiceLogger } from '../voiceLogger';

export type AutonomousVoiceTelemetryValue = string | number | boolean;

export type AutonomousVoiceTelemetryStage =
  | 'off'
  | 'enabling'
  | 'startingCapture'
  | 'listening'
  | 'speech'
  | 'finalizing'
  | 'transcribing'
  | 'applyingPolicy'
  | 'delivering'
  | 'acknowledging'
  | 'startingNextTurn'
  | 'stopping'
  | 'failed';

export interface AutonomousVoiceTelemetrySink {
  recordEvent(name: string, attributes: Readonly<Record<string, AutonomousVoiceTelemetryValue>>): void | Promise<void>;
}

type TelemetryAttributes = Readonly<Record<string, AutonomousVoiceTelemetryValue>>;

type VoiceStageOwner =
  | 'voiceServer'
  | 'autonomousVoiceTelemetry'
  | 'liveAgentSession'
  | 'globalLiveCompanion'
  | 'fallbackNarration'
  | 'voiceOwnershipCoordinator'
  | 'globalLiveManager'
  | 'clientMediaApi';

// Some worker paths put exception messages in the code slot.
const DIAGNOSTIC_FAILURE_CODES = new Set([
  'autonomous_voice_not_configured',
  'continuation_narration_failed',
  'graceful_stop_timed_out',
  'transcription_timed_out',
  'empty_transcript',
  'initialization_failed',
  'capture_duration_limit',
  'recorder_recovery_exhausted',
  'recorder_stale',
  'spool_recovery_failed',
  'already_initialized',
  'non_monotonic_sequence',
  'not_initialized',
]);

type DiagnosticId = ReturnType<typeof crypto.randomUUID>;
interface VoiceStageFields {
  stage:
    | 'ownership_rejected'
    | 'admission'
    | 'barge_in'
    | 'transfer'
    | 'device_lease'
    | 'tts'
    | 'tts_first_byte'
    | 'playout_start'
    | 'speech_ready'
    | 'consumption'
    | 'settlement'
    | 'speech_end'
    | 'drain'
    | 'asr'
    | 'policy';
  incoming_action?: VoiceOwnershipAction;
  pending_action?: VoiceOwnershipAction;
  rejection_reason?: 'command_pending' | 'activation_denied';
  correlation_id?: DiagnosticId;
  consumption_run_id?: DiagnosticId;
  queue_age_ms?: number;
  settlement_ms?: number;
  speech_ready?: 'model' | 'model-fallback' | 'deterministic';
  admission?: 'accepted' | 'uncertain';
  placement?: 'followUp' | 'interrupt' | 'pending' | 'active';
  tts_mode?: 'client' | 'streamed';
  tts_first_byte_ms?: number;
  playout_start_ms?: number;
  barge_in_outcome?: 'requested';
  transfer_phase?: 'preparing' | 'rebinding' | 'failed' | 'committed' | 'cancelled';
  device_lease_outcome?: 'connected' | 'claimed' | 'conflict';
  speech_end?: boolean;
  endpoint_wait?: 'reached';
  drain?: number;
  wav?: 'ready';
  asr?: number;
  policy?: number;
}

/** Uses the fallback logger because the host logger is what failed. Its error text can be private, so only the type is shown. */
export function warnVoiceTelemetryFailure(error: unknown): void {
  defaultVoiceLogger.warn(`Voice telemetry export failed (${error instanceof Error ? 'Error' : typeof error}).`);
}

/** Records a diagnostic. A failing sink is reported, but cannot change voice control, playback or ownership. */
export function recordVoiceEvent(
  sink: AutonomousVoiceTelemetrySink,
  name: string,
  attributes: TelemetryAttributes,
): void {
  try {
    void Promise.resolve(sink.recordEvent(name, attributes)).catch(warnVoiceTelemetryFailure);
  } catch (error) {
    warnVoiceTelemetryFailure(error);
  }
}

export function recordVoiceStage(
  sink: AutonomousVoiceTelemetrySink | undefined,
  owner: VoiceStageOwner,
  fields: VoiceStageFields,
): void {
  if (sink) recordVoiceEvent(sink, 'AV-USER-006', { owner, ...fields });
}

type CorrelationAttributes = Partial<{
  session_id: string;
  capture_id: string;
  turn_id: string;
  revision: number;
}>;

export function autonomousVoiceTelemetryStage(snapshot: AutonomousVoiceSnapshot): AutonomousVoiceTelemetryStage {
  if (snapshot.matches('off')) return 'off';
  if (snapshot.matches('enabling')) return 'enabling';
  if (snapshot.matches({ active: { capture: 'startingCapture' } })) return 'startingCapture';
  if (snapshot.matches({ active: { capture: 'listening' } })) return 'listening';
  if (snapshot.matches({ active: { capture: 'speech' } })) return 'speech';
  if (snapshot.matches({ active: { capture: 'finalizing' } })) return 'finalizing';
  if (snapshot.matches({ active: { capture: 'transcribing' } })) return 'transcribing';
  if (snapshot.matches({ active: { capture: 'applyingPolicy' } })) return 'applyingPolicy';
  if (snapshot.matches({ active: { capture: 'delivering' } })) return 'delivering';
  if (snapshot.matches({ active: { capture: 'acknowledging' } })) return 'acknowledging';
  if (snapshot.matches({ active: { capture: 'startingNextTurn' } })) return 'startingNextTurn';
  if (snapshot.matches('stopping')) return 'stopping';
  return 'failed';
}

export class AutonomousVoiceTelemetry {
  private previousStage: AutonomousVoiceTelemetryStage = 'off';
  private stageStartedAt: number;
  private session?: string;
  private capture?: string;
  private turn?: string;
  private correlation: CorrelationAttributes = {};
  private sinkFailureReported = false;

  public constructor(
    private readonly sink: AutonomousVoiceTelemetrySink,
    startedAt = Date.now(),
  ) {
    this.stageStartedAt = startedAt;
  }

  public observe(snapshot: AutonomousVoiceSnapshot, now: number): void {
    const stage = autonomousVoiceTelemetryStage(snapshot);
    const correlation = this.updateCorrelation(snapshot);
    if (stage === this.previousStage) return;
    const elapsed = Math.max(0, now - this.stageStartedAt);
    this.record('po_voice.autonomous_transition', {
      from_state: this.previousStage,
      to_state: stage,
      stage_duration_ms: elapsed,
      ...correlation,
      stop_requested: snapshot.context.stopRequested,
    });
    // The worker exposes endpoint and WAV readiness boundaries, not separate timers.
    const metrics: VoiceStageFields | undefined =
      stage === 'finalizing' && snapshot.context.finalizationReason === 'endpoint'
        ? { stage: 'speech_end', speech_end: true, endpoint_wait: 'reached' }
        : stage === 'transcribing'
          ? { stage: 'drain', drain: elapsed, wav: 'ready' }
          : stage === 'applyingPolicy'
            ? { stage: 'asr', asr: elapsed }
            : this.previousStage === 'applyingPolicy'
              ? { stage: 'policy', policy: elapsed }
              : undefined;
    if (metrics) recordVoiceStage(this.sink, 'autonomousVoiceTelemetry', { ...metrics, ...correlation });
    this.previousStage = stage;
    this.stageStartedAt = now;
    if (stage === 'off') {
      this.correlation = {};
      this.session = this.capture = this.turn = undefined;
    }
  }

  public recordEffect(effect: AutonomousVoiceEffect): void {
    if (effect.type === 'effect.reportFailure') this.recordFailure(effect.failure);
  }

  public recordFailure(failure: AutonomousVoiceFailure): void {
    this.record('po_voice.autonomous_failure', {
      state: this.previousStage,
      ...this.correlation,
      code: DIAGNOSTIC_FAILURE_CODES.has(failure.code) ? failure.code : 'autonomous_voice_failed',
      recoverable: failure.recoverable,
    });
  }

  private updateCorrelation(snapshot: AutonomousVoiceSnapshot): CorrelationAttributes {
    const context = snapshot.context;
    if (context.sessionId && context.sessionId !== this.session) {
      this.session = context.sessionId;
      this.capture = this.turn = undefined;
      this.correlation = { session_id: crypto.randomUUID() };
    }
    if (context.captureId && context.captureId !== this.capture) {
      this.capture = context.captureId;
      this.turn = undefined;
      delete this.correlation.turn_id;
      this.correlation.capture_id = crypto.randomUUID();
    }
    if (context.turnId && context.turnId !== this.turn) {
      this.turn = context.turnId;
      this.correlation.turn_id = crypto.randomUUID();
    }
    if (context.revision === undefined) delete this.correlation.revision;
    else this.correlation.revision = context.revision;
    return { ...this.correlation };
  }

  private record(name: string, attributes: TelemetryAttributes): void {
    try {
      void Promise.resolve(this.sink.recordEvent(name, attributes)).catch((error: unknown) =>
        this.reportSinkFailure(error),
      );
    } catch (error) {
      this.reportSinkFailure(error);
    }
  }

  private reportSinkFailure(error: unknown): void {
    if (this.sinkFailureReported) return;
    this.sinkFailureReported = true;
    warnVoiceTelemetryFailure(error);
  }
}
