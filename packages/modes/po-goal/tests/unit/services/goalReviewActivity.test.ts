import { describe, expect, it } from 'vitest';

import { createGoal } from '../../../src/models/stateMachine';
import {
  buildGoalReviewerSnapshot,
  buildGoalReviewFinding,
  GOAL_ESCALATION_WHY,
  GOAL_REVIEWER_ID,
  goalReviewFingerprint,
} from '../../../src/services/goalServer/reviewActivity';

describe('goalReviewActivity helpers', () => {
  it('builds deterministic fingerprints from goal id and sorted unique unmet criteria', () => {
    expect(goalReviewFingerprint('g1')).toBe('g1');
    expect(goalReviewFingerprint('g1', [])).toBe('g1');
    expect(goalReviewFingerprint('g1', ['c3', 'c1', 'c2', 'c1'])).toBe('g1:c1,c2,c3');
  });

  it('builds one blocking finding with score evidence and criteria met flags for a failed review', () => {
    const goal = createGoal('Ship feature', undefined, {
      id: 'goal-1',
      criteria: [
        { id: 'c1', text: 'Unit tests pass' },
        { id: 'c2', text: 'Docs updated' },
        { id: 'c3', text: 'Typecheck clean' },
      ],
    });
    expect(buildGoalReviewFinding(goal)).toBeUndefined();

    goal.lastReview = {
      action: 'complete',
      accepted: true,
      score: 9,
      verdict: 'Score 9/10. Supported.',
      at: 100,
    };
    expect(buildGoalReviewFinding(goal)).toBeUndefined();

    goal.lastReview = {
      action: 'complete',
      accepted: false,
      score: 6,
      verdict: 'Score 6/10. Unmet criteria: c2.',
      failedCriteria: ['c2'],
      at: 200,
    };
    expect(buildGoalReviewFinding(goal)).toEqual({
      fingerprint: 'goal-1:c2',
      severity: 'blocking',
      delivery: 'auto',
      title: 'Goal review failed (6/10, 1 unmet criterion)',
      evidence: {
        kind: 'score',
        score: 6,
        criteria: [
          { label: 'Unit tests pass', met: true },
          { label: 'Docs updated', met: false },
          { label: 'Typecheck clean', met: true },
        ],
      },
    });
  });

  it('projects checking, off, clean, fixing and needs-you states accurately', () => {
    const goal = createGoal('Ship feature', undefined, {
      id: 'goal-2',
      criteria: [{ id: 'c1', text: 'Tests pass' }],
    });

    expect(
      buildGoalReviewerSnapshot({
        goal,
        reviewEnabled: false,
        checking: false,
        escalationOpen: false,
        updatedAt: 10,
      }),
    ).toMatchObject({ reviewerId: GOAL_REVIEWER_ID, state: 'off', findings: [], updatedAt: 10 });

    expect(
      buildGoalReviewerSnapshot({
        goal: undefined,
        reviewEnabled: true,
        checking: false,
        escalationOpen: false,
        updatedAt: 11,
      }),
    ).toMatchObject({ reviewerId: GOAL_REVIEWER_ID, state: 'clean', findings: [], updatedAt: 11 });

    expect(
      buildGoalReviewerSnapshot({
        goal,
        reviewEnabled: true,
        checking: true,
        escalationOpen: false,
        updatedAt: 12,
      }),
    ).toMatchObject({ reviewerId: GOAL_REVIEWER_ID, state: 'checking', updatedAt: 12 });

    goal.completionFailedOnce = true;
    goal.lastReview = {
      action: 'complete',
      accepted: false,
      score: 5,
      verdict: 'Score 5/10.',
      failedCriteria: ['c1'],
      at: 13,
    };

    const fixing = buildGoalReviewerSnapshot({
      goal,
      reviewEnabled: true,
      checking: false,
      escalationOpen: false,
      updatedAt: 13,
    });
    expect(fixing.state).toBe('fixing');
    expect(fixing.summary).toContain('round 1 of 2');
    expect(fixing.findings).toHaveLength(1);
    expect(fixing.findings[0]?.fingerprint).toBe('goal-2:c1');

    const escalated = buildGoalReviewerSnapshot({
      goal: { ...goal, status: 'paused', closeRequest: 'req-1' },
      reviewEnabled: true,
      checking: false,
      escalationOpen: true,
      updatedAt: 14,
    });
    expect(escalated.state).toBe('needs-you');
    expect(escalated.summary).toBe(GOAL_ESCALATION_WHY);
    expect(escalated.findings).toHaveLength(1);

    const passed = buildGoalReviewerSnapshot({
      goal: {
        ...goal,
        completionFailedOnce: undefined,
        lastReview: { action: 'complete', accepted: true, score: 10, verdict: 'Score 10/10.', at: 15 },
      },
      reviewEnabled: true,
      checking: false,
      escalationOpen: false,
      updatedAt: 15,
    });
    expect(passed.state).toBe('clean');
    expect(passed.handled).toEqual({ outcome: 'Goal review passed' });
    expect(passed.findings).toEqual([]);
  });
});
