export const GOAL_STATUSES = ['active', 'paused', 'blocked', 'usage_limited', 'budget_limited', 'complete'] as const;
/**
 * The longest objective a goal may hold. A constraint on the text itself rather
 * than on the command that sets it, so the parser, the codec, and the cockpit's
 * edit form all measure against the same number.
 */
export const MAX_OBJECTIVE_LENGTH = 4_000;
/** The most done criteria a goal may hold, and the longest each may be. */
export const MAX_GOAL_CRITERIA = 12;
export const MAX_CRITERION_LENGTH = 300;
/** One Definition of Done criterion, identified c1..c12 in order. */
export interface GoalCriterion {
  readonly id: string;
  readonly text: string;
}
/** The agent's per-criterion proof submitted with goal.complete. */
export interface GoalCriterionEvidence {
  readonly id: string;
  readonly status: 'met' | 'not_applicable';
  readonly evidence: string;
}
/** The outcome of the most recent goal review that actually ran. */
export interface GoalLastReview {
  readonly action: 'complete' | 'block' | 'resume';
  readonly accepted: boolean;
  readonly score?: number;
  readonly verdict: string;
  readonly failedCriteria?: readonly string[];
  readonly at: number;
}
export type GoalStatus = (typeof GOAL_STATUSES)[number];
export type SafetyPauseCause = 'continuation_limit' | 'no_progress';
export interface ActiveGoal {
  id: string;
  text: string;
  status: GoalStatus;
  startedAt: number;
  updatedAt: number;
  iteration: number;
  tokenBudget?: number;
  tokensUsed: number;
  timeUsedSeconds: number;
  baselineTokens: number;
  activeStartedAt?: number;
  idleConsumed?: boolean;
  completionFailedOnce?: boolean;
  /** Why a reviewed completion could not close at idle. The next continuation reports it once. */
  completionDeferredFailure?: string;
  closeRequest?: string;
  pendingClosureApprovalId?: string;
  automaticModelTurns: number;
  toolFreeRepeatCount: number;
  lastToolFreeOutputFingerprint?: string;
  blocker?: { reason: string; evidence: string; references?: string[] };
  safetyPauseCause?: SafetyPauseCause;
  safetyResetPending?: boolean;
  /** The person-set Definition of Done. The agent cannot change it. */
  criteria?: readonly GoalCriterion[];
  lastReview?: GoalLastReview;
}
export interface GoalStateData {
  goal: ActiveGoal | null;
}
export interface LoadedGoalState {
  goal?: ActiveGoal;
  source: 'none' | 'canonical';
  malformed: boolean;
}
export type GoalExecutionState = 'dormant' | 'executing' | 'retained';
export interface GoalRuntimeSnapshot {
  loaded: boolean;
  execution: GoalExecutionState;
  goal?: ActiveGoal;
}
