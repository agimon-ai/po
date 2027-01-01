import { ListWorkflowsTool } from '../ListWorkflowsTool';
import { RecoverWorkflowService } from '../RecoverWorkflowService';
import type { RecoverWorkflowHooks } from '../RecoverWorkflowService/types';
import { RecoverWorkflowTool } from '../RecoverWorkflowTool';
import { createEmbeddedRunWorkflowService, type RunWorkflowService } from '../RunWorkflowService';
import { RunWorkflowTool } from '../RunWorkflowTool';
import { type WorkflowControlRequest, WorkflowControlService } from '../WorkflowControlService';
import type { WorkflowInvocation } from '../workflowInvocation';
import { WorkflowParserService } from '../WorkflowParserService';
import { WorkflowRegistryService } from '../WorkflowRegistryService';
import { WorkflowRunObserverService } from '../WorkflowRunObserverService';
import type {
  WorkflowRunObserverEventName,
  WorkflowRunObserverHandler,
  WorkflowRunObserverOptions,
  WorkflowRunUnsubscribe,
} from '../WorkflowRunObserverService/types';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import type { JobIdentityResolver, Logger, StepExecutor, StepSecretResolver } from './type';

export interface EmbeddedWorkflowFeatureOptions {
  invocation?: WorkflowInvocation;
  runtime: WorkflowRuntimeContext;
  registry?: WorkflowRegistryService;
  runService?: RunWorkflowService;
  /**
   * Host execution for `customRun` steps and, optionally, commands, for runs
   * that execute in this process.
   */
  stepExecutor?: StepExecutor;
  codeModeActive?: () => boolean;
  /** Resolves `run` step `secrets` for runs in this process; without it such steps fail. */
  resolveSecrets?: StepSecretResolver;
  /** Admits and revalidates explicit allocations in process; role-bound jobs block without it. */
  resolveIdentity?: JobIdentityResolver;
  identityWorkspaceId?: string;
}

export interface RecoverWorkflowToolOptions extends RecoverWorkflowHooks {
  ownerSessionId?: () => string | undefined;
  onRunner?: (runner: RunWorkflowService) => void;
}

/**
 * Observation and lifecycle control for runs, in one handle.
 *
 * A host embedding this feature does not always run the workflow: a run can
 * execute in another Po process. Everything it can know therefore comes from
 * what that process leaves in the registry, which is what the observer half reads.
 * The control half is the pre-existing request-file mechanism, brought in here
 * so a host holds one object rather than a reader and a controller.
 */
export interface WorkflowRunControl {
  /** Subscribe to one lifecycle channel. Returns its own unsubscribe. */
  on<TName extends WorkflowRunObserverEventName>(
    name: TName,
    handler: WorkflowRunObserverHandler<TName>,
  ): WorkflowRunUnsubscribe;
  pause(runKey: string, expectedRunId: string, workspace?: string, reason?: string): Promise<WorkflowControlRequest>;
  /** Sweep now instead of waiting for a notification or the interval. */
  refresh(): Promise<void>;
  resume(runKey: string, expectedRunId: string, workspace?: string): Promise<WorkflowControlRequest>;
  /** Begin observing and report the runs already in flight. */
  start(): Promise<void>;
  stop(runKey: string, expectedRunId: string, workspace?: string, reason?: string): Promise<WorkflowControlRequest>;
  dispose(): void;
}

export interface EmbeddedWorkflowFeature {
  registry: WorkflowRegistryService;
  parser: WorkflowParserService;
  runService: RunWorkflowService;
  recoverService: RunWorkflowService;
  runTool: RunWorkflowTool;
  listWorkflowsTool: ListWorkflowsTool;
  createRecoverTool(options?: RecoverWorkflowToolOptions): RecoverWorkflowTool;
  createRunControl(options?: WorkflowRunObserverOptions): WorkflowRunControl;
  /**
   * A run service of its own for one in-process run.
   *
   * `runService` holds a single active step, which is right while each run is
   * delegated to its own process and wrong once several run here at once: a
   * stop meant for one would reach whichever step started last. `logger`
   * receives that run's log lines, which are otherwise only its output.
   */
  createRunService(options?: { logger?: Logger }): RunWorkflowService;
}

export function createEmbeddedWorkflowFeature(options: EmbeddedWorkflowFeatureOptions): EmbeddedWorkflowFeature {
  const registry = options.registry ?? new WorkflowRegistryService(options.runtime);
  const parser = new WorkflowParserService(options.runtime);
  const { stepExecutor, resolveSecrets, resolveIdentity } = options;
  const createRunService = (runOptions: { logger?: Logger } = {}): RunWorkflowService =>
    createEmbeddedRunWorkflowService(
      {
        runtime: options.runtime,
        invocation: options.invocation,
        codeModeActive: options.codeModeActive,
        registry,
        ...(stepExecutor ? { stepExecutor } : {}),
        ...(resolveSecrets ? { resolveSecrets } : {}),
        ...(resolveIdentity ? { resolveIdentity } : {}),
        identityWorkspaceId: options.identityWorkspaceId,
      },
      runOptions.logger,
    );
  // Discovery and observation need the registry, not either execution stack.
  let runService = options.runService;
  let recovery: RunWorkflowService | undefined;
  let runTool: RunWorkflowTool | undefined;
  const runner = () => (runService ??= createRunService());
  const recoveryRunner = () => (recovery ??= createRunService());

  return {
    registry,
    parser,
    get runService() {
      return runner();
    },
    get recoverService() {
      return recoveryRunner();
    },
    get runTool() {
      return (runTool ??= new RunWorkflowTool(runner()));
    },
    listWorkflowsTool: new ListWorkflowsTool(options.runtime),
    createRecoverTool(toolOptions) {
      const recoverService = recoveryRunner();
      toolOptions?.onRunner?.(recoverService);
      return new RecoverWorkflowTool(
        new RecoverWorkflowService(options.runtime, registry, recoverService, parser, undefined, toolOptions),
        toolOptions?.ownerSessionId,
      );
    },
    createRunControl(observerOptions) {
      const observer = new WorkflowRunObserverService(registry, observerOptions);
      // Sharing the feature's registry rather than letting the control service
      // build its own: a host pointed at one registry must not read runs from
      // one directory and write requests into another.
      const control = new WorkflowControlService(registry);
      return {
        on: (name, handler) => observer.on(name, handler),
        pause: (runKey, expectedRunId, workspace, reason) =>
          control.requestPause(workspace, runKey, reason, expectedRunId),
        refresh: () => observer.refresh(),
        resume: (runKey, expectedRunId, workspace) => control.requestResume(workspace, runKey, expectedRunId),
        start: () => observer.start(),
        stop: (runKey, expectedRunId, workspace, reason) =>
          control.requestStop(workspace, runKey, reason, expectedRunId),
        dispose: () => observer.dispose(),
      };
    },
    createRunService,
  };
}
