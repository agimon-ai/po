import type { ReviewerSnapshot, ReviewFindingView, ReviewScoreCriterion } from '@agimon-ai/po-core/review';

import type { ActiveGoal } from '../../types/goal';

export const GOAL_REVIEWER_ID = 'goal';
export const GOAL_REVIEWER_LABEL = 'Goal';
export const GOAL_REVIEWER_ESCALATE_AFTER = 2;
export const GOAL_ESCALATION_WHY = 'Goal review failed twice';

export interface GoalReviewerSnapshotInput {
  readonly goal: ActiveGoal | undefined;
  readonly reviewEnabled: boolean;
  readonly checking: boolean;
  readonly escalationOpen: boolean;
  readonly updatedAt: number;
}

/** Stable fingerprint for a failed goal review: goal id plus sorted unique unmet criterion ids. */
export function goalReviewFingerprint(goalId: string, failedCriteria?: readonly string[]): string {
  const unmet = failedCriteria ? [...new Set(failedCriteria)].sort() : [];
  return unmet.length > 0 ? `${goalId}:${unmet.join(',')}` : goalId;
}

/** Build the single blocking finding for a failed goal review, or undefined when clean/accepted. */
export function buildGoalReviewFinding(goal: ActiveGoal): ReviewFindingView | undefined {
  const review = goal.lastReview;
  if (!review || review.accepted) return undefined;
  const failed = new Set(review.failedCriteria ?? []);
  const criteria: ReviewScoreCriterion[] = [];
  const seen = new Set<string>();
  for (const criterion of goal.criteria ?? []) {
    seen.add(criterion.id);
    criteria.push({ label: criterion.text, met: !failed.has(criterion.id) });
  }
  for (const id of review.failedCriteria ?? []) {
    if (!seen.has(id)) {
      seen.add(id);
      criteria.push({ label: id, met: false });
    }
  }
  const unmetCount = failed.size;
  const details: string[] = [];
  if (review.score !== undefined) details.push(`${review.score}/10`);
  if (unmetCount > 0) details.push(`${unmetCount} unmet ${unmetCount === 1 ? 'criterion' : 'criteria'}`);
  const title = details.length > 0 ? `Goal review failed (${details.join(', ')})` : 'Goal review failed';
  return {
    fingerprint: goalReviewFingerprint(goal.id, review.failedCriteria),
    severity: 'blocking',
    delivery: 'auto',
    title,
    evidence: {
      kind: 'score',
      ...(review.score === undefined ? {} : { score: review.score }),
      criteria,
    },
  };
}

/** Project the current goal and review state into a cheap {@link ReviewerSnapshot}. */
export function buildGoalReviewerSnapshot(input: GoalReviewerSnapshotInput): ReviewerSnapshot {
  const { goal, reviewEnabled, checking, escalationOpen, updatedAt } = input;
  const finding = goal && reviewEnabled ? buildGoalReviewFinding(goal) : undefined;
  const findings = finding ? [finding] : [];

  if (checking) {
    return {
      reviewerId: GOAL_REVIEWER_ID,
      state: 'checking',
      summary: 'Checking goal claim...',
      findings,
      updatedAt,
    };
  }

  if (!reviewEnabled) {
    return {
      reviewerId: GOAL_REVIEWER_ID,
      state: 'off',
      summary: 'Goal review is off',
      findings: [],
      updatedAt,
    };
  }

  if (!goal) {
    return {
      reviewerId: GOAL_REVIEWER_ID,
      state: 'clean',
      summary: 'Clean',
      findings: [],
      updatedAt,
    };
  }

  if (escalationOpen) {
    return {
      reviewerId: GOAL_REVIEWER_ID,
      state: 'needs-you',
      summary: GOAL_ESCALATION_WHY,
      findings,
      updatedAt,
    };
  }

  if (goal.completionFailedOnce && goal.status === 'active') {
    const score = goal.lastReview && !goal.lastReview.accepted ? goal.lastReview.score : undefined;
    return {
      reviewerId: GOAL_REVIEWER_ID,
      state: 'fixing',
      summary:
        score !== undefined
          ? `Goal review failed (${score}/10, round 1 of 2)`
          : 'Goal completion failed (round 1 of 2)',
      findings,
      updatedAt,
    };
  }

  if (goal.lastReview?.accepted) {
    return {
      reviewerId: GOAL_REVIEWER_ID,
      state: 'clean',
      summary: goal.lastReview.score !== undefined ? `Passed (${goal.lastReview.score}/10)` : 'Passed',
      handled: { outcome: 'Goal review passed' },
      findings: [],
      updatedAt,
    };
  }

  return {
    reviewerId: GOAL_REVIEWER_ID,
    state: 'clean',
    summary: 'Clean',
    findings,
    updatedAt,
  };
}
