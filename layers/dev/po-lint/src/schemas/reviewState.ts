import { Schema } from 'effect';

const reviewFileSchema = Schema.Struct({
  path: Schema.String.check(Schema.isBetweenLength(1, 4096)),
  configRoot: Schema.String.check(Schema.isBetweenLength(1, 4096)),
  boundaryId: Schema.String.check(Schema.isBetweenLength(1, 8192)),
  boundaryName: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  contentHash: Schema.String.check(Schema.isMaxLength(128)),
  reviewerPlan: Schema.optional(Schema.String.check(Schema.isMaxLength(8192))),
  reviewedHash: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
  status: Schema.Literals(['pending', 'reviewing', 'reviewed', 'failed']),
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  configFingerprint: Schema.String.check(Schema.isMaxLength(8192)),
});
const resultSchema = Schema.StructWithRest(
  Schema.Struct({
    filesReviewed: Schema.mutable(Schema.Array(Schema.String)).check(Schema.isMaxLength(1000)),
    summary: Schema.String,
    violations: Schema.mutable(
      Schema.Array(
        Schema.Struct({
          file: Schema.String,
          ruleId: Schema.String,
          severity: Schema.Literals(['off', 'warn', 'error']),
          message: Schema.String,
          attemptsRemaining: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
          escalationDue: Schema.optional(Schema.Boolean),
          reviewers: Schema.optional(Schema.mutable(Schema.Array(Schema.String)).check(Schema.isMaxLength(3))),
          line: Schema.optional(Schema.Finite),
          anchor: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
        }),
      ),
    ).check(Schema.isMaxLength(10000)),
    failedFiles: Schema.optional(
      Schema.mutable(Schema.Array(Schema.String.check(Schema.isMaxLength(4096)))).check(Schema.isMaxLength(1000)),
    ),
    degraded: Schema.optional(Schema.Boolean),
    degradedReason: Schema.optional(Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

export const reviewCheckpointSchema = Schema.Struct({
  version: Schema.Literal(1),
  files: Schema.mutable(Schema.Array(reviewFileSchema)).check(Schema.isMaxLength(1000)),
  results: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        key: Schema.String.check(Schema.isMaxLength(128)),
        result: resultSchema,
        files: Schema.mutable(Schema.Array(reviewFileSchema)).check(Schema.isMaxLength(1000)),
      }),
    ),
  ).check(Schema.isMaxLength(200)),
  delivered: Schema.mutable(Schema.Array(Schema.String.check(Schema.isMaxLength(128)))).check(Schema.isMaxLength(2000)),
  folded: Schema.optional(
    Schema.mutable(Schema.Array(Schema.String.check(Schema.isMaxLength(128)))).check(Schema.isMaxLength(2000)),
  ),
  /** Legacy fields ignored on read; kept optional so older ledgers still restore cleanly. */
  followUps: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).check(Schema.isLessThanOrEqualTo(3))),
  pauseNotified: Schema.optional(Schema.Boolean),
  /** Finding keys the person asked Po about; absent in checkpoints written before the cockpit view. */
  requested: Schema.optional(
    Schema.mutable(Schema.Array(Schema.String.check(Schema.isMaxLength(128)))).check(Schema.isMaxLength(2000)),
  ),
  lastReviewAt: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
