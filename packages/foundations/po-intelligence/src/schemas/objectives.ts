import { Type, type Static } from 'typebox';

const field = Type.String({ minLength: 1, maxLength: 2048, pattern: '^\\S(?:.*\\S)?$' });

const report = {
  objectiveId: field,
  definitionToken: field,
  window: field,
  actual: Type.Number({ minimum: 0 }),
  evidenceRef: Type.String({
    ...field,
    description: 'Distinct evidence attesting these units satisfy the done condition.',
  }),
  runId: field,
  corrects: Type.Optional(field),
};

export const ObjectiveReportSchema = Type.Object(report, { additionalProperties: false });
export type ObjectiveReport = Static<typeof ObjectiveReportSchema>;

const ObjectiveKeySchema = Type.Object(
  {
    ownerType: Type.Union([Type.Literal('organization'), Type.Literal('workspace'), Type.Literal('position')]),
    ownerId: field,
    objectiveId: field,
  },
  { additionalProperties: false },
);

const claim = {
  readingId: field,
  key: ObjectiveKeySchema,
  expectedRevision: Type.Integer({ minimum: 1 }),
  amount: Type.Number(),
  corrects: Type.Optional(field),
};
export const ObjectiveClaimSchema = Type.Union([
  Type.Object({ ...claim, evidenceKey: field }, { additionalProperties: false }),
  Type.Object({ ...claim, toolCallId: field }, { additionalProperties: false }),
]);

export const ObjectiveStatusSchema = Type.Object({ runId: Type.Optional(field) }, { additionalProperties: false });

// Provider tool schemas require a top-level object. Dispatch validates the action-specific shape.
export const ObjectiveToolSchema = Type.Object(
  {
    action: Type.Union([Type.Literal('status'), Type.Literal('record')]),
    ...Type.Partial(ObjectiveReportSchema).properties,
  },
  { additionalProperties: false },
);

export const ObjectiveActionSchema = Type.Union([
  Type.Object({ action: Type.Literal('status'), runId: Type.Optional(field) }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal('record'), ...report }, { additionalProperties: false }),
]);

export const ObjectiveReportQuerySchema = Type.Object(
  {
    positionId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    periodStart: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);
