import type { CallToolResult } from '@modelcontextprotocol/server';

import type { WorkflowAdmissionMetadata } from '../../schemas/workflowEngine';
import type { WorkflowRunRegistration } from '../RunWorkflowService';
import type { StepTelemetry } from '../stepExecutor/type';
import type { EmbeddedWorkflowFeature, RecoverWorkflowToolOptions } from '../workflowEngine';
import type { WorkflowLaunchInput } from '../workflowExecution';
import type { WorkflowHostRunOptions } from '../workflowOperations/type';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';

export type ServerNoticeLevel = 'info' | 'warning' | 'error';

export type RegisteredRunInput = Pick<WorkflowLaunchInput, 'workflowPath' | 'env' | 'admission'>;

export interface ServerLaunchDependencies {
  readonly runtime: WorkflowRuntimeContext;
  readonly feature: Pick<EmbeddedWorkflowFeature, 'createRunService' | 'registry'>;
  /** The session launching, which owns its runs. */
  readonly createRecoverTool: (
    options: RecoverWorkflowToolOptions,
  ) => Pick<ReturnType<EmbeddedWorkflowFeature['createRecoverTool']>, 'execute'>;
  readonly sessionId: string;
  readonly closeReason?: () => 'released' | 'host_shutdown' | undefined;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly telemetry?: StepTelemetry;
  /** Tells the session about a run that failed after its launch had answered. */
  readonly notify: (body: string, level: ServerNoticeLevel) => void | Promise<void>;
  /** Why a runner cannot run a workflow, or undefined when it can. */
  readonly rejectRunner?: (workflowPath: string, runner: string) => string | undefined;
  /** The session's run list changed: a run registered, or one ended. */
  readonly onRunsChanged?: (event?: 'settled') => void;
  /** A launch or a recovery registered its run; recovery reports the replay's own input. */
  readonly onRegistered?: (registration: WorkflowRunRegistration, input: RegisteredRunInput) => void;
  readonly onConfigChanged?: (registration: WorkflowRunRegistration, input: RegisteredRunInput) => void;
  /** How long closing the session waits for its runs to stop. */
  readonly stopTimeoutMs?: number;
  readonly launchAckPollMs?: number;
  readonly launchAckTimeoutMs?: number;
}

export interface ServerLauncher {
  /** Runs a workflow in this process, answering once it registers. Throws what the launch refuses. */
  launch(input: WorkflowLaunchInput, host?: WorkflowHostRunOptions): Promise<CallToolResult>;
  /** Runs this launcher started that have not ended. */
  recover(
    target: { runKey: string; workspace: string },
    options: {
      dryRun?: boolean;
      runner?: string;
      admission?: WorkflowAdmissionMetadata;
      reason?: 'recover' | 'startup';
      expectedRunId?: string;
      /** Host-only: reaches the recovery hooks, never the recover tool's input. Absent means strict. */
      helpActive?: () => boolean;
      /** Host-only, as helpActive: the owner agent or the person chose this recovery. */
      byOwner?: boolean;
      /** Host-only, Help mode only: rewind a failed run to this job name. */
      restartFrom?: string;
    },
  ): Promise<CallToolResult>;
  launchRegistered(input: WorkflowLaunchInput, host?: WorkflowHostRunOptions): Promise<WorkflowRunRegistration>;
  activeRunCount(): number;
  /** Whether this launcher is still executing the run. */
  holds(target: { runKey: string; workspace: string }): boolean;
  /** Asks every run still going to stop, and waits a bounded time for them. */
  dispose(): Promise<void>;
}
