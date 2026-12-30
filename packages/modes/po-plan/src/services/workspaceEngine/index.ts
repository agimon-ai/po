import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { finalPlanCriteria, formatGoalDefinitionOfDone } from '../planDefinitionOfDone';
import { PlanRepository } from '../planRepository';

/** Only the plan itself can supply criteria, never the appended decision section. */
export function planReview(planText: string, taskTracking: boolean, decisionSection: string) {
  const dod = finalPlanCriteria(planText, taskTracking);
  const sections = [
    ...(decisionSection ? [decisionSection] : []),
    ...(dod.criteria.length > 0 || dod.truncated ? [formatGoalDefinitionOfDone(dod)] : []),
  ];
  const content = sections.length ? `${planText.trimEnd()}\n\n${sections.join('\n\n')}\n` : planText;
  return { dod, content };
}

export const WorkspaceEngine = defineServiceContract<{
  readonly repository: typeof PlanRepository;
  readonly planReview: typeof planReview;
}>()('po/po-plan/engine', {
  scope: 'workspace',
  description: 'Prepare plan review content and goal criteria from the current invocation.',
});
export const makeWorkspaceEngine = Effect.sync(() => Object.freeze({ planReview, repository: { ...PlanRepository } }));
