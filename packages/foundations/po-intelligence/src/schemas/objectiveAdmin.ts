import { type Static, Type } from 'typebox';

import { ObjectiveChangeSchema } from './objectiveDecisions';
import { ObjectiveRulesSchema } from './objectiveRules';

const strict = { additionalProperties: false } as const;

export const RuleScopeSchema = Type.Object(
  {
    scopeType: Type.Union([Type.Literal('organization'), Type.Literal('workspace'), Type.Literal('position')]),
    scopeId: Type.String({ minLength: 1, maxLength: 200 }),
  },
  strict,
);

export const ConfirmResultSchema = Type.Object({ readingId: Type.String({ minLength: 1, maxLength: 500 }) }, strict);

export const ObjectiveSetupSchema = Type.Object(
  {
    rules: Type.Optional(
      Type.Array(
        Type.Object(
          { scope: RuleScopeSchema, expectedRevision: Type.Integer({ minimum: 0 }), rules: ObjectiveRulesSchema },
          strict,
        ),
        { minItems: 1, maxItems: 100 },
      ),
    ),
    objectives: Type.Optional(Type.Array(ObjectiveChangeSchema, { minItems: 1, maxItems: 100 })),
    reason: Type.String({ minLength: 1, maxLength: 2_000 }),
  },
  { ...strict, minProperties: 2 },
);
export type ObjectiveSetup = Static<typeof ObjectiveSetupSchema>;
