import type {
  PoWorkflowChildrenStatus,
  PoWorkflowIdentityService,
  PoWorkflowRunRef,
} from '@agimon-ai/po-core/workflow';
import type { z } from 'zod';

import type { WorkflowRunRecord } from '../../schemas/workflowEngine';
import type { RunWorkflowInputSchema, WorkflowRecoverSchema } from '../../schemas/workflowTools';
import type {
  WorkflowChildStatusError,
  WorkflowChildUsageSummary,
  WorkflowStepRefView,
} from '../../types/webWorkflows';
import type { WorkflowArtifactVersionView } from '../../types/webWorkflowTerminal';
import type { StepApprovals } from '../stepExecutor/type';
import type { StepRef } from '../stepPaneTerminal/type';
import type { WorkflowRunControl } from '../workflowEngine';
import type { createWorkflowOperations } from '../workflowOperations';
import type { WorkflowRegistryService } from '../WorkflowRegistryService';
import type { ParsedWorkflowRun } from '../workflowRuns';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import type { WorkflowSelectionWarning } from '../workflowSelection/type';

export interface WorkflowLaunchAcknowledgement {
  message: string;
  run?: PoWorkflowRunRef;
  /** Selections that fell back, such as an undeclared model choice. */
  selectionWarnings?: readonly WorkflowSelectionWarning[];
}

export interface WorkflowRecoveryEvidence {
  runKey: string;
  workspace: string;
  record: WorkflowRunRecord;
  sections: { name: string; text: string }[];
}

export type WorkflowStepMessagesState = 'live' | 'released' | 'restricted' | 'other_owner' | 'not_agent_step';

export interface WorkflowStepInspection {
  runKey: string;
  workspace: string;
  step?: string;
  ref?: WorkflowStepRefView;
  screenTail?: string;
  screenUnavailableReason?: string;
  messages?: readonly Record<string, unknown>[];
  messagesState: WorkflowStepMessagesState;
  messagesUnavailableReason?: string;
  artifacts: readonly { name: string; versions: readonly WorkflowArtifactVersionView[] }[];
  ledger?: {
    children: readonly PoWorkflowChildrenStatus[];
    childUsage: WorkflowChildUsageSummary;
    childStatusErrors?: WorkflowChildStatusError[];
  };
}

/** Host-only run options, kept apart from schema-parsed input so no caller can set them. */
export interface WorkflowHostRunOptions {
  /** The engine reads it at every definition check; a changed definition is adopted only while it is true. */
  helpActive?: () => boolean;
  /** Host-owned authorization and durable recording before registration is acknowledged. */
  authorizeRegistration?: (runId: string, fingerprint: string) => Promise<void>;
}

export interface WorkflowOperationsOptions {
  runtime: WorkflowRuntimeContext;
  sessionId: string;
  /** Host-admitted repository and workspace, never selected by discovery input. */
  repoRoot?: string;
  workspaceId?: string;
  discoverIdentity?: NonNullable<PoWorkflowIdentityService['discover']>;
  resolveIdentity?: PoWorkflowIdentityService;
  dispatcher: boolean;
  assertAvailable(): void;
  waitForReadiness(signal?: AbortSignal): Promise<void>;
  snapshot(): Promise<ParsedWorkflowRun[]>;
  controls: Map<string, WorkflowRunControl>;
  /** This session's own registry home, for a run read without one. */
  ownHome: string;
  registries(): Promise<Map<WorkflowRegistryService, string>>;
  isLiveOwner(owner: string): boolean;
  /** Whether this server is still executing the run from that registry home. */
  holdsRun(home: string, target: { runKey: string; workspace: string }): boolean;
  /** Live Help mode of the session these operations act for. Host-only; absent means strict. */
  isHelpActive?: () => boolean;
  launch(
    input: z.infer<typeof RunWorkflowInputSchema>,
    cwd: string,
    repoRoot: string | undefined,
    host: WorkflowHostRunOptions,
  ): Promise<WorkflowLaunchAcknowledgement>;
  recover(
    home: string,
    input: z.infer<typeof WorkflowRecoverSchema>,
    host: WorkflowHostRunOptions,
  ): Promise<WorkflowLaunchAcknowledgement>;
  /** Records the abandon durably, then asks the run's coordinator to release what it holds. */
  abandon(registry: WorkflowRegistryService, run: PoWorkflowRunRef): Promise<void>;
  /** The host's approval queue, read per call; a parked run's stop and recovery consult it. */
  approvals?: () => StepApprovals | undefined;
  /** Reads newest messages from a live step session owned by this session. */
  readStepMessages?: (stepSessionId: string, limit: number) => Promise<readonly Record<string, unknown>[]>;
  /** Captures a command step's pane screen or kept log; defaults to stepPaneTerminal when omitted. */
  readStepScreen?: (record: WorkflowRunRecord, ref: StepRef, running: boolean) => Promise<string | undefined>;
  /** Delivers Help-mode guidance to a live agent step session owned by this session. */
  steerStepSession?: (stepSessionId: string, message: string) => Promise<void>;
  /** Records structured workflow action telemetry events when bound by the host. */
  recordEvent?: (name: string, attributes?: Readonly<Record<string, unknown>>) => void;
  evidenceRequested(run?: { runId?: string; runKey: string; workspace: string }): void;
}

export type WorkflowOperations = ReturnType<typeof createWorkflowOperations>;
