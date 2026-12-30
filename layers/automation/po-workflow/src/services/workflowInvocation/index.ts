import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { PoWorkflowAdmissionsService } from '@agimon-ai/po-core/workflow';
import { Cause, type Context, Effect, Exit } from 'effect';

import { workflowBoundaryCause } from '../../dataTypes/workflowBoundaryFailure';
import { WorkflowLifecycleError } from '../../dataTypes/WorkflowLifecycleError';

export type WorkflowInvocation = Context.Service.Shape<typeof PoInvocation>;

export type WorkflowBoundaryOperation =
  | 'requirements'
  | 'validate'
  | 'launch'
  | 'recover'
  | 'read_admission'
  | 'read_outcome'
  | 'execute_step';

export interface WorkflowBoundaryOptions {
  readonly signal?: AbortSignal;
  readonly detached?: boolean;
}

/**
 * Run a workflow Effect through an invocation boundary, preserving the Promise ABI, void-valued
 * tracing span closure, and unwrapped domain errors.
 */
export async function runWorkflowBoundary<A, E>(
  invocation: WorkflowInvocation,
  operation: string,
  effect: Effect.Effect<A, E>,
  options?: WorkflowBoundaryOptions,
): Promise<A> {
  let operationExit: Exit.Exit<A, E> | undefined;
  const runOptions =
    options?.signal === undefined && options?.detached === undefined
      ? undefined
      : {
          signal: options.signal,
          ...(options.detached === undefined ? {} : { detached: options.detached }),
        };
  const exit = await invocation.runExit(
    effect.pipe(
      Effect.exit,
      // The span finishes with void, not an Exit carrying operation data or a defect.
      Effect.map((result) => {
        operationExit = result;
      }),
      Effect.withSpan(`po_workflow.${operation}`, undefined, { captureStackTrace: false }),
    ),
    runOptions,
  );
  if (operationExit) {
    if (Exit.isSuccess(operationExit)) return operationExit.value;
    if (Cause.hasInterruptsOnly(operationExit.cause))
      throw (
        options?.signal?.reason ?? new WorkflowLifecycleError({ message: 'Workflow service is no longer available.' })
      );
    throw workflowBoundaryCause(Cause.squash(operationExit.cause));
  }
  if (Exit.isFailure(exit)) {
    if (Cause.hasInterruptsOnly(exit.cause))
      throw (
        options?.signal?.reason ?? new WorkflowLifecycleError({ message: 'Workflow service is no longer available.' })
      );
    throw workflowBoundaryCause(Cause.squash(exit.cause));
  }
  throw new WorkflowLifecycleError({ message: 'Workflow service is no longer available.' });
}

/** Preserve the public Promise ABI and keep journal/registry rejection details out of tracing. */
export async function invokeWorkflow<A>(
  invocation: WorkflowInvocation,
  operation: WorkflowBoundaryOperation,
  run: () => Promise<A>,
): Promise<A> {
  let pending: Promise<A> | undefined;
  const dispatch = async () => run();
  try {
    await runWorkflowBoundary(
      invocation,
      operation,
      Effect.tryPromise({
        try: () => (pending = dispatch()),
        catch: () => ({ _tag: 'WorkflowOperationRejected' as const }),
      }).pipe(Effect.asVoid),
    );
    if (pending) return pending;
    throw new WorkflowLifecycleError({ message: 'Workflow service is no longer available.' });
  } catch (error) {
    // Telemetry cannot replace an already dispatched operation's acknowledgement.
    // An interrupt or rejection after dispatch returns the original pending Promise.
    if (pending) return pending;
    throw error instanceof Error
      ? error
      : new WorkflowLifecycleError({ message: 'Workflow operation failed unexpectedly.' });
  }
}

export function bindWorkflowAdmissions(
  invocation: WorkflowInvocation,
  service: PoWorkflowAdmissionsService,
): PoWorkflowAdmissionsService {
  const requirements = service.requirements?.bind(service);
  return {
    ...(requirements && {
      requirements: (...args) => invokeWorkflow(invocation, 'requirements', () => requirements(...args)),
    }),
    validate: (...args) => invokeWorkflow(invocation, 'validate', () => service.validate(...args)),
    launch: (...args) => invokeWorkflow(invocation, 'launch', () => service.launch(...args)),
    recover: (...args) => invokeWorkflow(invocation, 'recover', () => service.recover(...args)),
    read: (...args) => invokeWorkflow(invocation, 'read_admission', () => service.read(...args)),
    registerPolicy: (...args) => service.registerPolicy(...args),
  };
}
