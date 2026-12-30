import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { Context, Effect, Logger, References } from 'effect';

import { warnVoiceTelemetryFailure } from '../../../services/autonomousVoiceTelemetry';
import { createEffectVoiceLogger, noopVoiceLogger } from '../../../services/voiceLogger';
import type { VoiceWorkerAutoCaptureTelemetrySink } from '../../../services/voiceWorkerAutoCaptureController';
import { VOICE_MEDIA_ROUTES } from '../../../types/clientMedia';
import { REALTIME_ROUTES } from '../../../types/realtime';

const STATES = [
  'off',
  'enabling',
  'startingCapture',
  'listening',
  'speech',
  'finalizing',
  'transcribing',
  'applyingPolicy',
  'delivering',
  'acknowledging',
  'startingNextTurn',
  'stopping',
  'failed',
];
const METRICS = [
  'duration_ms',
  'stage_duration_ms',
  'revision',
  'decision_id',
  'intent_revision',
  'captured_at',
  'sample_id',
  'call_id',
  'direction_id',
  'person_id',
  'source_step',
  'source_marker',
  'assessment_id',
  'speech_id',
  'speech_revision',
  'operation_id',
  'operation_revision',
  'operation_source',
  'source_issue',
  'source_notes',
  'source_images',
  'output_index',
  'drain',
  'asr',
  'policy',
  'queue_age_ms',
  'tts_first_byte_ms',
  'playout_start_ms',
  'settlement_ms',
  'byte_count',
  'line_count',
  'item_count',
  'event_count',
  'correlated_count',
  'uncorrelated_count',
  'said_count',
  'wait_count',
  'sure',
  'lane_turn',
];
const FLAGS = [
  'stop_requested',
  'recoverable',
  'speech_end',
  'degraded',
  'truncated',
  'published',
  'muted',
  'has_pending',
  'moved',
  'accepted',
  'ok',
  'has_active_request',
  'has_turn_id',
];
// Failure codes can contain exception messages. Only known diagnostic tokens are safe.
const DIAGNOSTIC_FIELDS = Object.entries({
  engine: ['auto', 'whisper-cpp', 'openai-whisper', 'mlx-whisper', 'workers-ai', 'unknown'],
  outcome: [
    'started',
    'failed',
    'completed',
    'empty',
    'aborted',
    'submitted',
    'buffered',
    'busy',
    'rejected',
    'uncertain',
    'changed',
    'satisfied',
    'duplicate',
    'unknown',
    'invalid',
    'too_long',
    'admitted',
    'ok',
    'ignored',
    'timeout',
    'closed',
    'verified',
    'unverified',
    'blocked',
    'kept',
    'decision_act',
    'decision_observe',
    'decision_wait',
    'decision_ask',
    'decision_abstain',
    'decision_obsolete',
  ],
  from_state: STATES,
  to_state: STATES,
  state: STATES,
  code: [
    'transcription_timed_out',
    'graceful_stop_timed_out',
    'autonomous_voice_not_configured',
    'continuation_narration_failed',
    'non_monotonic_sequence',
    'already_initialized',
    'initialization_failed',
    'not_initialized',
    'recorder_recovery_exhausted',
    'capture_duration_limit',
    'spool_recovery_failed',
  ],
  owner: [
    'voiceServer',
    'fastComputerUse',
    'autonomousVoiceTelemetry',
    'liveAgentSession',
    'globalLiveCompanion',
    'fallbackNarration',
    'voiceOwnershipCoordinator',
    'globalLiveManager',
    'clientMediaApi',
    'realtimeDelivery',
    'liveVoiceController',
  ],
  stage: [
    'admission',
    'barge_in',
    'transfer',
    'device_lease',
    'tts',
    'tts_first_byte',
    'playout_start',
    'speech_ready',
    'consumption',
    'settlement',
    'speech_end',
    'drain',
    'asr',
    'policy',
  ],
  endpoint_wait: ['reached'],
  wav: ['ready'],
  admission: ['accepted', 'uncertain'],
  placement: ['followUp', 'interrupt', 'pending', 'active'],
  speech_ready: ['model', 'model-fallback', 'deterministic'],
  tts_mode: ['client', 'streamed'],
  barge_in_outcome: ['requested'],
  transfer_phase: ['preparing', 'rebinding', 'failed', 'committed', 'cancelled'],
  device_lease_outcome: ['connected', 'claimed', 'conflict'],
  mode: ['live', 'legacy'],
  action: [
    'activate',
    'switchMode',
    'preflight',
    'start',
    'end',
    'transfer',
    'cancelTransfer',
    'mute',
    'unmute',
    'interrupt',
    'silenceOutput',
    'unsilenceOutput',
  ],
  reason: [
    'duplicate',
    'pending',
    'budget',
    'blocked',
    'overflow',
    'awaiting_transcript',
    'mismatch',
    'unowned',
    'manual_busy',
    'live_unavailable',
    'not_signed_in',
    'active_other_session',
    'timeout',
    'error',
    'invalid',
    'stale_route',
    'not_admitted',
    'not_found',
    'cancelled',
    'expired',
    'failed',
    'config_error',
    'running_same_mode',
    'idle_muted',
    'stopped',
    'no_transcript',
    'approval_answer',
    'unavailable',
    'conflict',
    'stale_incarnation',
    'repeated',
    'broadcast',
    'voice_speaking',
    'screen_pending',
    'too_many_pending_appends',
  ],
  event_kind: [
    'spoken',
    'screen',
    'cue',
    'progress',
    'final',
    'unplaced',
    'delegation_created',
    'turn_done',
    'transcript',
    'readback',
  ],
  result_status: ['completed', 'aborted', 'failed'],
  action_kind: [
    'assess',
    'plan_ahead',
    'press',
    'focus',
    'type',
    'set_value',
    'toggle',
    'check',
    'uncheck',
    'expand',
    'collapse',
    'select',
    'scroll',
    'scroll_to',
    'enter_fullscreen',
    'exit_fullscreen',
    'perform',
    'launch',
    'key_press',
    'look',
    'note',
    'finish',
    'checkpoint',
    'hand_over',
    'workflow',
    'report',
  ],
  decision_phase: ['assess', 'act', 'preview'],

  context_stage: [
    'assembled',
    'validated',
    'reconciled',
    'reserved',
    'dispatched',
    'settled',
    'verified',
    'projection_included',
    'projection_ack',
    'projection_reject',
    'compacted',
    'exhausted',
    'parked',
    'resolved',
    'provider_payload',
    'returned',
    'delivered',
    'selected',
    'superseded',
    'failed',
    'aborted',
    'receipt',
    'playback',
    'requested',
    'skipped',
  ],
  speech_state: ['requested', 'started', 'completed', 'interrupted', 'unknown'],
  operation_receipt: ['pending', 'sent', 'satisfied', 'unknown', 'unsent'],
  context_output: [
    'pick',
    'assess',
    'act',
    'look',
    'finish',
    'hand_over',
    'checkpoint',
    'none',
    'action',
    'reply',
    'ask',
    'check',
    'critic',
    'goal',
    'wait',
  ],
  desktop_stage: ['early_read', 'read', 'plan', 'highlight', 'approval', 'act', 'check', 'handoff'],
  call_phase: ['media_ready', 'route_ready', 'active', 'refused', 'failed', 'closed'],
  fallback: ['uncorrelated_transcript', 'unmatched_turn'],
});
const OPAQUE_IDS = [
  'timeline_id',
  'correlation_id',
  'session_id',
  'capture_id',
  'turn_id',
  'consumption_run_id',
  'call_id',
  'request_correlation_id',
  'activation_correlation_id',
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const LEGACY_ROLES = ['reactor', 'planner', 'main', 'live'];
const CONTEXT_ROLES = ['planner', 'actor', 'critic', 'main', 'live'];
const CONTEXT_IDS = ['requested_option_id', 'reconciled_option_id', 'selection_id', 'projection_id'];
const SELECTION_FIELDS = Object.entries({
  selection_disposition: ['conflict', 'withheld', 'cancelled_before_dispatch', 'joined', 'reserved'],
  no_selection_reason: [
    'invalid',
    'stale',
    'conflict',
    'withheld',
    'cancelled_before_dispatch',
    'no_pick',
    'unavailable',
  ],
});

const PROPOSAL_ERRORS = [
  'call',
  'options',
  'schema',
  'schema_extra',
  'schema_missing_argument',
  'schema_missing_fact',
  'schema_options',
  'schema_fact',
  'schema_kind',
  'schema_elementRef',
  'schema_app',
  'schema_text',
  'schema_key',
  'schema_direction',
  'schema_amount',
  'schema_action',
  'schema_value',
  'schema_region',
  'schema_expect',
  'action',
  'value',
  'duplicate',
  'goal_unchanged',
  'wait_exhausted',
  'region_alias',
  'region_ref',
];

function contextMetadata(
  attributes: Readonly<Record<string, unknown>>,
  fields: Record<string, string | boolean | number>,
) {
  // Unversioned planner was the action selector, not the proposal writer.
  const version = attributes.schema_version === undefined ? 1 : attributes.schema_version;
  if (version !== 1 && version !== 2) return false;
  fields.schema_version = version;
  const role = attributes.context_role;
  if (typeof role === 'string' && (version === 1 ? LEGACY_ROLES : CONTEXT_ROLES).includes(role))
    fields.context_role = role;
  if (version === 1) return true;
  const validation = attributes.validation_outcome;
  if (typeof validation === 'string' && ['valid', 'invalid', 'accepted', 'rejected'].includes(validation))
    fields.validation_outcome = validation;
  if (role === 'planner' || role === 'actor') {
    const reason = attributes.proposal_error;
    if (typeof reason === 'string' && PROPOSAL_ERRORS.includes(reason)) fields.proposal_error = reason;
  }
  if (role === 'planner') {
    const count = attributes.proposal_count;
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) fields.proposal_count = count;
    delete fields.context_output;
    delete fields.output_index;
    delete fields.action_kind;
    return true;
  }
  for (const key of CONTEXT_IDS) {
    const value = attributes[key];
    if (typeof value === 'string' && UUID.test(value)) fields[key] = value;
  }
  for (const [key, allowed] of SELECTION_FIELDS) {
    const value = attributes[key];
    if (typeof value === 'string' && allowed.includes(value)) fields[key] = value;
  }
  return true;
}

const MEDIA_FAILURES = ['voice.live.poll.conflict', 'voice.live.release.unconfirmed'];
const LIVE_DIAGNOSTICS: readonly string[] = [
  ...MEDIA_FAILURES,
  'AV-USER-006',
  'voice.live.mode.requested',
  'voice.live.preflight',
  'voice.live.snapshot',
  'voice.live.channel.state',
  'voice.live.delegation.created',
  'voice.live.delegation.waiting',
  'voice.live.turn.done',
  'voice.live.admission',
  'voice.live.result.progress',
  'voice.live.result.final',
  'voice.live.feedback.delivered',
  'voice.live.switch.receipt',
  'voice.live.transcript.too_long',
  'voice.live.transcript.observed',
  'voice.live.transcript.partial',
  'voice.live.request.ignored',
  'voice.live.request.observed',
  'voice.live.request.rejected',
  'voice.live.request.dispatched',
  'voice.live.request.outcome',
  'voice.live.request.retired',
  'voice.live.desktop.stage',
  'voice.live.fast.stage',
  'voice.live.fast.line.failed',
  'voice.live.context',
  'voice.live.history.failed',
  'voice.live.handoff_cleanup.failed',
];

export function isLiveDiagnostic(event: string): boolean {
  return LIVE_DIAGNOSTICS.includes(event);
}

export const borrowVoiceTelemetry = Effect.gen(function* () {
  const HTTP_OPS = new Map([
    ['voice GET /status', 'voice_media_status'],
    ['voice GET /live/status', 'voice_media_status'],
    ['voice POST /control', 'voice_control'],
    ['voice POST /live/agent/admit', 'voice_live_admit'],
    [`voice-media GET ${VOICE_MEDIA_ROUTES.clientEvents}`, 'voice_media_poll'],
    [`voice-media GET ${REALTIME_ROUTES.hostPoll}`, 'voice_media_poll'],
    [`voice-media GET ${VOICE_MEDIA_ROUTES.clientPlaybackAudio}`, 'voice_media_playback_audio'],
    [`voice-media POST ${VOICE_MEDIA_ROUTES.hostPlaybackAudio}`, 'voice_media_playback_audio'],
  ]);
  const loggers = new Set(yield* Logger.CurrentLoggers);
  loggers.delete(Logger.defaultLogger);
  const minimumLogLevel = yield* References.MinimumLogLevel;
  // PoInvocation is not active during root acquisition or teardown. Deliver synchronous
  // Effect records directly to the borrowed loggers with the scope's minimum log level.
  const logContext = Context.make(Logger.CurrentLoggers, loggers).pipe(
    Context.add(References.MinimumLogLevel, minimumLogLevel),
    Context.add(Logger.LogToStderr, true),
    Context.add(References.CurrentLogAnnotations, yield* References.CurrentLogAnnotations),
  );
  let failureReported = false;
  function reportFailure(error: unknown) {
    if (failureReported) return;
    // Most callers do not await diagnostics, so warn once here instead of rejecting.
    failureReported = true;
    warnVoiceTelemetryFailure(error);
  }
  const logger = loggers.size ? createEffectVoiceLogger(logContext, minimumLogLevel, reportFailure) : noopVoiceLogger;
  const sink = {
    async recordEvent(event: string, attributes: Readonly<Record<string, unknown>> = {}) {
      if (MEDIA_FAILURES.includes(event)) {
        const fields: Record<string, string | boolean> = {};
        if (event === 'voice.live.poll.conflict') {
          const reason = attributes.poll_conflict;
          if (
            typeof reason === 'string' &&
            [
              'absent',
              'client_changed',
              'connection_changed',
              'expired',
              'registration_changed',
              'displaced',
              'disconnect',
            ].includes(reason)
          )
            fields.poll_conflict = reason;
        } else {
          for (const key of ['release_negotiated', 'device_pending', 'provider_pending']) {
            const value = attributes[key];
            if (typeof value === 'boolean') fields[key] = value;
          }
        }
        logger.warn(event, fields);
        return;
      }
      const contextEvent = event === 'voice.live.context';
      if (!logger.isEnabled(contextEvent ? 'info' : 'debug')) return;
      const fields: Record<string, string | boolean | number> = {};
      for (const key of METRICS) {
        const value = attributes[key];
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) fields[key] = value;
      }
      for (const key of FLAGS) {
        const value = attributes[key];
        if (typeof value === 'boolean') fields[key] = value;
      }
      for (const [key, allowed] of DIAGNOSTIC_FIELDS) {
        const value = attributes[key];
        if (typeof value === 'string' && allowed.includes(value)) fields[key] = value;
      }
      if (event === 'AV-USER-006' || event.startsWith('voice.live.')) {
        for (const key of OPAQUE_IDS) {
          const value = attributes[key];
          if (typeof value === 'string' && UUID.test(value)) fields[key] = value;
        }
      }
      if (contextEvent && !contextMetadata(attributes, fields)) return;
      if (contextEvent) logger.info(event, fields);
      else logger.debug(event, fields);
    },
    recordError(event: string) {
      logger.error(event);
    },
    shutdown: async () => undefined,
  } satisfies VoiceWorkerAutoCaptureTelemetrySink;
  function instrument(api: PoApi): PoApi {
    if (!logger.isEnabled('debug')) return api;
    return {
      ...api,
      start(context) {
        const handler = api.start(context);
        return {
          ...(handler.retire ? { retire: handler.retire.bind(handler) } : {}),
          close: () => handler.close(),
          ...(handler.upgrade ? { upgrade: handler.upgrade.bind(handler) } : {}),
          async fetch(request, ...authority) {
            const op = HTTP_OPS.get([api.basePath, request.method, new URL(request.url).pathname].join(' '));
            if (!op) return handler.fetch(request, ...authority);
            const start = performance.now();
            let status = 500;
            try {
              const response = await handler.fetch(request, ...authority);
              status = response.status;
              return response;
            } finally {
              logger.debug('po_voice.http', {
                op,
                'http.operation': op,
                status,
                duration_ms: performance.now() - start,
              });
            }
          },
        };
      },
    };
  }
  return { sink, instrument, logger };
});
