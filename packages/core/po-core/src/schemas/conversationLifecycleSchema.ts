/**
 * Portable conversation lifecycle ids, states and events. Pure Effect Schema data, no runtime or I/O.
 * The transition table lives in conversationLifecycle.ts, which re-exports everything here.
 */
import { Schema } from 'effect';

// ---------------------------------------------------------------------------
// Nominal ids
// ---------------------------------------------------------------------------

export const SessionId = Schema.String.pipe(Schema.brand('SessionId'));
export type SessionId = typeof SessionId.Type;
export const ProviderSessionId = Schema.String.pipe(Schema.brand('ProviderSessionId'));
export type ProviderSessionId = typeof ProviderSessionId.Type;
export const ConversationId = Schema.String.pipe(Schema.brand('ConversationId'));
export type ConversationId = typeof ConversationId.Type;
export const RunId = Schema.String.pipe(Schema.brand('RunId'));
export type RunId = typeof RunId.Type;
export const RequestId = Schema.String.pipe(Schema.brand('RequestId'));
export type RequestId = typeof RequestId.Type;
export const SwitchId = Schema.String.pipe(Schema.brand('SwitchId'));
export type SwitchId = typeof SwitchId.Type;
export const ToolCallId = Schema.String.pipe(Schema.brand('ToolCallId'));
export type ToolCallId = typeof ToolCallId.Type;

// ---------------------------------------------------------------------------
// States
// ---------------------------------------------------------------------------

export const RunPhase = Schema.Literals(['prepare', 'request', 'tools']);
export type RunPhase = typeof RunPhase.Type;
export const SwitchPhase = Schema.Literals(['waiting', 'compacting', 'applying', 'failed']);
export type SwitchPhase = typeof SwitchPhase.Type;
export const PauseReason = Schema.Literals(['stopped', 'paused', 'shutdown']);
export type PauseReason = typeof PauseReason.Type;

export const Idle = Schema.TaggedStruct('Idle', {});
export const Running = Schema.TaggedStruct('Running', {
  runId: RunId,
  phase: RunPhase,
});
export const Parked = Schema.TaggedStruct('Parked', {
  runId: RunId,
  toolCallId: ToolCallId,
});
export const Compacting = Schema.TaggedStruct('Compacting', {
  runId: Schema.optional(RunId),
});
export const Switching = Schema.TaggedStruct('Switching', {
  switchId: SwitchId,
  phase: SwitchPhase,
  seq: Schema.Number,
  queuedNext: Schema.Boolean,
  retryable: Schema.Boolean,
  /** Run parked behind the switch boundary, resumed when the switch settles. */
  runId: Schema.optional(RunId),
});
export const Aborting = Schema.TaggedStruct('Aborting', {
  operationId: Schema.String,
  scope: Schema.Literals(['owned', 'all']),
  runId: Schema.optional(RunId),
});
export const Paused = Schema.TaggedStruct('Paused', { reason: PauseReason });
export const Dormant = Schema.TaggedStruct('Dormant', {});

export const LifecycleState = Schema.Union([Idle, Running, Parked, Compacting, Switching, Aborting, Paused, Dormant]);
export type LifecycleState = typeof LifecycleState.Type;
export type LifecycleStateTag = LifecycleState['_tag'];

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export const SubmitKind = Schema.Literals(['person', 'auto', 'steer', 'followUp', 'nextRun']);
export type SubmitKind = typeof SubmitKind.Type;
export const SettleStatus = Schema.Literals(['done', 'aborted', 'faulted', 'orphaned']);
export type SettleStatus = typeof SettleStatus.Type;
export const SwitchAxis = Schema.Literals(['mode', 'preset', 'profile', 'domains', 'model', 'thinking', 'fast']);
export type SwitchAxis = typeof SwitchAxis.Type;

export const Submit = Schema.TaggedStruct('Submit', {
  kind: SubmitKind,
  requestId: RequestId,
  /** Synthetic autocompact resume steers are discarded while a fence is set (D2). */
  synthetic: Schema.optional(Schema.Boolean),
  expectedRunId: Schema.optional(RunId),
});
export const Boundary = Schema.TaggedStruct('Boundary', {
  runId: RunId,
  at: Schema.Literals(['postTools', 'final']),
  /** The next run id the host will use when a final boundary continues. */
  nextRunId: Schema.optional(RunId),
});
export const Park = Schema.TaggedStruct('Park', {
  runId: RunId,
  toolCallId: ToolCallId,
  requestId: RequestId,
});
export const Unpark = Schema.TaggedStruct('Unpark', {
  runId: RunId,
  toolCallId: ToolCallId,
});
export const RunStarted = Schema.TaggedStruct('RunStarted', { runId: RunId });
export const RequestStarted = Schema.TaggedStruct('RequestStarted', {
  runId: RunId,
});
export const ToolsStarted = Schema.TaggedStruct('ToolsStarted', {
  runId: RunId,
});
export const CompactionStart = Schema.TaggedStruct('CompactionStart', {});
export const CompactionEnd = Schema.TaggedStruct('CompactionEnd', {
  ok: Schema.Boolean,
});
export const SwitchRequest = Schema.TaggedStruct('SwitchRequest', {
  switchId: SwitchId,
  axes: Schema.Array(SwitchAxis),
  /** True when the merged target equals the committed source (a cancel-out). */
  cancelsOut: Schema.Boolean,
});
export const SwitchPhaseChanged = Schema.TaggedStruct('SwitchPhase', {
  switchId: SwitchId,
  phase: Schema.Literals(['compacting', 'applying', 'complete', 'failed']),
  retryable: Schema.optional(Schema.Boolean),
});
export const SwitchDismiss = Schema.TaggedStruct('SwitchDismiss', {
  switchId: SwitchId,
});
export const Abort = Schema.TaggedStruct('Abort', {
  operationId: Schema.String,
  scope: Schema.Literals(['owned', 'all']),
});
export const PreemptForSteer = Schema.TaggedStruct('PreemptForSteer', {
  runId: RunId,
});
export const Settled = Schema.TaggedStruct('Settled', {
  runId: RunId,
  status: SettleStatus,
});
export const Resume = Schema.TaggedStruct('Resume', {});
export const Pause = Schema.TaggedStruct('Pause', {});
export const Wake = Schema.TaggedStruct('Wake', {
  slot: Schema.Literals(['agent-wake', 'touchpoint-retry', 'autocompact-idle', 'client']),
});
export const Shutdown = Schema.TaggedStruct('Shutdown', {
  onlyIfIdle: Schema.Boolean,
});
export const Revive = Schema.TaggedStruct('Revive', {
  reason: Schema.Literals(['feedback', 'client', 'alarm']),
});

export const LifecycleEvent = Schema.Union([
  Submit,
  Boundary,
  Park,
  Unpark,
  RunStarted,
  RequestStarted,
  ToolsStarted,
  CompactionStart,
  CompactionEnd,
  SwitchRequest,
  SwitchPhaseChanged,
  SwitchDismiss,
  Abort,
  PreemptForSteer,
  Settled,
  Resume,
  Pause,
  Wake,
  Shutdown,
  Revive,
]);
export type LifecycleEvent = typeof LifecycleEvent.Type;
export type LifecycleEventTag = LifecycleEvent['_tag'];
