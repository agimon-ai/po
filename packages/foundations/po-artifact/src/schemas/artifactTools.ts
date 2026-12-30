import { Type } from 'typebox';

export const ArtifactMoveInputSchema = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    /** A space id from the session's spaces; Personal when left out. */
    space: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
