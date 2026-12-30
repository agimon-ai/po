import { z } from 'zod';

const reviewFileSchema = z.object({
  path: z.string().min(1).max(4096),
  configRoot: z.string().min(1).max(4096),
  boundaryId: z.string().min(1).max(8192),
  boundaryName: z.string().max(4096).optional(),
  contentHash: z.string().max(128),
  reviewerPlan: z.string().max(8192).optional(),
  reviewedHash: z.string().max(128).optional(),
  status: z.enum(['pending', 'reviewing', 'reviewed', 'failed']),
  generation: z.number().int().nonnegative(),
  configFingerprint: z.string().max(8192),
});
const resultSchema = z
  .object({
    filesReviewed: z.array(z.string()).max(1000),
    summary: z.string(),
    violations: z
      .array(
        z.object({
          file: z.string(),
          ruleId: z.string(),
          severity: z.enum(['off', 'warn', 'error']),
          message: z.string(),
          attemptsRemaining: z.number().int().nonnegative().optional(),
          escalationDue: z.boolean().optional(),
          reviewers: z.array(z.string()).max(3).optional(),
          line: z.number().optional(),
          anchor: z.string().max(64).optional(),
        }),
      )
      .max(10000),
    failedFiles: z.array(z.string().max(4096)).max(1000).optional(),
    degraded: z.boolean().optional(),
    degradedReason: z.string().optional(),
  })
  .passthrough();

export const reviewCheckpointSchema = z.object({
  version: z.literal(1),
  files: z.array(reviewFileSchema).max(1000),
  results: z
    .array(z.object({ key: z.string().max(128), result: resultSchema, files: z.array(reviewFileSchema).max(1000) }))
    .max(200),
  delivered: z.array(z.string().max(128)).max(2000),
  folded: z.array(z.string().max(128)).max(2000).optional(),
  /** Legacy fields ignored on read; kept optional so older ledgers still restore cleanly. */
  followUps: z.number().int().min(0).max(3).optional(),
  pauseNotified: z.boolean().optional(),
  /** Finding keys the person asked Po about; absent in checkpoints written before the cockpit view. */
  requested: z.array(z.string().max(128)).max(2000).optional(),
  lastReviewAt: z.number().int().nonnegative().optional(),
});
