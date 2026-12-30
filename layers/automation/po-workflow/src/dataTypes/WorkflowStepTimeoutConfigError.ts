import { Data } from 'effect';

export interface WorkflowStepTimeoutConfigContext {
  stepName: string;
  configKey: string;
  timeoutValue: unknown;
}

export interface WorkflowStepTimeoutConfigErrorOptions {
  cause?: unknown;
}

/**
 * Structured error raised when a timeout-related config field is malformed for a workflow step.
 */
export class WorkflowStepTimeoutConfigError extends Data.TaggedError('WorkflowStepTimeoutConfigError')<{
  readonly context: WorkflowStepTimeoutConfigContext;
  readonly cause?: unknown;
}> {
  readonly code = 'WORKFLOW_STEP_TIMEOUT_CONFIG_INVALID' as const;

  constructor(props: { readonly context: WorkflowStepTimeoutConfigContext; readonly cause?: unknown }) {
    super({ context: props.context, cause: props.cause ?? props.context });
  }

  override get message(): string {
    return `Invalid ${this.context.configKey} for workflow step "${this.context.stepName}"`;
  }
}
