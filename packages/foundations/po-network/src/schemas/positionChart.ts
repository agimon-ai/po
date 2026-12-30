import { Type, type Static } from 'typebox';

const Id = Type.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$' });
const Reference = Type.String({ minLength: 1, maxLength: 512 });

const PositionDraftSchema = Type.Object(
  {
    id: Id,
    title: Type.String({ minLength: 1, maxLength: 120 }),
    responsibility: Type.Optional(Type.String({ maxLength: 1_000 })),
    workspaceId: Reference,
    role: Type.Union([Type.Literal('lead'), Type.Literal('member')]),
    reportsTo: Type.Optional(Id),
    lineSuspended: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

/** One reviewed chart edit: every change is saved, or none. */
export const PositionChartWriteSchema = Type.Object(
  {
    expectedRevision: Type.Integer({ minimum: 0 }),
    changes: Type.Array(
      Type.Union([
        Type.Object({ kind: Type.Literal('save'), position: PositionDraftSchema }, { additionalProperties: false }),
        Type.Object(
          {
            kind: Type.Literal('assign'),
            positionId: Id,
            sessionId: Type.Union([Reference, Type.Null()]),
          },
          { additionalProperties: false },
        ),
        Type.Object({ kind: Type.Literal('retire'), positionId: Id }, { additionalProperties: false }),
      ]),
      { minItems: 1, maxItems: 500 },
    ),
  },
  { additionalProperties: false },
);

export type PositionChartWrite = Static<typeof PositionChartWriteSchema>;
