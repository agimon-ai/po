import { Schema } from 'effect';

import { mutableStruct, objectiveGuard, objectiveText, positiveInteger } from './objectiveFields';

const name = objectiveText(200);
const percent = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1000 }));

export const ObjectiveRulesSchema = mutableStruct({
  /** May create, redefine and retire objectives of positions below it. */
  mayAssign: Schema.optional(Schema.Boolean),
  /** How far it may move a report's target, as a share of the distance from start to target. */
  targetChange: Schema.optional(mutableStruct({ raisePercent: percent, lowerPercent: percent })),
  report: Schema.optional(
    mutableStruct({
      to: Schema.Literals(['supervisor', 'owner']),
      every: Schema.Literals(['daily', 'weekly', 'monthly']),
      at: Schema.String.check(Schema.isPattern(/^([01][0-9]|2[0-3]):[0-5][0-9]$/)),
      timeZone: objectiveText(64),
    }),
  ),
  /** What alerts the owner at once, beyond decisions that need them. */
  alerts: Schema.optional(
    Schema.mutable(Schema.Array(Schema.Literals(['missed', 'falling', 'blocked']))).check(
      Schema.isMaxLength(3),
      Schema.isUnique(),
    ),
  ),
  /**
   * Business numbers the owner shares with objectives of exactly this scope. They are never inherited. Without an
   * entry the number is unavailable.
   */
  metrics: Schema.optional(
    Schema.mutable(Schema.Array(mutableStruct({ objectiveId: name, sourceId: name, metricId: name }))).check(
      Schema.isMaxLength(50),
    ),
  ),
  /** Whether these positions review each day. On unless the owner turns it off. */
  dailyReview: Schema.optional(Schema.Boolean),
  moveUpAfterHours: Schema.optional(positiveInteger.check(Schema.isLessThanOrEqualTo(720))),
  /** Organization only. Stops new claims and proposals and keeps the book readable. */
  paused: Schema.optional(Schema.Boolean),
});
export type ObjectiveRules = typeof ObjectiveRulesSchema.Type;
export const isObjectiveRules = objectiveGuard(ObjectiveRulesSchema);
