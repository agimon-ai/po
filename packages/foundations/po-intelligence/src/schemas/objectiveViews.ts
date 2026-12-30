import { type Static, Type } from 'typebox';

const strict = { additionalProperties: false } as const;
const id = Type.String({ minLength: 1, maxLength: 200 });

/** Po checks size and which numbers the page may show. What it shows and how is up to its author. */
export const ObjectiveViewSchema = Type.Object(
  {
    viewId: Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,63}$' }),
    title: Type.String({ minLength: 1, maxLength: 120 }),
    html: Type.String({ minLength: 1, maxLength: 200_000 }),
    objectives: Type.Array(
      Type.Object(
        {
          ownerType: Type.Union([Type.Literal('organization'), Type.Literal('workspace'), Type.Literal('position')]),
          ownerId: id,
          objectiveId: id,
        },
        strict,
      ),
      { maxItems: 50 },
    ),
  },
  strict,
);
export type ObjectiveViewInput = Static<typeof ObjectiveViewSchema>;

export const ObjectiveViewRemovalSchema = Type.Object({ viewId: id }, strict);

const correctionId = Type.String({ pattern: '^[A-Za-z0-9-]{8,64}$' });
const words = Type.String({ minLength: 1, maxLength: 2_000, pattern: '\\S' });

/** The client makes the ID before it sends, so a repeat after a lost reply saves one correction. */
export const ViewCorrectionSchema = Type.Object(
  { correctionId, version: Type.Integer({ minimum: 1 }), text: words },
  strict,
);
export type ViewCorrectionInput = Static<typeof ViewCorrectionSchema>;

export const ViewCorrectionAnswerSchema = Type.Object({ correctionId, text: words }, strict);
export type ViewCorrectionAnswerInput = Static<typeof ViewCorrectionAnswerSchema>;
