import { Schema } from 'effect';
import { Type } from 'typebox';

import { mutableStruct, nonnegativeInteger, objectiveGuard, objectiveText, positiveInteger } from './objectiveFields';

const field = objectiveText(2048).check(Schema.isPattern(/^\S(?:.*\S)?$/));

const report = {
  objectiveId: field,
  definitionToken: field,
  window: field,
  actual: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  evidenceRef: field,
  runId: field,
  corrects: Schema.optional(field),
};

const ObjectiveReportSchema = mutableStruct(report);
export type ObjectiveReport = typeof ObjectiveReportSchema.Type;

const ObjectiveKeySchema = mutableStruct({
  ownerType: Schema.Literals(['organization', 'workspace', 'position']),
  ownerId: field,
  objectiveId: field,
});

const claim = {
  readingId: field,
  key: ObjectiveKeySchema,
  expectedRevision: positiveInteger,
  amount: Schema.Finite,
  corrects: Schema.optional(field),
};
const ObjectiveClaimSchema = Schema.Union([
  mutableStruct({ ...claim, evidenceKey: field }),
  mutableStruct({ ...claim, toolCallId: field }),
]);

const ObjectiveStatusSchema = mutableStruct({ runId: Schema.optional(field) });

const ObjectiveActionSchema = Schema.Union([
  mutableStruct({ action: Schema.Literal('status'), runId: Schema.optional(field) }),
  mutableStruct({ action: Schema.Literal('record'), ...report }),
]);

const ObjectiveReportQuerySchema = mutableStruct({
  positionId: Schema.optional(objectiveText(200)),
  periodStart: Schema.optional(nonnegativeInteger),
});
export const isObjectiveAction = objectiveGuard(ObjectiveActionSchema);
export const isObjectiveClaim = objectiveGuard(ObjectiveClaimSchema);
export const isObjectiveReport = objectiveGuard(ObjectiveReportSchema);
export const isObjectiveReportQuery = objectiveGuard(ObjectiveReportQuerySchema);
export const isObjectiveStatus = objectiveGuard(ObjectiveStatusSchema);

const toolField = Type.String({ minLength: 1, maxLength: 2048, pattern: '^\\S(?:.*\\S)?$' });

// Provider tool schemas require a top-level object. Dispatch validates the action-specific shape.
export const ObjectiveToolSchema = Type.Object(
  {
    action: Type.Union([Type.Literal('status'), Type.Literal('record')]),
    objectiveId: Type.Optional(toolField),
    definitionToken: Type.Optional(toolField),
    window: Type.Optional(toolField),
    actual: Type.Optional(Type.Number({ minimum: 0 })),
    evidenceRef: Type.Optional(
      Type.String({
        ...toolField,
        description: 'Distinct evidence attesting these units satisfy the done condition.',
      }),
    ),
    runId: Type.Optional(toolField),
    corrects: Type.Optional(toolField),
  },
  { additionalProperties: false },
);
