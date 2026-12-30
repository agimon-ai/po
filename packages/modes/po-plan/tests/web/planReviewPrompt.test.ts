import type { ToolPromptDialog } from '@agimon-ai/po-core/web';
import { renderPlugin, toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { describe, expect, it, vi } from 'vitest';

import { webPlugin as scopedWebPlugin } from '../../generated/web';
import { PlanReviewPrompt } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/PlanReviewPrompt';
import { claimsPlanReviewPrompt } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/planToolRender';
import {
  CONTINUE_PLANNING_CHOICE,
  EXIT_PLAN_MODE_CHOICE,
  PLAN_REVIEW_OPTIONS,
  PLAN_REVIEW_TITLE,
} from '../../src/types/planApi';
const REVIEW_TOOL_NAME = 'complete_plan';
const webPlugin = {
  id: scopedWebPlugin.id,
  ...scopedWebPlugin.host,
  ...scopedWebPlugin.workspace,
  ...scopedWebPlugin.session,
};

function dialog(patch: Partial<ToolPromptDialog> = {}): ToolPromptDialog {
  return {
    id: 'plan-review-1',
    method: 'select',
    title: PLAN_REVIEW_TITLE,
    message: '',
    options: PLAN_REVIEW_OPTIONS,
    placeholder: '',
    prefill: '',
    ...patch,
  };
}

describe('the plan review composer prompt', () => {
  it('claims only the selector opened by complete_plan', () => {
    expect(claimsPlanReviewPrompt(dialog())).toBe(true);
    expect(claimsPlanReviewPrompt(dialog({ title: 'Another question' }))).toBe(false);
    expect(claimsPlanReviewPrompt(dialog({ method: 'confirm' }))).toBe(false);
    expect(claimsPlanReviewPrompt(dialog({ options: ['Continue planning', 'Exit'] }))).toBe(false);
    expect(claimsPlanReviewPrompt(dialog({ options: [...PLAN_REVIEW_OPTIONS].reverse() }))).toBe(false);
    expect(claimsPlanReviewPrompt(dialog({ options: [...PLAN_REVIEW_OPTIONS, 'Other'] }))).toBe(false);
  });

  it('renders both decisions where the chat composer normally sits', () => {
    const rendered = renderPlugin(PlanReviewPrompt, {
      ...toolMessagePropsFixture({ toolName: REVIEW_TOOL_NAME, running: true }).props,
      dialog: dialog(),
      answer: vi.fn(),
      cancel: vi.fn(),
    });

    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('data-testid="plan-review-prompt"');
    expect(rendered.includes(EXIT_PLAN_MODE_CHOICE)).toBe(true);
    expect(rendered.includes(CONTINUE_PLANNING_CHOICE)).toBe(true);
    expect(rendered.includes('Review the plan in the conversation')).toBe(true);
    expect(rendered.html).toContain('aria-expanded="true"');
  });

  it('keeps only the disclosure and pending state when initially collapsed', () => {
    const answer = vi.fn();
    const cancel = vi.fn();
    const rendered = renderPlugin(PlanReviewPrompt, {
      ...toolMessagePropsFixture({ toolName: REVIEW_TOOL_NAME, running: true }).props,
      dialog: dialog(),
      answer,
      cancel,
      defaultExpanded: false,
    });
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('aria-expanded="false"');
    expect(rendered.includes('Awaiting decision')).toBe(true);
    expect(rendered.includes(EXIT_PLAN_MODE_CHOICE)).toBe(false);
    expect(rendered.includes(CONTINUE_PLANNING_CHOICE)).toBe(false);
    expect(rendered.html).not.toContain('plan-review-cancel');
    expect(answer).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it('registers the composer prompt on the complete_plan renderer', () => {
    const renderer = webPlugin.toolRenderers?.find((entry) => entry.tools.includes(REVIEW_TOOL_NAME));

    expect(renderer?.prompt?.component).toBe(PlanReviewPrompt);
    expect(renderer?.prompt?.claims?.(dialog(), {})).toBe(true);
  });

  // complete_plan run through exec has no Plan tool card running, so the dialog itself must be claimed.
  it('claims the review dialog independently of the tool card that opened it', () => {
    const fill = webPlugin.fills?.find((entry) => entry.slot === 'dialog-prompt');
    const data = fill?.data as { claims(dialog: ToolPromptDialog): boolean; component: unknown } | undefined;

    expect(data?.component).toBe(PlanReviewPrompt);
    expect(data?.claims(dialog())).toBe(true);
    expect(data?.claims(dialog({ title: 'Another question' }))).toBe(false);
  });
});
