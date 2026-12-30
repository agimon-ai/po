import type { ReviewFinding } from '../../schemas/review';
import type { ReviewAttemptBudget } from '../../schemas/reviewFreshness';

export function formatReviewFeedback(
  findings: readonly ReviewFinding[],
  budgets: readonly ReviewAttemptBudget[],
  options?: { nextStep?: string },
): string {
  const byRule = new Map(budgets.map((budget) => [budget.ruleId, budget]));
  return findings
    .map(({ ruleId, message, observed, expected, fixHint }) => {
      const parts = [`${ruleId}: ${message}`];
      if (observed) parts.push(`Observed: ${observed}`);
      if (expected) parts.push(`Expected: ${expected}`);
      if (fixHint) parts.push(fixHint);

      const budget = byRule.get(ruleId);
      if (budget?.maxAttempts !== undefined) {
        const { attemptsUsed, maxAttempts } = budget;
        const remaining = budget.attemptsRemaining ?? Math.max(0, maxAttempts - attemptsUsed);
        const noun = remaining === 1 ? 'attempt' : 'attempts';
        parts.push(`Attempt ${attemptsUsed} of ${maxAttempts} (${remaining} ${noun} remaining).`);
        if (remaining === 0 && options?.nextStep) parts.push(options.nextStep);
      }
      return parts.join(' ');
    })
    .join('\n');
}
