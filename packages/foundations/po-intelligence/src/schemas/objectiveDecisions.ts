import { Schema } from 'effect';

import { mutableStruct, objectiveGuard, objectiveText, positiveInteger } from './objectiveFields';

const id = objectiveText(200);
const text = objectiveText(2_048);
const reason = objectiveText(2_000);
const revision = positiveInteger;

const KeySchema = mutableStruct({
  ownerType: Schema.Literals(['organization', 'workspace', 'position']),
  ownerId: id,
  objectiveId: id,
});

const draftFields = {
  measure: text,
  unit: text,
  kind: Schema.Literals(['count', 'level']),
  startValue: Schema.Finite,
  target: Schema.Finite,
  doneCondition: text,
  requiredEvidence: text,
  numberSource: Schema.Literals(['own', 'children']),
  parent: Schema.optional(KeySchema),
};
/** Either a repeating window or one deadline. */
const DraftSchema = Schema.Union([
  mutableStruct({
    ...draftFields,
    window: mutableStruct({
      period: Schema.Literals(['daily', 'weekly', 'monthly']),
      timeZone: objectiveText(64),
    }),
  }),
  mutableStruct({ ...draftFields, deadline: objectiveText(64) }),
]);

export const ObjectiveChangeSchema = Schema.Union([
  mutableStruct({ kind: Schema.Literal('create'), key: KeySchema, draft: DraftSchema }),
  mutableStruct({ kind: Schema.Literal('change'), key: KeySchema, expectedRevision: revision, draft: DraftSchema }),
  mutableStruct({ kind: Schema.Literal('retire'), key: KeySchema, expectedRevision: revision }),
]);

const ObjectiveProposalSchema = mutableStruct({
  change: ObjectiveChangeSchema,
  reason,
  evidence: Schema.optional(
    Schema.mutable(
      Schema.Array(
        Schema.Union([
          mutableStruct({ ref: text, copy: objectiveText(4_000), readingId: Schema.optional(id) }),
          mutableStruct({ ref: text, withheld: text, readingId: Schema.optional(id) }),
        ]),
      ),
    ).check(Schema.isMaxLength(10)),
  ),
});
export type ObjectiveProposal = typeof ObjectiveProposalSchema.Type;

const ObjectiveAnswerSchema = mutableStruct({
  decisionId: id,
  itemRevision: revision,
  digest: objectiveText(200),
  answer: Schema.Literals(['approve', 'decline']),
  reason: Schema.optional(reason),
});

const ObjectiveWithdrawalSchema = mutableStruct({ decisionId: id, reason });

/** The owner's answer over HTTP. The decision ID and digest travel in the path and If-Match. */
const ObjectiveAnswerBodySchema = mutableStruct({
  itemRevision: revision,
  answer: Schema.Literals(['approve', 'decline']),
  reason: Schema.optional(reason),
});
export const isObjectiveAnswer = objectiveGuard(ObjectiveAnswerSchema);
export const isObjectiveAnswerBody = objectiveGuard(ObjectiveAnswerBodySchema);
export const isObjectiveProposal = objectiveGuard(ObjectiveProposalSchema);
export const isObjectiveWithdrawal = objectiveGuard(ObjectiveWithdrawalSchema);
