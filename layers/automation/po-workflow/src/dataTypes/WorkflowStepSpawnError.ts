import { Data } from 'effect';

export interface WorkflowStepSpawnContext {
  commandPreview: string;
  source: string;
  stepName: string;
  workDir: string;
}

export interface WorkflowStepSpawnErrorOptions {
  cause?: unknown;
}

/**
 * Structured error raised when a workflow step cannot be spawned.
 */
export class WorkflowStepSpawnError extends Data.TaggedError('WorkflowStepSpawnError')<{
  readonly context: WorkflowStepSpawnContext;
  readonly cause?: unknown;
}> {
  readonly code = 'WORKFLOW_STEP_SPAWN_FAILED' as const;

  constructor(props: { readonly context: WorkflowStepSpawnContext; readonly cause?: unknown }) {
    super({ context: props.context, cause: props.cause ?? props.context });
  }

  override get message(): string {
    return `Failed to start workflow step "${this.context.stepName}"`;
  }
}
