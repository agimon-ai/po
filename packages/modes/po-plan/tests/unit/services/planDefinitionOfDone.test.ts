import { describe, expect, it } from 'vitest';

import {
  extractPlanDefinitionOfDone,
  finalPlanCriteria,
  formatGoalDefinitionOfDone,
  PLAN_DOD_TRACKED_TASKS,
} from '../../../src/services/planDefinitionOfDone';

describe('plan Definition of Done', () => {
  it('reads the last Definition of Done section, stripping markers and duplicates', () => {
    const plan = [
      '# Plan',
      '## Definition of Done',
      '- Old criterion.',
      '## Steps',
      '1. Do it.',
      '## definition of done',
      '- [ ] Tests pass.',
      '- [x] tests pass.',
      '2) Lint is clean.',
      '* - Docs updated.',
      'Not a list item.',
      '### Notes stay inside',
      '- Nested heading item.',
      '# Appendix',
      '- Outside.',
    ].join('\n');
    expect(extractPlanDefinitionOfDone(plan)).toEqual({
      criteria: ['Tests pass.', 'Lint is clean.', 'Docs updated.', 'Nested heading item.'],
      warnings: [],
      truncated: false,
      totalFound: 4,
    });
  });

  it('falls back to Acceptance Criteria, then Proof of Done, and warns when none exists', () => {
    expect(extractPlanDefinitionOfDone('## Proof of Done\n- A\n## Acceptance Criteria\n- B\n').criteria).toEqual(['B']);
    expect(extractPlanDefinitionOfDone('## Proof of Done\n- A\n').criteria).toEqual(['A']);
    expect(extractPlanDefinitionOfDone('# Plan\n').warnings).toEqual([
      'The plan has no ## Definition of Done section.',
    ]);
    expect(extractPlanDefinitionOfDone('## Definition of Done\ntext\n').warnings).toEqual([
      'The ## Definition of Done section lists no criteria.',
    ]);
  });

  it('caps at 12 criteria of 300 characters and reports truncation', () => {
    const items = Array.from({ length: 14 }, (_, i) => `- Item ${i + 1}`);
    items.push(`- ${'y'.repeat(400)}`);
    const result = extractPlanDefinitionOfDone(`## Definition of Done\n${items.join('\n')}\n`);
    expect(result.criteria).toHaveLength(12);
    expect(result.totalFound).toBe(15);
    expect(result.truncated).toBe(true);
    expect(result.warnings).toEqual([
      'Only the first 12 of 15 criteria are kept.',
      '1 criteria were shortened to 300 characters.',
    ]);
  });

  it('appends the tracked-task criterion only with task tracking and when not already present', () => {
    const plan = '## Definition of Done\n- Tests pass.\n';
    expect(finalPlanCriteria(plan, false).criteria).toEqual(['Tests pass.']);
    expect(finalPlanCriteria(plan, true).criteria).toEqual(['Tests pass.', PLAN_DOD_TRACKED_TASKS]);
    expect(finalPlanCriteria('## Definition of Done\n- Every tracked task is done.\n', true).criteria).toEqual([
      'Every tracked task is done.',
    ]);
    expect(finalPlanCriteria('# Plan\n', true).criteria).toEqual([PLAN_DOD_TRACKED_TASKS]);
    const full = Array.from({ length: 12 }, (_, i) => `- Item ${i + 1}`).join('\n');
    const capped = finalPlanCriteria(`## Definition of Done\n${full}\n`, true);
    expect(capped).toMatchObject({ truncated: true, totalFound: 13 });
    expect(capped.criteria).not.toContain(PLAN_DOD_TRACKED_TASKS);
  });

  it('renders every criterion and the truncation warning', () => {
    expect(formatGoalDefinitionOfDone({ criteria: ['A', 'B'], warnings: [], truncated: false, totalFound: 2 })).toBe(
      '## Goal Definition of Done\n\n- c1: A\n- c2: B',
    );
    expect(formatGoalDefinitionOfDone({ criteria: ['A'], warnings: [], truncated: true, totalFound: 3 })).toContain(
      'Warning: truncated (1 of 3 criteria kept)',
    );
  });
});
