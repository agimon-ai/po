import { defineFill, type DialogPromptContribution } from '@agimon-ai/po-core/native';

import { PlanReviewPrompt } from '../tool/_components/PlanReviewPrompt.native';
import { claimsPlanReviewPrompt } from '../tool/_lib/planToolRender';

/** Fills slot `dialog-prompt`: the plan review composer, whether complete_plan ran directly or through exec. */
export default defineFill({
  id: 'plan-review',
  data: { claims: claimsPlanReviewPrompt, component: PlanReviewPrompt } satisfies DialogPromptContribution,
});
