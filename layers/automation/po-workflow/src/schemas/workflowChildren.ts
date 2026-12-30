import { z } from 'zod';

const MAX_TEXT_LENGTH = 4096;

export const ChildPrimitiveSchema = z.union([z.string().max(MAX_TEXT_LENGTH), z.number().finite(), z.boolean()]);
export const ChildSpawnSchema = z
  .object({
    job: z.string().min(1),
    prompt: z.string().min(1).max(32_768),
    inputs: z.record(z.string(), ChildPrimitiveSchema).optional(),
    inputPaths: z.array(z.string().min(1).max(MAX_TEXT_LENGTH)).max(200).optional(),
  })
  .strict();
export const ChildReportSchema = z
  .object({
    results: z.record(
      z.string(),
      z
        .object({
          status: z.enum(['checked', 'not-met']),
          feedback: z.string().max(MAX_TEXT_LENGTH).optional(),
        })
        .strict(),
    ),
  })
  .strict();
export const ChildInvocationQuerySchema = z.object({ invocationId: z.string().min(1) }).strict();
export const AcceptedArtifactsQuerySchema = z.object({ job: z.string().min(1) }).strict();
const ManifestSchema = z.record(z.string(), z.string());
const VerdictSchema = z.object({
  status: z.enum(['unchecked', 'checked', 'not-met']),
  feedback: z.string().max(MAX_TEXT_LENGTH).optional(),
  invocationId: z.string().optional(),
  waiverApprovalId: z.string().optional(),
  manifest: ManifestSchema.optional(),
});
const UsageSchema = z.object({
  tokens: z
    .object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number(), total: z.number() })
    .optional(),
  costUsd: z.number().optional(),
  toolCount: z.number().optional(),
});
export const ChildInvocationSchema = z.object({
  invocationId: z.string(),
  job: z.string(),
  state: z.enum(['running', 'completed', 'failed', 'interrupted']),
  sessionIds: z.array(z.string()),
  startedAt: z.string(),
  endedAt: z.string().optional(),
  error: z.string().optional(),
  usage: UsageSchema.optional(),
});
/** A managed lead's state as the engine reads it back from its store row and invocation rows. */
export const ChildLeadSchema = z.object({
  version: z.literal(1),
  revision: z.string(),
  lead: z.string(),
  generation: z.string(),
  continuations: z.number().int().nonnegative(),
  maxContinuations: z.number().int().nonnegative(),
  definitions: z.record(z.string(), z.object({ description: z.string(), verifiedBy: z.string() })),
  accepted: z.boolean(),
  notifiedInvocations: z.array(z.string()).default([]),
  /** Where in `invocations` each child job's failure count starts; a recovery moves it past every earlier one. */
  countFailuresFrom: z.number().int().nonnegative().default(0),
  criteria: z.record(z.string(), VerdictSchema),
  invocations: z.array(ChildInvocationSchema),
  /** Each child job's latest session per step, which that job's next invocation reopens. */
  stepSessions: z.record(z.string(), z.record(z.string(), z.string())).default({}),
});
export type ChildLead = z.infer<typeof ChildLeadSchema>;
export type ChildReport = z.infer<typeof ChildReportSchema>;

/** A lead's store row as the engine reads it; a row that does not parse fails closed. */
export function parseChildLead(record: { state: Record<string, unknown>; invocations: readonly unknown[] }): ChildLead {
  return ChildLeadSchema.parse({ ...record.state, invocations: record.invocations });
}
