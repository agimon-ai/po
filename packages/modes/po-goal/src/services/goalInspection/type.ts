import type { GoalStatus, SafetyPauseCause } from '../../types/goal';

export type GoalInspectionStatus = Exclude<GoalStatus, 'complete'>;

export type GoalCriteriaVerificationState = 'none' | 'failed' | 'accepted';

export interface GoalInspectionCriterion {
  readonly id: string;
  readonly text: string;
}

export interface GoalInspectionBudget {
  readonly tokensUsed: number;
  readonly tokenBudget?: number;
  readonly timeUsedSeconds: number;
}

export interface GoalInspectionContinuation {
  readonly active: boolean;
  readonly idleConsumed: boolean;
  readonly pendingCheck: boolean;
  readonly completionInProgress: boolean;
  readonly completionDeferred: boolean;
  readonly safetyPauseCause?: SafetyPauseCause;
}

export interface GoalInspectionBlockerSummary {
  readonly reason: string;
  readonly references?: readonly string[];
}

export interface GoalInspectionLastReview {
  readonly action: 'complete' | 'block' | 'resume';
  readonly accepted: boolean;
  readonly score?: number;
  readonly failedCriteria?: readonly string[];
  readonly at: number;
}

/**
 * Detached read-only summary of the active or retained goal.
 * Excludes mutable decision handles used by goal.complete, goal.block, and goal.resume.
 */
export interface GoalInspectionGoalSummary {
  readonly goalId: string;
  readonly status: GoalInspectionStatus;
  readonly objective: string;
  readonly revision: string;
  readonly updatedAt: number;
  readonly iteration: number;
  readonly automaticModelTurns: number;
  readonly budget: GoalInspectionBudget;
  readonly criteriaTotal: number;
  readonly unmetCriteria: readonly GoalInspectionCriterion[];
  readonly criteriaVerification: GoalCriteriaVerificationState;
  readonly continuation: GoalInspectionContinuation;
  readonly blockerSummary?: GoalInspectionBlockerSummary;
  readonly lastReview?: GoalInspectionLastReview;
}

export interface GoalInspectionSnapshot {
  readonly present: boolean;
  readonly goal: GoalInspectionGoalSummary | null;
}

export interface GoalInspectionProjectionInput {
  readonly goal: import('../../types/goal').ActiveGoal | undefined;
  readonly pendingCheck?: boolean;
  readonly completionInProgress?: boolean;
}

export interface GoalInspectionNamespaceOptions {
  readonly sessionId: string;
  readonly isLive: () => boolean;
  readonly inspect: () => GoalInspectionSnapshot;
  readonly source?: string;
}
