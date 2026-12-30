import { type Static, Type } from 'typebox';

const strict = { additionalProperties: false } as const;
const id = Type.String({ minLength: 1, maxLength: 200 });
const text = Type.String({ minLength: 1, maxLength: 2_048 });
const reason = Type.String({ minLength: 1, maxLength: 2_000 });
const revision = Type.Integer({ minimum: 1 });

const KeySchema = Type.Object(
  {
    ownerType: Type.Union([Type.Literal('organization'), Type.Literal('workspace'), Type.Literal('position')]),
    ownerId: id,
    objectiveId: id,
  },
  strict,
);

const draftFields = {
  measure: text,
  unit: text,
  kind: Type.Union([Type.Literal('count'), Type.Literal('level')]),
  startValue: Type.Number(),
  target: Type.Number(),
  doneCondition: text,
  requiredEvidence: text,
  numberSource: Type.Union([Type.Literal('own'), Type.Literal('children')]),
  parent: Type.Optional(KeySchema),
};
/** Either a repeating window or one deadline. */
const DraftSchema = Type.Union([
  Type.Object(
    {
      ...draftFields,
      window: Type.Object(
        {
          period: Type.Union([Type.Literal('daily'), Type.Literal('weekly'), Type.Literal('monthly')]),
          timeZone: Type.String({ minLength: 1, maxLength: 64 }),
        },
        strict,
      ),
    },
    strict,
  ),
  Type.Object({ ...draftFields, deadline: Type.String({ minLength: 1, maxLength: 64 }) }, strict),
]);

export const ObjectiveChangeSchema = Type.Union([
  Type.Object({ kind: Type.Literal('create'), key: KeySchema, draft: DraftSchema }, strict),
  Type.Object({ kind: Type.Literal('change'), key: KeySchema, expectedRevision: revision, draft: DraftSchema }, strict),
  Type.Object({ kind: Type.Literal('retire'), key: KeySchema, expectedRevision: revision }, strict),
]);

export const ObjectiveProposalSchema = Type.Object(
  {
    change: ObjectiveChangeSchema,
    reason,
    evidence: Type.Optional(
      Type.Array(
        Type.Union([
          Type.Object(
            { ref: text, copy: Type.String({ minLength: 1, maxLength: 4_000 }), readingId: Type.Optional(id) },
            strict,
          ),
          Type.Object({ ref: text, withheld: text, readingId: Type.Optional(id) }, strict),
        ]),
        { maxItems: 10 },
      ),
    ),
  },
  strict,
);
export type ObjectiveProposal = Static<typeof ObjectiveProposalSchema>;

export const ObjectiveAnswerSchema = Type.Object(
  {
    decisionId: id,
    itemRevision: revision,
    digest: Type.String({ minLength: 1, maxLength: 200 }),
    answer: Type.Union([Type.Literal('approve'), Type.Literal('decline')]),
    reason: Type.Optional(reason),
  },
  strict,
);

export const ObjectiveWithdrawalSchema = Type.Object({ decisionId: id, reason }, strict);

/** The owner's answer over HTTP. The decision ID and digest travel in the path and If-Match. */
export const ObjectiveAnswerBodySchema = Type.Object(
  {
    itemRevision: revision,
    answer: Type.Union([Type.Literal('approve'), Type.Literal('decline')]),
    reason: Type.Optional(reason),
  },
  strict,
);
