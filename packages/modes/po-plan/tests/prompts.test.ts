import { describe, expect, it } from 'vitest';

import {
  buildFlavorPlanningPrompt,
  buildNormalPlanningPrompt,
  buildPlanModeBasePrompt,
  type PlanHostCapabilities,
} from '../src/exports/prompts';

const FULL_CAPABILITIES: PlanHostCapabilities = {
  completePlanTakesDecision: true,
  narratesReview: true,
};

describe('planning flavor prompts', () => {
  it('builds normal planning guidance with the configured private directory', () => {
    // The delegation brief lives in the shared base block now, so the guidance the normal flavor
    // used to repeat is asserted on the prompt the host actually sends.
    const prompt = `${buildPlanModeBasePrompt('/private/plans', FULL_CAPABILITIES)}\n\n${buildNormalPlanningPrompt()}`;

    expect(prompt).toContain('[PLAN MODE ACTIVE: NORMAL]');
    expect(prompt).toContain('/private/plans');
    expect(prompt).toContain('read-only');
    expect(prompt).toContain('read, grep, find and ls, without MCP tools or extensions');
    expect(prompt).toContain(
      'Exploration tools (including bash, code-mode namespaces, and inspection tools) remain available',
    );
    expect(prompt).toContain(
      'Write and edit tools (write, edit, files.write, files.edit, fs.* mutations, and canvas.* mutations) are blocked',
    );
    expect(prompt).toContain('temporary:<path>.canvas.json');
  });

  it.each([
    [false, true],
    [true, false],
  ])('tells a host whose complete_plan takes a decision (%s) to yield on the pending receipt: %s', (takes, yields) => {
    const prompt = buildPlanModeBasePrompt('/private/plans', {
      completePlanTakesDecision: takes,
      narratesReview: false,
    });
    expect(prompt.includes('End the turn right away; Po resumes you automatically with the decision.')).toBe(yields);
    expect(prompt.includes('Never poll or call complete_plan again while it is pending.')).toBe(yields);
  });

  it('asks every plan to end with a bounded Definition of Done', () => {
    const prompt = buildPlanModeBasePrompt('/private/plans', FULL_CAPABILITIES);
    expect(prompt).toContain(
      'End the plan with a `## Definition of Done` section of 1 to 12 concise, observable `- [ ]` bullets, each at most 300 characters.',
    );
  });

  it('builds the normal flavor prompt', () => {
    expect(buildFlavorPlanningPrompt('normal')).toContain('[PLAN MODE ACTIVE: NORMAL]');
  });
});
