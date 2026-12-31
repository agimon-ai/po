import { Schema } from 'effect';

import { mutableStruct, nonnegativeInteger, objectiveGuard, objectiveText, positiveInteger } from './objectiveFields';

const id = objectiveText(200);
const text = objectiveText(2_000);

const KeySchema = mutableStruct({
  ownerType: Schema.Literals(['organization', 'workspace', 'position']),
  ownerId: id,
  objectiveId: id,
});

const review = {
  day: Schema.String.check(Schema.isPattern(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)),
  /** One entry for each closed period the review lists. */
  periods: Schema.optional(
    Schema.mutable(
      Schema.Array(
        mutableStruct({
          key: KeySchema,
          periodStart: nonnegativeInteger,
          next: Schema.Literals(['keep', 'target', 'method']),
          note: text,
          /** The proposal that asks for the new target or method. */
          decisionId: Schema.optional(id),
        }),
      ),
    ).check(Schema.isMaxLength(50)),
  ),
};

/** A review ends with one lesson, or says why nothing changes. Never both, never neither. */
const ObjectiveReviewSchema = Schema.Union([
  mutableStruct({
    ...review,
    lesson: mutableStruct({
      text,
      evidence: Schema.mutable(Schema.Array(text)).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
      objective: Schema.optional(KeySchema),
    }),
  }),
  mutableStruct({ ...review, noChange: text }),
]);
export type ObjectiveReviewInput = typeof ObjectiveReviewSchema.Type;

const ObjectiveLessonQuerySchema = mutableStruct({ positionId: Schema.optional(id) });

const ObjectiveOutcomeQuerySchema = mutableStruct({ key: KeySchema, revision: Schema.optional(positiveInteger) });

const ImprovementRequestSchema = mutableStruct({
  request: text,
  lessons: Schema.mutable(Schema.Array(id)).check(Schema.isMinLength(2), Schema.isMaxLength(20), Schema.isUnique()),
});
export type ImprovementRequestInput = typeof ImprovementRequestSchema.Type;

const ImprovementAnswerSchema = mutableStruct({
  requestId: id,
  answer: Schema.Literals(['done', 'declined']),
  note: text,
});
export type ImprovementAnswer = typeof ImprovementAnswerSchema.Type;
export const isImprovementAnswer = objectiveGuard(ImprovementAnswerSchema);
export const isImprovementRequest = objectiveGuard(ImprovementRequestSchema);
export const isObjectiveLessonQuery = objectiveGuard(ObjectiveLessonQuerySchema);
export const isObjectiveOutcomeQuery = objectiveGuard(ObjectiveOutcomeQuerySchema);
export const isObjectiveReview = objectiveGuard(ObjectiveReviewSchema);
