import type { ApprovalRoot } from '@agimon-ai/po-approval';
import type { PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import type { PoTelemetry } from '@agimon-ai/po-core/telemetry';
import type { PoWorkflowRunsService } from '@agimon-ai/po-core/workflow';

import type { JobIdentityResolver, StepExecutor, StepSecretResolver } from '../workflowEngine/type';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';

/** The part of the hub session service a customRun step drives. */
export type StepSessionService = Pick<
  PoHubSessionService,
  'create' | 'prompt' | 'abort' | 'release' | 'readExecutionState'
>;

/** Where a step records what happened to its session or pane, for telemetry. */
export type StepTelemetry = Pick<PoTelemetry, 'recordEvent' | 'recordWarning' | 'recordError'> &
  Partial<Pick<PoTelemetry, 'recordDebug' | 'flush' | 'runInSpan'>>;

export interface StepPaneRequest {
  /** Unique per step execution; it names the pane. */
  readonly id: string;
  readonly command: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

/** A command running in its own terminal pane. */
export interface StepPane {
  /** Where a terminal view reaches the pane: the socket that serves it. */
  readonly target: string;
  /** `outputTail` is the pane's last screen, kept for a failing step's report. */
  readonly completion: Promise<{ exitCode: number; outputTail?: string }>;
  stop(): Promise<boolean>;
}

/** Opens a terminal pane for one command, or undefined when no multiplexer is available. */
export type StepPaneLauncher = (request: StepPaneRequest) => Promise<StepPane | undefined>;

/** The approval queue as a step reads it, answered by the host's approval root. */
export interface StepApprovals extends Partial<
  Pick<ApprovalRoot, 'submit' | 'grantDecisionStatus' | 'commitHookGrants'>
> {
  /** Pending, approved and running requests, and outcomes the session has not heard yet. */
  unsettled(
    sessionId: string,
  ): Promise<readonly { id: string; state: string; description?: { readonly title?: string } }[]>;
  /** Takes the session off the queue only while every request is still undecided. */
  detachIfPending(sessionId: string): Promise<boolean>;
  /** Takes back what the session asked for and nobody ran. */
  abandon(sessionId: string): Promise<number>;
  /** Takes back only the exact approval ids recorded at park, leaving unrelated session approvals intact. */
  abandonIds?(ids: readonly string[]): Promise<number>;
}
export interface StepExecutorDependencies {
  readonly runtime: WorkflowRuntimeContext;
  readonly sessionService: StepSessionService;
  /** The session that launched the workflow; every step session becomes its child. */
  readonly parentSessionId: string;
  /** What this process already runs with. Only what a step adds or changes is handed to its session. */
  readonly hostEnvironment: Readonly<Record<string, string | undefined>>;
  readonly launchPane?: StepPaneLauncher;
  /** Host shell execution, composed with the session executor for in-process agent steps. */
  readonly hostExecutor?: StepExecutor;
  readonly createId: (runId?: string) => string;
  readonly telemetry?: StepTelemetry;
  /** This owner's parsed config and live state. Omitted only by standalone executor hosts. */
  readonly workflowRuns?: PoWorkflowRunsService;
  /** Reused by deterministic child steps; secrets never enter assignments or records. */
  readonly resolveSecrets?: StepSecretResolver;
  /** Revalidates explicit allocation evidence for role-bound child jobs. */
  readonly resolveIdentity?: JobIdentityResolver;
  readonly identityWorkspaceId?: string;
  /** How long a busy session is left to finish its own turn before a reminder is tried again. */
  readonly busyRetryMs?: number;
  /** Override the idle wait deadline for running commands. */
  readonly runnerDeadlineMs?: number;
  /** How long ending a step's session may take before the step stops waiting on it. */
  readonly releaseTimeoutMs?: number;
  /** The host's approval queue, read per call; without one a step never parks on the person's approval. */
  readonly approvals?: () => StepApprovals | undefined;
}
