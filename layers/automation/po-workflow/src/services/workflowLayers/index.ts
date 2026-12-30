import { Context, type Latch, type Ref, type SynchronizedRef } from 'effect';

import type { BackgroundServiceManager } from '../BackgroundServiceManager';
import type { JobRunnerService } from '../JobRunnerService';
import type { ListWorkflowsTool } from '../ListWorkflowsTool';
import type { WorkflowNativeTerminal as WorkflowNativeTerminalShape } from '../NativeTerminalService/types';
import type { RecoverWorkflowService } from '../RecoverWorkflowService';
import type { RecoverWorkflowTool } from '../RecoverWorkflowTool';
import type { RunDirectoryService } from '../RunDirectoryService';
import type { RunWorkflowService } from '../RunWorkflowService';
import type { RunWorkflowTool } from '../RunWorkflowTool';
import type { WorkflowServerRuntime } from '../serverRuntime';
import type { StepRunnerService } from '../StepRunnerService';
import type { TriggerService } from '../TriggerService';
import type { WorkflowChildren } from '../workflowChildren/type';
import type { WorkflowContentService } from '../workflowContent';
import type { WorkflowControlService } from '../WorkflowControlService';
import type { WorkflowHost } from '../workflowHost/type';
import type { WorkflowOutcomeReader } from '../workflowOutcome/type';
import type { WorkflowParserService } from '../WorkflowParserService';
import type { WorkflowProgressService } from '../WorkflowProgressService';
import type { WorkflowRecoverySettings } from '../workflowRecoverySettings/type';
import type { WorkflowRegistryService } from '../WorkflowRegistryService';
import type { WorkflowRepairService } from '../WorkflowRepairService';
import type { WorkflowRegistryObserverService, WorkflowRunObserverService } from '../WorkflowRunObserverService';
import type { WorkflowEnvironmentPort, WorkflowRuntimeContext } from '../workflowRuntime/type';
import type { WorkflowPolicyTable, WorkflowServices } from '../workflowServices/type';
import type { WorkflowStorePort } from '../workflowStore/type';
import type { WorkflowTerminalService } from '../WorkflowTerminalService';

// --- Shared shapes for coordination, store refs, queues, observers, and tools ---

export interface WorkflowStoreRefShape {
  readonly ref: Ref.Ref<WorkflowStorePort | undefined>;
  readonly ready: Latch.Latch;
}

export interface WorkflowControlWatch {
  readonly listeners: Map<() => void, WorkflowRegistryService>;
  poll?: { readonly stop: () => void };
  revision?: number;
}

export interface WorkflowRegistryCoordinatorShape {
  readonly byStore: WeakMap<WorkflowStorePort, Map<string, WorkflowControlWatch>>;
  readonly subscribe: (
    store: WorkflowStorePort,
    runId: string,
    listener: () => void,
    owner: WorkflowRegistryService,
    startPoll: (watch: WorkflowControlWatch, byRun: Map<string, WorkflowControlWatch>) => { readonly stop: () => void },
  ) => () => void;
  readonly getListeners: (store: WorkflowStorePort, runId: string) => ReadonlyArray<() => void>;
  readonly recordRevision?: (store: WorkflowStorePort, runId: string, revision: number | undefined) => void;
}

export interface WorkflowLiveLeadEntry {
  readonly generation: string;
  drain(): Promise<void>;
}

export interface WorkflowLiveLeadsRegistryShape {
  readonly byStore: SynchronizedRef.SynchronizedRef<
    ReadonlyMap<WorkflowStorePort, ReadonlyMap<string, WorkflowLiveLeadEntry>>
  >;
}

export type WorkflowStoreAccessorFn = () => WorkflowStorePort | undefined;

export type WorkflowRunQueueFn = <A>(start: () => Promise<A>) => Promise<A>;

export interface WorkflowRunObserverShape {
  readonly observer: WorkflowRunObserverService;
  readonly registryObserver: WorkflowRegistryObserverService;
}

export interface WorkflowToolsShape {
  readonly run: RunWorkflowTool;
  readonly list: ListWorkflowsTool;
  readonly recover: RecoverWorkflowTool;
}

// --- Host scope (src/extensions/(backend)/root.server.ts) ---

export class WorkflowHostPort extends Context.Service<WorkflowHostPort, WorkflowHost>()(
  '@agimon-ai/po-workflow/host/WorkflowHostPort',
) {}

export class WorkflowRecoverySettingsRef extends Context.Service<
  WorkflowRecoverySettingsRef,
  Ref.Ref<WorkflowRecoverySettings | undefined>
>()('@agimon-ai/po-workflow/host/WorkflowRecoverySettingsRef') {}

export class WorkflowPolicyTableService extends Context.Service<WorkflowPolicyTableService, WorkflowPolicyTable>()(
  '@agimon-ai/po-workflow/host/WorkflowPolicyTableService',
) {}

export class WorkflowStoreRef extends Context.Service<WorkflowStoreRef, WorkflowStoreRefShape>()(
  '@agimon-ai/po-workflow/host/WorkflowStoreRef',
) {}

export class WorkflowRegistryCoordinator extends Context.Service<
  WorkflowRegistryCoordinator,
  WorkflowRegistryCoordinatorShape
>()('@agimon-ai/po-workflow/host/WorkflowRegistryCoordinator') {}

export class WorkflowLiveLeadsRegistry extends Context.Service<
  WorkflowLiveLeadsRegistry,
  WorkflowLiveLeadsRegistryShape
>()('@agimon-ai/po-workflow/host/WorkflowLiveLeadsRegistry') {}

/** Shared across host and session scopes. */
export class WorkflowRuntimeEnv extends Context.Service<WorkflowRuntimeEnv, WorkflowRuntimeContext>()(
  '@agimon-ai/po-workflow/shared/WorkflowRuntimeEnv',
) {}

export class WorkflowOutcomeReaderService extends Context.Service<
  WorkflowOutcomeReaderService,
  WorkflowOutcomeReader
>()('@agimon-ai/po-workflow/host/WorkflowOutcomeReaderService') {}

// --- Workspace scope (src/extensions/workspaces/(backend)/root.server.ts) ---

export class WorkflowSourcesService extends Context.Service<WorkflowSourcesService, WorkflowServices>()(
  '@agimon-ai/po-workflow/workspace/WorkflowSourcesService',
) {}

// --- Session scope: infrastructure (src/extensions/workspaces/sessions/(backend)/root.server.ts) ---

export class WorkflowStoreAccessor extends Context.Service<WorkflowStoreAccessor, WorkflowStoreAccessorFn>()(
  '@agimon-ai/po-workflow/session/WorkflowStoreAccessor',
) {}

export class WorkflowEnvironmentService extends Context.Service<WorkflowEnvironmentService, WorkflowEnvironmentPort>()(
  '@agimon-ai/po-workflow/session/WorkflowEnvironmentService',
) {}

export class WorkflowRunQueue extends Context.Service<WorkflowRunQueue, WorkflowRunQueueFn>()(
  '@agimon-ai/po-workflow/session/WorkflowRunQueue',
) {}

// --- Session scope: leaf / domain ---

export class WorkflowContent extends Context.Service<WorkflowContent, WorkflowContentService>()(
  '@agimon-ai/po-workflow/session/WorkflowContent',
) {}

export class WorkflowParser extends Context.Service<WorkflowParser, WorkflowParserService>()(
  '@agimon-ai/po-workflow/session/WorkflowParser',
) {}

export class WorkflowRepair extends Context.Service<WorkflowRepair, WorkflowRepairService>()(
  '@agimon-ai/po-workflow/session/WorkflowRepair',
) {}

export class WorkflowProgress extends Context.Service<WorkflowProgress, WorkflowProgressService>()(
  '@agimon-ai/po-workflow/session/WorkflowProgress',
) {}

export class WorkflowControl extends Context.Service<WorkflowControl, WorkflowControlService>()(
  '@agimon-ai/po-workflow/session/WorkflowControl',
) {}

export class RunDirectory extends Context.Service<RunDirectory, RunDirectoryService>()(
  '@agimon-ai/po-workflow/session/RunDirectory',
) {}

// --- Session scope: store and coordination ---

export class WorkflowStore extends Context.Service<WorkflowStore, WorkflowStorePort>()(
  '@agimon-ai/po-workflow/session/WorkflowStore',
) {}

export class WorkflowRegistry extends Context.Service<WorkflowRegistry, WorkflowRegistryService>()(
  '@agimon-ai/po-workflow/session/WorkflowRegistry',
) {}

export class WorkflowRunObserver extends Context.Service<WorkflowRunObserver, WorkflowRunObserverShape>()(
  '@agimon-ai/po-workflow/session/WorkflowRunObserver',
) {}

export class WorkflowChildrenService extends Context.Service<WorkflowChildrenService, WorkflowChildren>()(
  '@agimon-ai/po-workflow/session/WorkflowChildrenService',
) {}

// --- Session scope: host and terminals ---

export class WorkflowNativeTerminal extends Context.Service<WorkflowNativeTerminal, WorkflowNativeTerminalShape>()(
  '@agimon-ai/po-workflow/session/WorkflowNativeTerminal',
) {}

export class WorkflowTerminal extends Context.Service<WorkflowTerminal, WorkflowTerminalService>()(
  '@agimon-ai/po-workflow/session/WorkflowTerminal',
) {}

export class BackgroundServices extends Context.Service<BackgroundServices, BackgroundServiceManager>()(
  '@agimon-ai/po-workflow/session/BackgroundServices',
) {}

// --- Session scope: execution engine ---

export class TriggerRunner extends Context.Service<TriggerRunner, TriggerService>()(
  '@agimon-ai/po-workflow/session/TriggerRunner',
) {}

export class StepRunner extends Context.Service<StepRunner, StepRunnerService>()(
  '@agimon-ai/po-workflow/session/StepRunner',
) {}

export class JobRunner extends Context.Service<JobRunner, JobRunnerService>()(
  '@agimon-ai/po-workflow/session/JobRunner',
) {}

export class RunWorkflow extends Context.Service<RunWorkflow, RunWorkflowService>()(
  '@agimon-ai/po-workflow/session/RunWorkflow',
) {}

export class RecoverWorkflow extends Context.Service<RecoverWorkflow, RecoverWorkflowService>()(
  '@agimon-ai/po-workflow/session/RecoverWorkflow',
) {}

// --- Session scope: tools and runtime facade ---

export class WorkflowTools extends Context.Service<WorkflowTools, WorkflowToolsShape>()(
  '@agimon-ai/po-workflow/session/WorkflowTools',
) {}

export class WorkflowSessionRuntime extends Context.Service<WorkflowSessionRuntime, WorkflowServerRuntime>()(
  '@agimon-ai/po-workflow/session/WorkflowSessionRuntime',
) {}
