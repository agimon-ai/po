import { Schema } from 'effect';

import { WakeCheckpointNotesSchema } from './wakeDecision';

export const idleReasons = [
  'healthy-idle',
  'not-yet-due',
  'waiting-approval',
  'suppressed',
  'provider-unavailable',
  'repeated-unchanged',
  'recovery-overdue',
  'recovery-unverified',
] as const;
export type IdleReason = (typeof idleReasons)[number];

const digest = Schema.String.check(Schema.isMaxCodePoints(64));
const integer = Schema.Number.check(Schema.makeFilter(Number.isInteger));
const timestamp = integer.check(Schema.isGreaterThanOrEqualTo(0));

/** What a handled wake check saved, so the next one can tell whether anything changed. */
export const WakeCheckpointSchema = Schema.Struct({
  version: Schema.Literal(1),
  scope: digest,
  generation: digest,
  fingerprint: digest,
  at: timestamp,
  cursor: integer.check(Schema.isGreaterThanOrEqualTo(1)),
  outcome: Schema.Literals(['act', 'no-op']),
  reason: Schema.optional(Schema.Literals(idleReasons)),
  notes: Schema.optional(WakeCheckpointNotesSchema),
  /** Digest of everything a quiet check saw. Absent when it could not all be known. */
  seen: Schema.optional(digest),
  /** When something changes by time alone, so the next check must run even if nothing else moved. */
  changesAt: Schema.optional(timestamp),
});
export const decodeWakeCheckpoint = Schema.decodeUnknownOption(WakeCheckpointSchema, { onExcessProperty: 'error' });
