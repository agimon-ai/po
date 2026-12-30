import type { HostConfigService, WorkspaceConfigService } from '@agimon-ai/po-config';
import type { PoHostTelemetryService } from '@agimon-ai/po-contract';
import type { FileSystem, Shell } from '@agimon-ai/po-core/platform';
import type {
  PoWorkflowDefinitionSource,
  PoWorkflowExecutionPolicyRequest,
  PoWorkflowExecutionPolicyResult,
} from '@agimon-ai/po-core/workflow';
import type { ScaffoldLibrary } from '@agimon-ai/po-scaffold';
import type { Path } from 'effect';

import type { WorkflowEnvironmentBinding } from '../../schemas/workflowEngine';
import type { WorkflowHost } from '../workflowHost/type';
import type { WorkflowInvocation } from '../workflowInvocation';
import type { WorkflowRegistryCoordinatorShape, WorkflowLiveLeadsRegistryShape } from '../workflowLayers';
import type { WorkflowRecoverySettings } from '../workflowRecoverySettings/type';
import type { WorkflowStorePort } from '../workflowStore/type';

/** Session-scoped environment port used to bind and fence workflow runs without copying secrets. */
export interface WorkflowEnvironmentPort {
  /** Authoritative read of the current session selection. Throws if previously bound and now unavailable. */
  readonly current: (signal?: AbortSignal) => Promise<WorkflowEnvironmentBinding>;
  /** Read nonsecret environment variables for the current session selection. */
  readonly variables: () => Promise<Readonly<Record<string, string>>>;
  /** Invalidation hint listener; always re-read `current()` before enforcing a boundary. */
  readonly subscribe: (listener: () => void) => () => void;
  /** True when this session has (or previously had) a bound environment service. */
  readonly isAvailable: () => boolean;
}

/** Options for probing workflow mount readiness across an invocation boundary. */
export interface WorkflowMountOptions {
  readonly awaitDispatchReady?: (options?: { signal?: AbortSignal }) => Promise<void>;
  readonly signal?: AbortSignal;
}

/** Options for running a bounded command on the admitted platform shell. */
export interface WorkflowShellOutputOptions {
  readonly cwd?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
}

/** One run's host-admitted facts and capabilities. Never serialized into session state. */
export interface WorkflowRuntimeContext {
  readonly definitions?: import('../workspaceEngine/type').Engine;
  readonly invocation?: WorkflowInvocation;
  readonly registryCoordinator?: WorkflowRegistryCoordinatorShape;
  readonly liveLeads?: WorkflowLiveLeadsRegistryShape;
  /** Optional host readiness gate resolved once selection and mount are coherently applied. */
  readonly awaitDispatchReady?: (options?: { signal?: AbortSignal }) => Promise<void>;
  readonly enqueueRun?: <A>(start: () => Promise<A>) => Promise<A>;
  readonly baseEnvironment: Readonly<Record<string, string | undefined>>;
  /** Optional session environment port. Undefined for host/workspace-scoped non-session workflows. */
  readonly environment?: WorkflowEnvironmentPort;
  readonly cwd: string;
  readonly homeDirectory: string;
  readonly temporaryDirectory?: string;
  readonly sha256Hex?: (bytes: Uint8Array) => Promise<string>;
  readonly path?: Path.Path;
  readonly fs: FileSystem;
  /** Absent on a host without one, such as a Worker: preflight then refuses shell-dependent workflows. */
  readonly shell?: Shell;
  readonly workflowHost: WorkflowHost;
  readonly telemetryHost?: PoHostTelemetryService;
  /** Workflow folders the host keeps beside the repository (`po/workflow-library`), listed and launched with it. */
  readonly library?: readonly PoWorkflowDefinitionSource[];
  readonly templates?: ScaffoldLibrary;
  /** The authoritative run state. The registry refuses to run without it. */
  /** Read on every operation, so a store reopened by the host is picked up. */
  readonly workflowStore?: () => WorkflowStorePort | undefined;
  readonly ioContext: Parameters<Shell['exec']>[2];
  readonly beforeWorkflowExecution?: (
    request: PoWorkflowExecutionPolicyRequest,
  ) => Promise<PoWorkflowExecutionPolicyResult | void>;
  readonly workflowSignal?: AbortSignal;
  readonly hostConfig?: () => HostConfigService | undefined;
  readonly workspaceConfig?: () => WorkspaceConfigService | undefined;
  /** The host-wide `workflows.recovery` copy, or this session's own when the host shares none. Read once per recovery. */
  readonly recoverySettings?: () => WorkflowRecoverySettings;
}
