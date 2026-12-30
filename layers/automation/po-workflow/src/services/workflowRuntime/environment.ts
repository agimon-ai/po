import { WorkflowEnvironmentError } from '../../dataTypes/WorkflowEnvironmentError';
import type { WorkflowEnvironmentBinding } from '../../schemas/workflowEngine';
import type { WorkflowRuntimeContext } from './type';
/** Compares both environmentId and monotonic generation so A -> B -> A always invalidates earlier work. */
export function sameEnvironmentBinding(
  expected: WorkflowEnvironmentBinding,
  actual: WorkflowEnvironmentBinding,
): boolean {
  return expected.environmentId === actual.environmentId && expected.generation === actual.generation;
}

export interface CapturedWorkflowEnvironment {
  readonly binding?: WorkflowEnvironmentBinding;
  readonly environment: Readonly<Record<string, string | undefined>>;
}

/**
 * Capture the session's authoritative nonsecret binding and variable overlay over the frozen host base.
 * Never mutates `runtime.baseEnvironment` or host process state. Double-checks the binding after reading
 * variables so a concurrent switch cannot mix A's variables with B's binding.
 */
export async function captureWorkflowEnvironment(
  runtime: Pick<WorkflowRuntimeContext, 'environment' | 'baseEnvironment'>,
  signal?: AbortSignal,
): Promise<CapturedWorkflowEnvironment> {
  const port = runtime.environment;
  if (!port?.isAvailable()) {
    return { binding: undefined, environment: runtime.baseEnvironment };
  }
  const binding = await port.current(signal);
  const overlay = await port.variables();
  const confirmed = await port.current(signal);
  if (!sameEnvironmentBinding(binding, confirmed)) {
    throw new WorkflowEnvironmentError({
      code: 'WORKFLOW_ENVIRONMENT_CHANGED',
      message: 'Session environment changed while admitting the workflow run. Restart the run explicitly.',
      expected: binding,
      actual: confirmed,
    });
  }
  return {
    binding,
    environment: Object.freeze({ ...runtime.baseEnvironment, ...overlay }),
  };
}

/**
 * Resolve the nonsecret variable overlay for an already-bound run, refusing if the authoritative
 * selection moved before or during the read.
 */
export async function resolveBoundWorkflowEnvironment(
  runtime: Pick<WorkflowRuntimeContext, 'environment' | 'baseEnvironment'>,
  expected: WorkflowEnvironmentBinding | undefined,
  signal?: AbortSignal,
): Promise<Readonly<Record<string, string | undefined>>> {
  if (expected === undefined) return runtime.baseEnvironment;
  await assertWorkflowEnvironment(runtime, expected, { signal });
  const overlay = await runtime.environment!.variables();
  await assertWorkflowEnvironment(runtime, expected, { signal });
  return Object.freeze({ ...runtime.baseEnvironment, ...overlay });
}

/**
 * Verify that the authoritative session environment still matches the run's persisted binding.
 * Fails closed when a previously bound environment service becomes unavailable, or when a resumable
 * session run lacks a verifiable binding while the session has an environment service.
 */
export async function assertWorkflowEnvironment(
  runtime: Pick<WorkflowRuntimeContext, 'environment'>,
  expected: WorkflowEnvironmentBinding | undefined,
  options?: { signal?: AbortSignal; requireBinding?: boolean },
): Promise<WorkflowEnvironmentBinding | undefined> {
  const port = runtime.environment;
  if (expected !== undefined) {
    if (!port?.isAvailable()) {
      throw new WorkflowEnvironmentError({
        code: 'WORKFLOW_ENVIRONMENT_UNAVAILABLE',
        message:
          'Session environment is unavailable; refusing to continue a workflow run bound to a previous environment. Restart the run explicitly.',
        expected,
      });
    }
    const actual = await port.current(options?.signal);
    if (!sameEnvironmentBinding(expected, actual)) {
      throw new WorkflowEnvironmentError({
        code: 'WORKFLOW_ENVIRONMENT_CHANGED',
        message: `Session environment changed from ${expected.environmentId}@${expected.generation} to ${actual.environmentId}@${actual.generation}. Further workflow effects are halted; restart the run explicitly.`,
        expected,
        actual,
      });
    }
    return actual;
  }
  if (options?.requireBinding && port?.isAvailable()) {
    throw new WorkflowEnvironmentError({
      code: 'WORKFLOW_ENVIRONMENT_BINDING_REQUIRED',
      message:
        'Legacy session workflow run lacks a verifiable environment binding and cannot be silently resumed. Restart the run explicitly.',
    });
  }
  return undefined;
}
