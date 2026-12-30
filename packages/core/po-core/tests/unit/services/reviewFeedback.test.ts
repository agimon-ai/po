import { describe, expect, it } from 'vitest';

import type { ReviewFinding } from '../../../src/schemas/review';
import { formatReviewFeedback } from '../../../src/services/reviewFeedback';

const finding: ReviewFinding = {
  ruleId: 'title',
  severity: 'error',
  phase: 'before',
  message: 'Too long.',
  fixHint: 'Remove the subtitle.',
};

const budget = { ruleId: 'title', attemptsUsed: 1, escalationDue: false, duplicate: false };

describe('formatReviewFeedback', () => {
  it.each([
    [1, 'Attempt 1 of 3 (2 attempts remaining).'],
    [2, 'Attempt 2 of 3 (1 attempt remaining).'],
    [3, 'Attempt 3 of 3 (0 attempts remaining). Human review required.'],
  ] as const)('formats attempt %i', (attemptsUsed, suffix) => {
    const feedback = formatReviewFeedback(
      [finding],
      [
        {
          ...budget,
          attemptsUsed,
          maxAttempts: 3,
          attemptsRemaining: 3 - attemptsUsed,
          escalationDue: attemptsUsed === 3,
        },
      ],
      { nextStep: 'Human review required.' },
    );
    expect(feedback).toBe(`title: Too long. Remove the subtitle. ${suffix}`);
  });

  it('matches budgets by rule and preserves evidence without inventing a cap', () => {
    const feedback = formatReviewFeedback(
      [
        { ...finding, observed: '80 characters.', expected: '60 characters.' },
        { ...finding, ruleId: 'summary' },
      ],
      [{ ...budget, ruleId: 'summary', maxAttempts: 2 }, budget],
    );
    expect(feedback).toBe(
      'title: Too long. Observed: 80 characters. Expected: 60 characters. Remove the subtitle.\n' +
        'summary: Too long. Remove the subtitle. Attempt 1 of 2 (1 attempt remaining).',
    );
  });

  it('handles missing budgets and empty findings', () => {
    expect(formatReviewFeedback([finding], [])).toBe('title: Too long. Remove the subtitle.');
    expect(formatReviewFeedback([], [budget])).toBe('');
  });
});
