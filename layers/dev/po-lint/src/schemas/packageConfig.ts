import { Effect, Schema } from 'effect';

const modelReference = Schema.String.check(Schema.isPattern(/^[^/\s]+\/.+$/));

export const packageConfigSchema = Schema.Struct({
  reviewConcurrency: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
    .check(Schema.isLessThanOrEqualTo(128))
    .pipe(Schema.withDecodingDefault(Effect.succeed(3))),
  globalReviewConcurrency: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(Schema.isLessThanOrEqualTo(128)),
  ),
  /**
   * Overrides the review agent's own model. Absent means the agent definition decides. A list orders the
   * models content review tries; code review uses the first.
   */
  reviewModel: Schema.optional(
    Schema.Union([modelReference, Schema.mutable(Schema.Array(modelReference)).check(Schema.isBetweenLength(1, 8))]),
  ),
  /** `any` lets content review fall back to any other signed-in model; `configured` keeps it to the ones named. */
  reviewFallback: Schema.Literals(['any', 'configured']).pipe(Schema.withDecodingDefault(Effect.succeed('any'))),
  reviewTimeoutMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(100))
    .check(Schema.isLessThanOrEqualTo(600000))
    .pipe(Schema.withDecodingDefault(Effect.succeed(120000))),
  /**
   * Ignored. Reviews run through the review agent, whose definition sets its own limits. Still accepted
   * because a strict schema would otherwise reject a config written for the earlier release and turn
   * vibe-lint off for the whole session.
   */
  maxTokens: Schema.optional(Schema.Int),
});

export type VibeLintPackageConfig = typeof packageConfigSchema.Type;
