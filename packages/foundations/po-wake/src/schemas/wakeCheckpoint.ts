import { Type } from 'typebox';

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

/** What a handled wake check saved, so the next one can tell whether anything changed. */
export const WakeCheckpointSchema = Type.Object(
  {
    version: Type.Literal(1),
    scope: Type.String({ maxLength: 64 }),
    generation: Type.String({ maxLength: 64 }),
    fingerprint: Type.String({ maxLength: 64 }),
    at: Type.Integer({ minimum: 0 }),
    cursor: Type.Integer({ minimum: 1 }),
    outcome: Type.Union([Type.Literal('act'), Type.Literal('no-op')]),
    reason: Type.Optional(Type.Union(idleReasons.map((reason) => Type.Literal(reason)))),
    notes: Type.Optional(WakeCheckpointNotesSchema),
    /** Digest of everything a quiet check saw. Absent when it could not all be known. */
    seen: Type.Optional(Type.String({ maxLength: 64 })),
    /** When something changes by time alone, so the next check must run even if nothing else moved. */
    changesAt: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);
