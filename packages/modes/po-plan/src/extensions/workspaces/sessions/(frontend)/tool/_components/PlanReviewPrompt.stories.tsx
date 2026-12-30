import type { ToolPromptRenderProps } from '@agimon-ai/po-core/web';
import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { PLAN_REVIEW_OPTIONS, PLAN_REVIEW_TITLE } from '../../../../../../types/planApi';
import { PlanReviewPrompt } from './PlanReviewPrompt';

const noop = (): void => undefined;
const promptProps = (id: string): ToolPromptRenderProps => ({
  ...toolMessagePropsFixture({ toolName: 'complete_plan', running: true }).props,
  dialog: {
    id,
    method: 'select',
    title: PLAN_REVIEW_TITLE,
    message: '',
    options: PLAN_REVIEW_OPTIONS,
    placeholder: '',
    prefill: '',
  },
  answer: noop,
  cancel: noop,
});

function Target({ collapsed = false, scheme = 'light' }: { collapsed?: boolean; scheme?: 'light' | 'dark' }) {
  return (
    <div
      ref={(node) => {
        if (node) applyTheme(builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!, node);
      }}
      className="w-screen bg-po-bg p-6"
    >
      <div data-testid="plan-review-target" className="overflow-hidden rounded-md border border-po-border bg-po-panel">
        <PlanReviewPrompt {...promptProps('prompt-1')} defaultExpanded={!collapsed} />
      </div>
    </div>
  );
}

const meta = {
  title: 'Plan/PlanReviewPrompt',
  component: PlanReviewPrompt,
  tags: ['style-system', 'web', 'mockup'],
};
export default meta;
export const Playground = { render: () => <Target /> };
export const PlaygroundDark = { render: () => <Target scheme="dark" /> };
export const Collapsed = { render: () => <Target collapsed /> };
export const CollapsedDark = { render: () => <Target collapsed scheme="dark" /> };
