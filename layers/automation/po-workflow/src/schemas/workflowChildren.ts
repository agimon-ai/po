import { Schema as S, Effect } from 'effect';

import { closedStruct, workflowStruct } from './workflowSchema';

const MAX_TEXT_LENGTH = 4096;

export const ChildPrimitiveSchema = S.Union([S.String.check(S.isMaxLength(MAX_TEXT_LENGTH)), S.Finite, S.Boolean]);
export const ChildSpawnSchema = closedStruct({
  job: S.String.check(S.isMinLength(1)),
  prompt: S.String.check(S.isMinLength(1)).check(S.isMaxLength(32_768)),
  inputs: S.optional(S.Record(S.String, S.mutableKey(ChildPrimitiveSchema))),
  inputPaths: S.optional(
    S.mutable(S.Array(S.String.check(S.isMinLength(1)).check(S.isMaxLength(MAX_TEXT_LENGTH)))).check(
      S.isMaxLength(200),
    ),
  ),
});
export const ChildReportSchema = closedStruct({
  results: S.Record(
    S.String,
    S.mutableKey(
      closedStruct({
        status: S.Literals(['checked', 'not-met']),
        feedback: S.optional(S.String.check(S.isMaxLength(MAX_TEXT_LENGTH))),
      }),
    ),
  ),
});
export const ChildInvocationQuerySchema = closedStruct({ invocationId: S.String.check(S.isMinLength(1)) });
export const AcceptedArtifactsQuerySchema = closedStruct({ job: S.String.check(S.isMinLength(1)) });
const ManifestSchema = S.Record(S.String, S.mutableKey(S.String));
const VerdictSchema = workflowStruct({
  status: S.Literals(['unchecked', 'checked', 'not-met']),
  feedback: S.optional(S.String.check(S.isMaxLength(MAX_TEXT_LENGTH))),
  invocationId: S.optional(S.String),
  waiverApprovalId: S.optional(S.String),
  manifest: S.optional(ManifestSchema),
});
const UsageSchema = workflowStruct({
  tokens: S.optional(
    workflowStruct({ input: S.Finite, output: S.Finite, cacheRead: S.Finite, cacheWrite: S.Finite, total: S.Finite }),
  ),
  costUsd: S.optional(S.Finite),
  toolCount: S.optional(S.Finite),
});
export const ChildInvocationSchema = workflowStruct({
  invocationId: S.String,
  job: S.String,
  state: S.Literals(['running', 'completed', 'failed', 'interrupted']),
  sessionIds: S.mutable(S.Array(S.String)),
  startedAt: S.String,
  endedAt: S.optional(S.String),
  error: S.optional(S.String),
  usage: S.optional(UsageSchema),
});
/** A managed lead's state as the engine reads it back from its store row and invocation rows. */
export const ChildLeadSchema = workflowStruct({
  version: S.Literal(1),
  revision: S.String,
  lead: S.String,
  generation: S.String,
  continuations: S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(0)),
  maxContinuations: S.Finite.check(S.isInt()).check(S.isGreaterThanOrEqualTo(0)),
  definitions: S.Record(S.String, S.mutableKey(workflowStruct({ description: S.String, verifiedBy: S.String }))),
  accepted: S.Boolean,
  notifiedInvocations: S.mutable(S.Array(S.String)).pipe(S.withDecodingDefault(Effect.sync(() => []))),
  /** Where in `invocations` each child job's failure count starts; a recovery moves it past every earlier one. */
  countFailuresFrom: S.Finite.check(S.isInt())
    .check(S.isGreaterThanOrEqualTo(0))
    .pipe(S.withDecodingDefault(Effect.sync(() => 0))),
  criteria: S.Record(S.String, S.mutableKey(VerdictSchema)),
  invocations: S.mutable(S.Array(ChildInvocationSchema)),
  /** Each child job's latest session per step, which that job's next invocation reopens. */
  stepSessions: S.Record(S.String, S.mutableKey(S.Record(S.String, S.mutableKey(S.String)))).pipe(
    S.withDecodingDefault(Effect.sync(() => ({}))),
  ),
});
export type ChildLead = typeof ChildLeadSchema.Type;
export type ChildReport = typeof ChildReportSchema.Type;

/** A lead's store row as the engine reads it; a row that does not parse fails closed. */
export function parseChildLead(record: { state: Record<string, unknown>; invocations: readonly unknown[] }): ChildLead {
  return S.decodeUnknownSync(ChildLeadSchema)({ ...record.state, invocations: record.invocations });
}
