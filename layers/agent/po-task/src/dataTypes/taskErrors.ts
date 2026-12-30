import { Data } from 'effect';

export const TASK_ERROR_CODES = ['invalid_input', 'task_not_found', 'write_forbidden', 'batch_rejected'] as const;
export type TaskErrorCode = (typeof TASK_ERROR_CODES)[number];

export class TaskError extends Data.TaggedError('TaskError')<{
  readonly code: TaskErrorCode;
  readonly message: string;
}> {}
