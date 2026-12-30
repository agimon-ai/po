import { defineToolRenderer } from '@agimon-ai/po-core/native';

import { PlanReviewPrompt } from './_components/PlanReviewPrompt.native';
import { PlanToolMessage } from './_components/PlanToolMessage.native';
import { claimsPlanReviewPrompt, planActivity, type PLAN_TOOL_NAMES } from './_lib/planToolRender';

/*
 * The phone half of plan.web.tsx: one card for every plan tool. The names are
 * spelled out because the native renderer check reads only `.native.` files;
 * `satisfies` keeps them to the shared PLAN_TOOL_NAMES list.
 */
export default defineToolRenderer({
  tools: ['record_debug_evidence', 'run_fable_plan', 'write_plan', 'complete_plan'] satisfies Array<
    (typeof PLAN_TOOL_NAMES)[number]
  >,
  message: PlanToolMessage,
  activity: planActivity,
  prompt: { claims: claimsPlanReviewPrompt, component: PlanReviewPrompt },
});
