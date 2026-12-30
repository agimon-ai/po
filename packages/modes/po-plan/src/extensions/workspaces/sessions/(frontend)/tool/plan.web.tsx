import { defineToolRenderer } from '@agimon-ai/po-core/web';

import { PlanReviewPrompt } from './_components/PlanReviewPrompt';
import { PlanToolMessage } from './_components/PlanToolMessage';
import { claimsPlanReviewPrompt, planActivity, PLAN_TOOL_NAMES } from './_lib/planToolRender';

export default defineToolRenderer({
  tools: [...PLAN_TOOL_NAMES],
  message: PlanToolMessage,
  activity: planActivity,
  prompt: { claims: claimsPlanReviewPrompt, component: PlanReviewPrompt },
});
