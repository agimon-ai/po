import { type Static, Type } from 'typebox';

const name = Type.String({ minLength: 1, maxLength: 200 });
const percent = Type.Number({ minimum: 0, maximum: 1_000 });

export const ObjectiveRulesSchema = Type.Object(
  {
    /** May create, redefine and retire objectives of positions below it. */
    mayAssign: Type.Optional(Type.Boolean()),
    /** How far it may move a report's target, as a share of the distance from start to target. */
    targetChange: Type.Optional(
      Type.Object({ raisePercent: percent, lowerPercent: percent }, { additionalProperties: false }),
    ),
    report: Type.Optional(
      Type.Object(
        {
          to: Type.Union([Type.Literal('supervisor'), Type.Literal('owner')]),
          every: Type.Union([Type.Literal('daily'), Type.Literal('weekly'), Type.Literal('monthly')]),
          at: Type.String({ pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' }),
          timeZone: Type.String({ minLength: 1, maxLength: 64 }),
        },
        { additionalProperties: false },
      ),
    ),
    /** What alerts the owner at once, beyond decisions that need them. */
    alerts: Type.Optional(
      Type.Array(Type.Union([Type.Literal('missed'), Type.Literal('falling'), Type.Literal('blocked')]), {
        uniqueItems: true,
        maxItems: 3,
      }),
    ),
    /**
     * Business numbers the owner shares with objectives of exactly this scope. They are never inherited. Without an
     * entry the number is unavailable.
     */
    metrics: Type.Optional(
      Type.Array(Type.Object({ objectiveId: name, sourceId: name, metricId: name }, { additionalProperties: false }), {
        maxItems: 50,
      }),
    ),
    /** Whether these positions review each day. On unless the owner turns it off. */
    dailyReview: Type.Optional(Type.Boolean()),
    moveUpAfterHours: Type.Optional(Type.Integer({ minimum: 1, maximum: 720 })),
    /** Organization only. Stops new claims and proposals and keeps the book readable. */
    paused: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type ObjectiveRules = Static<typeof ObjectiveRulesSchema>;
