import { Schema } from 'effect';

/** Typed reasons for refused transitions. */
export const LifecycleReason = Schema.Literals([
  'TargetEnded',
  'Stopped',
  'SwitchStale',
  'Uncertain',
  'Closed',
  'Cancelled',
  'Timeout',
  'ToolAborted',
  'ProcessExited',
  'CapacityExhausted',
  'InvalidTransition',
]);
export type LifecycleReason = typeof LifecycleReason.Type;

export class LifecycleError extends Schema.TaggedError<LifecycleError>()('LifecycleError', {
  reason: LifecycleReason,
  from: Schema.String,
  event: Schema.String,
}) {}

export class SwitchError extends Schema.TaggedError<SwitchError>()('SwitchError', {
  reason: Schema.Literals(['SwitchStale', 'Cancelled', 'Uncertain', 'Timeout']),
  switchId: Schema.String,
  retryable: Schema.Boolean,
}) {}

export class BridgeError extends Schema.TaggedError<BridgeError>()('BridgeError', {
  reason: Schema.Literals(['Cancelled', 'Timeout', 'ToolAborted', 'ProcessExited', 'CapacityExhausted', 'Closed']),
  provider: Schema.Literals(['claude', 'antigravity']),
  message: Schema.optional(Schema.String),
}) {}
