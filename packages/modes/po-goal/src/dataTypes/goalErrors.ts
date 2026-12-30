import { Data } from 'effect';

export class GoalHistoryError extends Data.TaggedError('GoalHistoryError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
export class GoalIoError extends Data.Error<{
  readonly message: string;
  readonly cause?: unknown;
}> {
  readonly _tag: 'GoalIoError' | 'GoalReviewRejected' = 'GoalIoError';
  override get name(): string {
    return this._tag;
  }
  get code() {
    return this.cause instanceof Error && 'code' in this.cause ? this.cause.code : undefined;
  }
}
/** A scored review that did not accept the claim. The agent receives its score and verdict. */
export class GoalReviewRejected extends GoalIoError {
  override readonly _tag = 'GoalReviewRejected' as const;
  readonly score: number | undefined;
  readonly verdict: string;
  readonly failedCriteria?: readonly string[];
  constructor(props: {
    readonly score: number | undefined;
    readonly verdict: string;
    readonly failedCriteria?: readonly string[];
  }) {
    super({ message: props.verdict });
    this.score = props.score;
    this.verdict = props.verdict;
    this.failedCriteria = props.failedCriteria;
  }
}
/** Stable failure codes the goal namespace declares, so code mode records them as expected failures. */
export const GOAL_ERROR_CODES = [
  'member/invalid_args',
  'goal/not_eligible',
  'goal/pending_messages',
  'goal/background_pending',
  'goal/approval_pending',
  'goal/already_completing',
  'goal/review_unavailable',
  'goal/approval_unavailable',
  'goal/run_ended',
] as const;
export type GoalErrorCode = (typeof GOAL_ERROR_CODES)[number];
/**
 * An expected goal refusal with a declared code. Separate from GoalIoError,
 * whose code is a getter that reads its cause.
 */
export class GoalError extends Data.TaggedError('GoalError')<{
  readonly code: GoalErrorCode;
  readonly message: string;
  readonly cause?: unknown;
}> {}
