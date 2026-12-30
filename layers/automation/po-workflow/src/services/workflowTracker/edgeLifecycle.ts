import type { PoAsyncContextService } from '@agimon-ai/po-contract';
import type { PoCodemodeNamespace, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { Deferred, Effect, Exit, Scope } from 'effect';

import { WorkflowConfigurationError } from '../../dataTypes/WorkflowConfigurationError';
import { isWorkflowEnvironmentError } from '../../dataTypes/WorkflowEnvironmentError';
import { WorkflowExecutionError } from '../../dataTypes/WorkflowExecutionError';
import { WorkflowLifecycleError } from '../../dataTypes/WorkflowLifecycleError';
import { WorkflowReferenceError } from '../../dataTypes/WorkflowReferenceError';
import type { WorkflowEnvironmentBinding } from '../../schemas/workflowEngine';
import { snapshotAsyncContext } from '../workflowHost/asyncContext';
import { runWorkflowBoundary, type WorkflowInvocation } from '../workflowInvocation';
import { createUnmountedWorkflowInvocation } from '../workflowRuntime';
import { assertWorkflowEnvironment } from '../workflowRuntime/environment';
import type { WorkflowEnvironmentPort } from '../workflowRuntime/type';

interface RawStep {
  id: string;
  execute(params: Record<string, unknown>): Promise<unknown>;
}
interface RawWorkflow extends RawStep {
  children: Map<string, RawStep>;
  resolvers: Map<string, (params: { inputData: unknown }) => number>;
  createRun(options?: Record<string, unknown>): Promise<DriverRun>;
}
interface PendingStep {
  admission: ReturnType<typeof deferred<{ cached: boolean; output?: unknown }>>;
  output: ReturnType<typeof deferred<unknown>>;
  completion?: Promise<unknown>;
  terminal: boolean;
}
interface DriverRun {
  runId: string;
  workflow: RawWorkflow;
  signal: AbortSignal;
  initial: unknown;
  context?: <T>(fn: () => T) => T;
  ready: ReturnType<typeof deferred<void>>;
  finished: boolean;
  parentId?: string;
  foreachInputs: Map<string, number>;
  environmentBinding?: WorkflowEnvironmentBinding;
  nestedStarts: Set<string>;
  steps: Map<string, PendingStep>;
  done: ReturnType<typeof deferred<Record<string, unknown>>>;
  start(options: Record<string, unknown>): Promise<Record<string, unknown>>;
  cancel(): Promise<void>;
}
const unmountedEdgeInvocation = createUnmountedWorkflowInvocation();
function deferred<T>(invocation: WorkflowInvocation = unmountedEdgeInvocation) {
  const handle = Deferred.makeUnsafe<T, Error>();
  const promise = runWorkflowBoundary(invocation, 'edge_deferred', Deferred.await(handle));
  // Cancellation can precede admission, so observe rejection even when the guest never awaits this event.
  void promise.catch(() => undefined);
  return {
    promise,
    resolve: (value: T) => {
      Deferred.doneUnsafe(handle, Exit.succeed(value));
    },
    reject: (error: Error) => {
      Deferred.doneUnsafe(handle, Exit.fail(error));
    },
  };
}
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new WorkflowConfigurationError({
      message: 'Invalid edge workflow event: expected object.',
      code: 'EDGE_WORKFLOW_INVALID_EVENT',
    });
  return value as Record<string, unknown>;
};
const text = (value: unknown): string => {
  if (typeof value !== 'string' || !value || value.length > 160)
    throw new WorkflowConfigurationError({
      message: 'Invalid edge workflow event id.',
      code: 'EDGE_WORKFLOW_INVALID_EVENT_ID',
    });
  return value;
};

/** No scheduling or callbacks from the guest. JSON lifecycle events drive the existing tracker observer. */
export function createEdgeLifecycle(initialInvocation?: WorkflowInvocation, asyncContext?: PoAsyncContextService) {
  let invocation = initialInvocation ?? unmountedEdgeInvocation;
  const lifecycleScope = Scope.makeUnsafe();
  let serial = 0;
  const runs = new Map<string, DriverRun>();
  let last: RawStep | undefined;
  const createStep = (options: Record<string, unknown>): RawStep => {
    const step = { id: String(options.id), execute: options.execute as RawStep['execute'] };
    last = step;
    return step;
  };
  const createWorkflow = (options: Record<string, unknown>) => {
    const children = new Map<string, RawStep>();
    const resolvers = new Map<string, (params: { inputData: unknown }) => number>();
    const workflow = {
      id: String(options.id),
      children,
      resolvers,
      execute: async () => {
        throw new WorkflowLifecycleError({
          message: 'Edge workflows execute in the guest.',
          code: 'EDGE_WORKFLOW_GUEST_ONLY',
        });
      },
      // oxlint-disable-next-line unicorn/no-thenable
      then(step: RawStep) {
        children.set(step.id, step);
        return workflow;
      },
      parallel(steps: RawStep[]) {
        steps.forEach((step) => children.set(step.id, step));
        return workflow;
      },
      branch(pairs: [unknown, RawStep][]) {
        pairs.forEach((pair) => children.set(pair[1].id, pair[1]));
        return workflow;
      },
      foreach(step: RawStep, settings: { concurrency: (params: { inputData: unknown }) => number }) {
        children.set(step.id, step);
        resolvers.set(step.id, settings.concurrency);
        return workflow;
      },
      commit() {
        return workflow;
      },
      async createRun(): Promise<DriverRun> {
        const runScope = Scope.forkUnsafe(lifecycleScope);
        const signal = await runWorkflowBoundary(
          invocation,
          'edge_run_signal',
          Effect.abortSignal.pipe(Scope.provide(runScope)),
        );
        const done = deferred<Record<string, unknown>>(invocation);
        const run: DriverRun = {
          runId: `edge-host-${++serial}`,
          workflow,
          signal,
          initial: undefined,
          steps: new Map(),
          done,
          ready: deferred<void>(invocation),
          finished: false,
          foreachInputs: new Map(),
          nestedStarts: new Set(),
          start(startOptions) {
            run.initial = startOptions.inputData;
            run.context = snapshotAsyncContext(asyncContext);
            run.ready.resolve();
            return done.promise;
          },
          async cancel() {
            const stopped = new WorkflowLifecycleError({
              message: 'Edge workflow execution stopped.',
              code: 'EDGE_WORKFLOW_STOPPED',
            });
            await runWorkflowBoundary(invocation, 'edge_run_cancel', Scope.close(runScope, Exit.void));
            for (const pending of run.steps.values()) {
              if (!pending.terminal) {
                pending.terminal = true;
                pending.output.reject(stopped);
              }
              pending.admission.resolve({ cached: true, output: null });
            }
            await Promise.allSettled(
              [...run.steps.values()].flatMap((step) => (step.completion ? [step.completion] : [])),
            );
            run.ready.resolve();
            done.resolve({ status: 'canceled', steps: {} });
          },
        };
        runs.set(run.runId, run);
        return run;
      },
    };
    last = workflow;
    return workflow;
  };
  const bind = (
    members: Record<string, unknown>,
    binding: PoCodemodeRun,
    lifetime: AbortSignal,
    environment?: Pick<WorkflowEnvironmentPort, 'current' | 'subscribe' | 'isAvailable'>,
  ) => {
    const signal = AbortSignal.any([binding.signal, lifetime]);
    const owned = new Map<string, { driver: DriverRun; completion: Promise<unknown> }>();
    const graphs = new Map<string, { handle: Record<string, unknown>; raw: RawStep }>();
    let closed = false;
    let sessionBinding: WorkflowEnvironmentBinding | undefined;
    const assert = () => {
      signal.throwIfAborted();
      if (closed)
        throw new WorkflowLifecycleError({
          message: 'Edge workflow binding is disposed.',
          code: 'EDGE_WORKFLOW_DISPOSED',
        });
    };
    const cancel = async () => {
      await Promise.all([...owned.values()].map((entry) => entry.driver.cancel()));
    };
    const abort = () => {
      void cancel();
    };
    const checkEnvironment = async (expected?: WorkflowEnvironmentBinding) => {
      const target = expected ?? sessionBinding;
      if (target === undefined || !environment) return;
      try {
        await assertWorkflowEnvironment({ environment: environment as WorkflowEnvironmentPort }, target, { signal });
      } catch (error) {
        if (isWorkflowEnvironmentError(error)) {
          await cancel();
        }
        throw error;
      }
    };
    let unsubscribeEnv: (() => void) | undefined;
    const ensureEnvSubscription = () => {
      if (unsubscribeEnv || !environment?.isAvailable()) return;
      let checking = false;
      unsubscribeEnv = environment.subscribe(() => {
        if (checking || closed || sessionBinding === undefined) return;
        checking = true;
        void checkEnvironment(sessionBinding)
          .catch(() => {
            // checkEnvironment already cancelled owned edge runs on mismatch.
          })
          .finally(() => {
            checking = false;
          });
      });
    };
    signal.addEventListener('abort', abort, { once: true });
    binding.onDispose(async () => {
      closed = true;
      unsubscribeEnv?.();
      unsubscribeEnv = undefined;
      signal.removeEventListener('abort', abort);
      await cancel();
      for (const entry of owned.values()) runs.delete(entry.driver.runId);
      owned.clear();
    });
    const getRun = (value: unknown) => {
      assert();
      const found = owned.get(text(value));
      if (!found || !found.driver.context || found.driver.finished)
        throw new WorkflowLifecycleError({
          message: 'Unknown, finished or unstarted edge workflow run.',
          code: 'EDGE_WORKFLOW_RUN_UNAVAILABLE',
        });
      return found;
    };
    const schema = { safeParse: (data: unknown) => ({ success: true, data }) };
    const register = (value: unknown, depth = 0): { handle: Record<string, unknown>; raw: RawStep } => {
      if (depth > 32 || graphs.size > 1000)
        throw new WorkflowConfigurationError({
          message: 'Edge workflow graph exceeds its bounds.',
          code: 'EDGE_WORKFLOW_GRAPH_LIMIT',
        });
      const graph = object(value);
      const id = text(graph.id);
      const key = JSON.stringify(graph);
      const found = graphs.get(key);
      if (found) return found;
      const make = members[graph.kind === 'step' ? 'createStep' : 'createWorkflow'] as (
        options: Record<string, unknown>,
      ) => Record<string, unknown>;
      if (graph.kind !== 'step' && graph.kind !== 'workflow')
        throw new WorkflowConfigurationError({
          message: 'Unknown edge workflow graph kind.',
          code: 'EDGE_WORKFLOW_GRAPH_KIND',
        });
      const handle = make({
        id,
        inputSchema: schema,
        outputSchema: schema,
        ...(graph.kind === 'step'
          ? {
              execute: (params: Record<string, unknown>) => {
                const driver = runs.get(String(params.runId));
                const pending = driver?.steps.get(id);
                if (!pending)
                  throw new WorkflowReferenceError({
                    message: 'Step has no admitted edge workflow event.',
                    code: 'EDGE_WORKFLOW_STEP_NOT_ADMITTED',
                  });
                pending.admission.resolve({ cached: false });
                return pending.output.promise;
              },
            }
          : {}),
      });
      const raw = last!;
      if (graph.kind === 'workflow') {
        if (!Array.isArray(graph.nodes) || graph.nodes.length > 1000)
          throw new WorkflowConfigurationError({
            message: 'Invalid edge workflow graph nodes.',
            code: 'EDGE_WORKFLOW_INVALID_NODES',
          });
        for (const value of graph.nodes) {
          const node = object(value);
          if (!Array.isArray(node.steps) || !node.steps.length || node.steps.length > 1000)
            throw new WorkflowConfigurationError({
              message: 'Invalid edge workflow graph steps.',
              code: 'EDGE_WORKFLOW_INVALID_STEPS',
            });
          const targets = node.steps.map((target) => register(target, depth + 1).handle);
          if (node.kind === 'then' && targets.length === 1) (handle.then as (step: unknown) => unknown)(targets[0]);
          else if (node.kind === 'parallel') (handle.parallel as (steps: unknown[]) => unknown)(targets);
          else if (node.kind === 'branch')
            (handle.branch as (pairs: unknown[]) => unknown)(targets.map((target) => [() => false, target]));
          else if (node.kind === 'foreach' && targets.length === 1)
            (handle.foreach as (step: unknown, settings: unknown) => unknown)(targets[0], {
              concurrency: node.concurrency,
            });
          else
            throw new WorkflowConfigurationError({
              message: 'Unsupported edge workflow graph node.',
              code: 'EDGE_WORKFLOW_UNSUPPORTED_NODE',
            });
        }
        (handle.commit as () => unknown)();
      }
      const result = { handle, raw };
      graphs.set(key, result);
      return result;
    };
    return {
      async agent(value: unknown) {
        assert();
        await checkEnvironment();
        // The host phase is the one running; the guest only forwards the request.
        return (members.agent as (input: unknown) => Promise<unknown>)(value);
      },
      async resume(value: unknown) {
        assert();
        await checkEnvironment();
        const resume = members.resume as (recordId: unknown, options?: unknown) => unknown;
        // The membrane carries one value: a bare record id, or the id with its resume options.
        if (typeof value === 'string') return resume(value);
        const event = object(value);
        return resume(event.recordId, event.options);
      },
      async start(value: unknown) {
        assert();
        const event = object(value);
        const id = text(event.runId);
        if (owned.has(id) || owned.size >= 1000)
          throw new WorkflowLifecycleError({
            message: 'Duplicate edge run start or run limit exceeded.',
            code: 'EDGE_WORKFLOW_RUN_LIMIT',
          });
        const definition = register(event.graph);
        if (!('createRun' in definition.raw))
          throw new WorkflowConfigurationError({
            message: 'Only workflows can start.',
            code: 'EDGE_WORKFLOW_NOT_WORKFLOW',
          });
        const workflow = definition.raw as RawWorkflow;
        let driver: DriverRun;
        let completion: Promise<unknown>;
        if (event.parent !== undefined) {
          const parent = object(event.parent);
          const ancestor = getRun(parent.runId).driver;
          await checkEnvironment(ancestor.environmentBinding);
          const stepId = text(parent.stepId);
          if (ancestor.workflow.children.get(stepId) !== workflow)
            throw new WorkflowReferenceError({
              message: 'Nested workflow is not in the declared graph.',
              code: 'EDGE_WORKFLOW_NESTED_NOT_DECLARED',
            });
          if (
            parent.foreachIndex !== undefined &&
            (!Number.isSafeInteger(parent.foreachIndex) || Number(parent.foreachIndex) < 0)
          )
            throw new WorkflowConfigurationError({
              message: 'Invalid foreach index.',
              code: 'EDGE_WORKFLOW_INVALID_FOREACH_INDEX',
            });
          const index = parent.foreachIndex;
          if (
            ancestor.workflow.resolvers.has(stepId) &&
            (index === undefined || Number(index) >= (ancestor.foreachInputs.get(stepId) ?? 0))
          )
            throw new WorkflowReferenceError({
              message: 'Foreach item was not admitted.',
              code: 'EDGE_WORKFLOW_FOREACH_NOT_ADMITTED',
            });
          if (!ancestor.workflow.resolvers.has(stepId) && index !== undefined)
            throw new WorkflowReferenceError({
              message: 'Index is only supported for foreach items.',
              code: 'EDGE_WORKFLOW_INDEX_UNSUPPORTED',
            });
          const position = JSON.stringify([stepId, index]);
          if (ancestor.nestedStarts.has(position))
            throw new WorkflowReferenceError({
              message: 'Duplicate nested workflow start.',
              code: 'EDGE_WORKFLOW_DUPLICATE_NESTED',
            });
          ancestor.nestedStarts.add(position);
          driver = await ancestor.context!(() =>
            workflow.createRun({
              parentWorkflow: {
                runId: ancestor.runId,
                stepId,
                ...(parent.foreachIndex === undefined ? {} : { foreachIndex: parent.foreachIndex }),
              },
            }),
          );
          driver.parentId = ancestor.runId;
          driver.environmentBinding = ancestor.environmentBinding;
          completion = ancestor.context!(() => driver.start({ inputData: event.inputData }));
        } else {
          let runBinding: WorkflowEnvironmentBinding | undefined;
          if (environment?.isAvailable()) {
            runBinding = await environment.current(signal);
            sessionBinding ??= runBinding;
            ensureEnvSubscription();
            await checkEnvironment(runBinding);
          }
          const live = await (
            definition.handle.createRun as () => Promise<{ runId: string; start(options: unknown): Promise<unknown> }>
          )();
          driver = runs.get(live.runId)!;
          driver.environmentBinding = runBinding;
          completion = live.start({ inputData: event.inputData });
        }
        owned.set(id, { driver, completion });
        // start() establishes tracker ownership asynchronously before accepting phase events.
        await Promise.race([completion, driver.ready.promise]);
      },
      async step(value: unknown) {
        const event = object(value);
        const driver = getRun(event.runId).driver;
        await checkEnvironment(driver.environmentBinding);
        const id = text(event.stepId);
        const step = driver.workflow.children.get(id);
        if (!step || 'createRun' in step || driver.steps.has(id))
          throw new WorkflowReferenceError({
            message: 'Unknown or duplicate edge step start.',
            code: 'EDGE_WORKFLOW_STEP_START_INVALID',
          });
        const pending: PendingStep = { admission: deferred(invocation), output: deferred(invocation), terminal: false };
        driver.steps.set(id, pending);
        // Observe rejections immediately. Admission returns either a replay or permission to execute in the guest.
        pending.completion = driver.context!(() =>
          step.execute({
            inputData: event.inputData,
            runId: driver.runId,
            abortSignal: driver.signal,
            getInitData: () => driver.initial,
          }),
        );
        void pending.completion.then(
          (output) => {
            pending.terminal = true;
            pending.admission.resolve({ cached: true, output });
          },
          (error) => {
            pending.terminal = true;
            pending.admission.reject(
              error instanceof Error
                ? error
                : new WorkflowExecutionError({
                    message: String(error),
                    code: 'EDGE_WORKFLOW_STEP_ADMISSION_FAILED',
                    cause: error,
                  }),
            );
          },
        );
        return pending.admission.promise;
      },
      async output(value: unknown) {
        const event = object(value);
        const driver = getRun(event.runId).driver;
        const pending = driver.steps.get(text(event.stepId));
        if (!pending || pending.terminal)
          throw new WorkflowReferenceError({
            message: 'Unknown or duplicate edge step terminal event.',
            code: 'EDGE_WORKFLOW_STEP_TERMINAL_INVALID',
          });
        pending.terminal = true;
        if (event.error !== undefined)
          // safety-cap: bound guest error message
          pending.output.reject(
            new WorkflowExecutionError({
              message: String(object(event.error).message).slice(0, 500),
              code: 'EDGE_WORKFLOW_GUEST_STEP_FAILED',
            }),
          );
        else pending.output.resolve(event.output);
        try {
          await pending.completion;
        } catch (error) {
          if (event.error === undefined) throw error;
        }
      },
      async foreach(value: unknown) {
        const event = object(value);
        const driver = getRun(event.runId).driver;
        await checkEnvironment(driver.environmentBinding);
        const resolver = driver.workflow.resolvers.get(text(event.stepId));
        if (
          !resolver ||
          !Array.isArray(event.inputData) ||
          event.inputData.length > 10000 ||
          driver.foreachInputs.has(text(event.stepId))
        )
          throw new WorkflowConfigurationError({
            message: 'Unknown, duplicate or oversized edge foreach event.',
            code: 'EDGE_WORKFLOW_INVALID_FOREACH',
          });
        driver.foreachInputs.set(text(event.stepId), event.inputData.length);
        return driver.context!(() => resolver({ inputData: event.inputData }));
      },
      async cancel(value: unknown) {
        const event = object(value);
        const entry = getRun(event.runId);
        await entry.driver.cancel();
        await entry.completion;
      },
      async finish(value: unknown) {
        const event = object(value);
        const entry = getRun(event.runId);
        const result = object(event.result);
        if (!['success', 'failed', 'canceled'].includes(String(result.status)))
          throw new WorkflowConfigurationError({
            message: 'Invalid edge workflow terminal status.',
            code: 'EDGE_WORKFLOW_INVALID_STATUS',
          });
        const steps = object(result.steps);
        for (const [id, value] of Object.entries(steps)) {
          const detail = object(value);
          if (
            !entry.driver.workflow.children.has(id) ||
            !['success', 'failed', 'skipped', 'canceled'].includes(String(detail.status))
          )
            throw new WorkflowConfigurationError({
              message: 'Unknown step or invalid status in edge workflow terminal event.',
              code: 'EDGE_WORKFLOW_INVALID_STEP_STATUS',
            });
        }
        if ([...runs.values()].some((run) => run.parentId === entry.driver.runId && !run.finished))
          throw new WorkflowLifecycleError({
            message: 'Cannot finish an edge workflow with active nested runs.',
            code: 'EDGE_WORKFLOW_ACTIVE_NESTED_RUNS',
          });
        if ([...entry.driver.steps.values()].some((step) => !step.terminal))
          throw new WorkflowLifecycleError({
            message: 'Cannot finish an edge workflow with active steps.',
            code: 'EDGE_WORKFLOW_ACTIVE_STEPS',
          });
        entry.driver.finished = true;
        entry.driver.done.resolve(result);
        await entry.completion;
      },
    };
  };
  return {
    createStep,
    createWorkflow,
    bind,
    setInvocation(next: WorkflowInvocation) {
      invocation = next;
    },
  };
}

export function decorateEdgeWorkflowNamespace(
  namespace: PoCodemodeNamespace,
  lifecycle: () => ReturnType<typeof createEdgeLifecycle>,
  guestSource: string,
  environment?: Pick<WorkflowEnvironmentPort, 'current' | 'subscribe' | 'isAvailable'>,
): PoCodemodeNamespace {
  return {
    ...namespace,
    portable: true,
    guestSource,
    bind: (run) => lifecycle().bind(namespace.bind(run), run, run.signal, environment),
  };
}
