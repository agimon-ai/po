import { Data } from 'effect';

import type { WorkflowRunWait, WorkflowStepWait } from '../schemas/workflowEngine';
import type { WorkflowSignal } from './workflowPlatform';

export interface WorkflowInterruptContext {
  phase: string;
  jobName?: string;
  stepName?: string;
  commandPreview?: string;
  source?: string;
}

export interface WorkflowInterruptedErrorOptions {
  cause?: unknown;
  context?: WorkflowInterruptContext;
}

/**
 * Structured interruption error for workflow shutdown paths.
 */
export class WorkflowInterruptedError extends Data.Error<{
  readonly signal: WorkflowSignal;
  readonly context?: WorkflowInterruptContext;
  readonly cause?: unknown;
}> {
  readonly _tag: 'WorkflowInterruptedError' | 'WorkflowParkedError' = 'WorkflowInterruptedError';
  readonly code = 'WORKFLOW_INTERRUPTED' as const;

  constructor(props: {
    readonly signal: WorkflowSignal;
    readonly context?: WorkflowInterruptContext;
    readonly cause?: unknown;
  }) {
    super({ signal: props.signal, context: props.context, cause: props.cause ?? props.context });
  }

  override get name(): string {
    return this._tag;
  }

  override get message(): string {
    const contextSuffix = this.context ? ` during ${this.context.phase}` : '';
    return `Workflow interrupted by ${this.signal}${contextSuffix}`;
  }
}

/** A parked step as its runner knows it; the job adds where in its attempt the step sits. */
export type ParkedStep = Omit<WorkflowStepWait, 'slot'> & { slot?: string };

/**
 * The run stops because its agent steps wait on the person's approval, not because it was stopped. It unwinds as
 * an interruption without `post:`, and `wait` is set once the job knows its attempt.
 */
export class WorkflowParkedError extends WorkflowInterruptedError {
  override readonly _tag = 'WorkflowParkedError' as const;
  readonly steps: readonly ParkedStep[];
  readonly wait?: Omit<WorkflowRunWait, 'parkedRunId' | 'revision' | 'blocked'>;

  constructor(props: {
    readonly steps: readonly ParkedStep[];
    readonly wait?: Omit<WorkflowRunWait, 'parkedRunId' | 'revision' | 'blocked'>;
  }) {
    const names = props.steps.map((step) => `"${step.stepName}"`).join(', ');
    super({ signal: 'SIGTERM', context: { phase: 'approval wait', stepName: names } });
    this.steps = props.steps;
    this.wait = props.wait;
  }

  override get message(): string {
    const names = this.steps.map((step) => `"${step.stepName}"`).join(', ');
    return `Waiting for the person's approval at ${names}.`;
  }
}
