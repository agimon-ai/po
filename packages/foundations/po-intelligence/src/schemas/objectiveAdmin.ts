import { Schema } from 'effect';

import { ObjectiveChangeSchema } from './objectiveDecisions';
import { mutableStruct, nonnegativeInteger, objectiveGuard, objectiveText } from './objectiveFields';
import { ObjectiveRulesSchema } from './objectiveRules';

const RuleScopeSchema = mutableStruct({
  scopeType: Schema.Literals(['organization', 'workspace', 'position']),
  scopeId: objectiveText(200),
});

const ConfirmResultSchema = mutableStruct({ readingId: objectiveText(500) });

const ObjectiveSetupSchema = mutableStruct({
  rules: Schema.optional(
    Schema.mutable(
      Schema.Array(
        mutableStruct({ scope: RuleScopeSchema, expectedRevision: nonnegativeInteger, rules: ObjectiveRulesSchema }),
      ),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  ),
  objectives: Schema.optional(
    Schema.mutable(Schema.Array(ObjectiveChangeSchema)).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  ),
  reason: objectiveText(2_000),
}).check(Schema.isMinProperties(2));
export type ObjectiveSetup = typeof ObjectiveSetupSchema.Type;
export const isConfirmResult = objectiveGuard(ConfirmResultSchema);
export const isObjectiveSetup = objectiveGuard(ObjectiveSetupSchema);
export const isRuleScope = objectiveGuard(RuleScopeSchema);
