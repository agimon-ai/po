import { type Static, Type } from 'typebox';

const strict = { additionalProperties: false } as const;
const id = Type.String({ minLength: 1, maxLength: 200 });
const text = Type.String({ minLength: 1, maxLength: 2_000 });

const KeySchema = Type.Object(
  {
    ownerType: Type.Union([Type.Literal('organization'), Type.Literal('workspace'), Type.Literal('position')]),
    ownerId: id,
    objectiveId: id,
  },
  strict,
);

const review = {
  day: Type.String({ pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' }),
  /** One entry for each closed period the review lists. */
  periods: Type.Optional(
    Type.Array(
      Type.Object(
        {
          key: KeySchema,
          periodStart: Type.Integer({ minimum: 0 }),
          next: Type.Union([Type.Literal('keep'), Type.Literal('target'), Type.Literal('method')]),
          note: text,
          /** The proposal that asks for the new target or method. */
          decisionId: Type.Optional(id),
        },
        strict,
      ),
      { maxItems: 50 },
    ),
  ),
};

/** A review ends with one lesson, or says why nothing changes. Never both, never neither. */
export const ObjectiveReviewSchema = Type.Union([
  Type.Object(
    {
      ...review,
      lesson: Type.Object(
        {
          text,
          evidence: Type.Array(text, { minItems: 1, maxItems: 10 }),
          objective: Type.Optional(KeySchema),
        },
        strict,
      ),
    },
    strict,
  ),
  Type.Object({ ...review, noChange: text }, strict),
]);
export type ObjectiveReviewInput = Static<typeof ObjectiveReviewSchema>;

export const ObjectiveLessonQuerySchema = Type.Object({ positionId: Type.Optional(id) }, strict);

export const ObjectiveOutcomeQuerySchema = Type.Object(
  { key: KeySchema, revision: Type.Optional(Type.Integer({ minimum: 1 })) },
  strict,
);

export const ImprovementRequestSchema = Type.Object(
  { request: text, lessons: Type.Array(id, { minItems: 2, maxItems: 20, uniqueItems: true }) },
  strict,
);
export type ImprovementRequestInput = Static<typeof ImprovementRequestSchema>;

export const ImprovementAnswerSchema = Type.Object(
  { requestId: id, answer: Type.Union([Type.Literal('done'), Type.Literal('declined')]), note: text },
  strict,
);
export type ImprovementAnswer = Static<typeof ImprovementAnswerSchema>;
