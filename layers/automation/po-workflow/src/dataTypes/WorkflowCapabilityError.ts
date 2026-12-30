import { Data } from 'effect';

export type WorkflowCapabilityErrorCode = 'WORKFLOW_SHELL_UNAVAILABLE' | 'WORKFLOW_CODE_MODE_UNAVAILABLE';

/** Where a workflow needs a capability this host lacks, as a reader finds it in the file. */
export interface WorkflowCapabilityNeed {
  readonly location: string;
  readonly feature: string;
}

/**
 * Raised before any effect when a workflow needs a capability this host does not mount, such as a
 * shell on a Worker. Nothing was admitted, spawned or written.
 */
export class WorkflowCapabilityError extends Data.TaggedError('WorkflowCapabilityError')<{
  readonly code: WorkflowCapabilityErrorCode;
  readonly message: string;
  readonly needs: readonly WorkflowCapabilityNeed[];
}> {
  constructor(props: {
    readonly code: WorkflowCapabilityErrorCode;
    readonly message: string;
    readonly needs?: readonly WorkflowCapabilityNeed[];
  }) {
    super({ code: props.code, message: props.message, needs: props.needs ?? [] });
  }
}
