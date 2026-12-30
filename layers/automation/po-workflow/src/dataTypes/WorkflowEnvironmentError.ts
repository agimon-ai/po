import { Data } from 'effect';

import type { WorkflowEnvironmentBinding } from '../schemas/workflowEngine';

export type WorkflowEnvironmentErrorCode =
  | 'WORKFLOW_ENVIRONMENT_CHANGED'
  | 'WORKFLOW_ENVIRONMENT_UNAVAILABLE'
  | 'WORKFLOW_ENVIRONMENT_BINDING_REQUIRED';

export class WorkflowEnvironmentError extends Data.TaggedError('WorkflowEnvironmentError')<{
  readonly code: WorkflowEnvironmentErrorCode;
  readonly message: string;
  readonly expected?: WorkflowEnvironmentBinding;
  readonly actual?: WorkflowEnvironmentBinding;
  readonly cause?: unknown;
}> {}

export function isWorkflowEnvironmentError(error: unknown): error is WorkflowEnvironmentError {
  return error instanceof WorkflowEnvironmentError;
}
