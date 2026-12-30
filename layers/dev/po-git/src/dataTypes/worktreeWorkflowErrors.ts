import { Data } from 'effect';

export class WorktreeWorkflowError extends Data.TaggedError('WorktreeWorkflowError')<{
  readonly code: 'not_started' | 'attempt_conflict' | 'unknown';
  readonly message: string;
  readonly cause?: unknown;
}> {}
