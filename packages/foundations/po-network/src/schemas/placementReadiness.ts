import { Type } from 'typebox';
const strict = { additionalProperties: false };
const timestamp = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
export const readinessRow = Type.Object(
  {
    target: Type.Object({ networkId: Type.String(), hostId: Type.String(), workspaceId: Type.String() }, strict),
    generation: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    observedAt: timestamp,
    expiresAt: timestamp,
    state: Type.Union([
      Type.Literal('ready'),
      Type.Literal('busy'),
      Type.Literal('incompatible'),
      Type.Literal('unavailable'),
    ]),
    capabilities: Type.Array(Type.Union([Type.Literal('shell'), Type.Literal('attached-computer')]), {
      maxItems: 2,
      uniqueItems: true,
    }),
    reasons: Type.Optional(
      Type.Array(
        Type.Union([
          Type.Literal('runtime'),
          Type.Literal('definition'),
          Type.Literal('package'),
          Type.Literal('binding'),
        ]),
        { maxItems: 4, uniqueItems: true },
      ),
    ),
  },
  strict,
);
