import type { PoTelemetry } from '@agimon-ai/po-core/telemetry';
import type {
  PoWorkflowExpectedIdentity,
  PoWorkflowAllocation,
  PoWorkflowIdentityBinding,
  PoWorkflowIdentityService,
} from '@agimon-ai/po-core/workflow';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { Schema as S } from 'effect';

import type { WorkflowProcess } from '../../dataTypes/workflowPlatform';
import type {
  MatrixEntry,
  RunConfig,
  StepDecision,
  StepExecutionRef,
  WorkflowEnvironmentBinding,
  WorkflowRunHandle,
  WorkflowRunRecord,
  WorkflowStepWait,
} from '../../schemas/workflowEngine';
import type { StepArtifactSnapshot } from '../RunDirectoryService/types';
import type { StepOutcomeBinding } from '../StepDecisionService';
import type { WorkflowRegistryService } from '../WorkflowRegistryService';

/** The admitted generation a step runs in. Its stop and pause controls are read from the workflow store. */
export interface StepRunBinding {
  registry: WorkflowRegistryService;
  handle: WorkflowRunHandle;
  /** Recovery previews have a temporary directory but no registry generation. */
  ephemeral?: boolean;
  /** Trusted execution context only, never part of the persisted handle. */
  admitAllocation?: (record: WorkflowRunRecord) => Promise<void>;
  /** Nonsecret session environment fence captured at run admission. */
  environmentBinding?: WorkflowEnvironmentBinding;
}

/**
 * Tool definition for MCP
 */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * Base tool interface following MCP SDK patterns
 */
export interface Tool<TInput = unknown> {
  getDefinition(): ToolDefinition;
  getInputSchema(): S.Decoder<TInput>;
  execute(input: TInput): Promise<CallToolResult>;
}

// ─── Runtime types (not expressible as Effect schemas) ─────────────────────────

export interface RunningService {
  name: string;
  process: WorkflowProcess;
  env?: Record<string, string>;
  release?: () => Promise<void>;
}

export interface InterpolationContext {
  inputs: Map<string, string>;
  matrix: MatrixEntry;
  secrets: Map<string, string>;
  env: Record<string, string>;
  /** The running step's shared host settings, for `${{ runConfig.<key> }}`. */
  runConfig?: RunConfig;
}

export interface StepRunOptions {
  runner?: string;
  dryRun: boolean;
  continueOnError: boolean;
  run?: StepRunBinding;
  /** Post cleanup retains the registered ID but does not follow the run's stop/pause controls. */
  runId?: string;
  workflowDir: string;
  onStepStarted?: (
    stepName: string,
    index: number,
    total: number,
    matrixIndex?: number,
    attempt?: number,
  ) => Promise<void> | void;
  onExecutionStateChange?: (state: 'paused' | 'resumed', stepName: string) => Promise<void> | void;
  /** A host executor started the step and named where it can be followed. */
  onExecutionStarted?: (ref: StepExecutionRef) => Promise<void> | void;
  /**
   * The step ended with a fix or fail decision. Without a handler, which is the
   * case outside jobs, a fix cannot be routed and the step fails instead.
   */
  onDecision?: (decision: StepDecisionReport) => void;
  /** The step failed; `reason` is its cause in a line, for the progress log a reader follows. */
  onFailure?: (reason: string) => void;
  /**
   * The job's own outputs it has yet to write, the run-directory entries it is
   * `produced-by` and was not the last to write, as they stood when the job's
   * attempt began. A job whose last step an agent runs hands them to that
   * step, which is reminded to write each one before it stops; the job itself
   * fails when it is not the last to have written each of its entries.
   */
  jobOutputs?: StepArtifactSnapshot[];
  /**
   * The profile the job was admitted as: every step runs as it, whatever else
   * selects one. `null` runs steps with no profile. Unset keeps the launch default.
   */
  profile?: string | null;
  /** Trusted startup evidence for the admitted profile, or an explicit no-profile marker. */
  identity?: PoWorkflowExpectedIdentity;
  /** Trusted captured run evidence, forwarded only in process. */
  allocation?: PoWorkflowAllocation;
  /** The matrix copy of the job this step runs in, so copies keep their step sessions apart. */
  matrixIndex?: number;
  /** Resume this parked step in its own session instead of starting it. */
  hydrate?: WorkflowStepWait;
}

/** A fix or fail decision a step reached, for the job to route. */
export type StepDecisionReport = Exclude<StepDecision, { decision: 'complete' }> & { step: string };

/**
 * How a host-executed step ended. An error fails the step like a non-zero exit.
 * `outputTail` is the end of what the step printed, which becomes the reason
 * when a failing `restart-from` step asks for a fix.
 */
export type StepExecutionOutcome = (
  | { exitCode: number }
  | { error: Error }
  /** Idle, with only the person's undecided approvals left; its session is already released. */
  | { waiting: { sessionId: string; approvalIds: string[] } }
) & { outputTail?: string };

/** A step a host executor started and still owns. */
export interface StepExecution {
  ref?: StepExecutionRef;
  /** Trusted managed completion replaces forgeable file decisions, including on timeout/error. */
  readonly completionGuarded?: boolean;
  /** Settles once the step ends, including after `stop`. Must not reject. */
  completion: Promise<StepExecutionOutcome>;
  /** End the step early for a timeout, stop, pause, or status-file completion. Idempotent. */
  stop(): Promise<void>;
}

interface StepExecutionRequestBase {
  /** Registry-generated run identity carried in process, never read from the environment. */
  readonly runId?: string;
  /** Trusted in-process trace correlation, never part of the step environment. */
  traceparent?: string;
  /** The admitted identity this step session must start as; never derived from environment. */
  identity?: PoWorkflowExpectedIdentity;
  allocation?: PoWorkflowAllocation;
  cwd: string;
  /** The fully merged step environment, including WORKFLOW_* keys. */
  env: Record<string, string>;
  /** The admitted base plus workflow and job environment, before step overrides. */
  jobEnvironment?: Readonly<Record<string, string>>;
  /** One-based attempt within the engine's step retry loop. */
  attempt?: number;
  /** The job's matrix copy, never part of the step environment. */
  matrixIndex?: number;
  runConfig?: RunConfig;
  stepName: string;
  /** Resolved step timeout; the engine still owns cancellation. */
  timeoutMs?: number | null;
  /** Reopen this parked session and wait on its approvals instead of prompting it. */
  resume?: { sessionId: string };
  /** The engine-admitted attempt a Po session records its outcome through; never serialized. */
  outcome?: StepOutcomeBinding;
}

/**
 * A templated interactiveRun as structured values, beside the command it rendered.
 * `runConfig` already carries the choice's independent step and subagent settings.
 */
export interface StepCommandTemplate {
  /** The command name the step runs through, such as `pi` or `claude`. */
  name: string;
  /** The command allows a host that runs agent sessions to run it in-process from these values. */
  inProcess: boolean;
  choice?: string;
  prompt: string;
  /** Includes the engine's decision instructions when the step must record a decision. */
  systemPrompt?: string;
  /**
   * The values the templates of every command the step offers read. The step's
   * runConfig is shared by all of them, so a host running one command itself
   * uses this to tell a key meant for any of them from a misspelled one.
   */
  reads?: string[];
}

export interface CommandStepRequest extends StepExecutionRequestBase {
  /** The shell command; absent when the template has no shell form, so only an in-process run can serve it. */
  command?: string;
  /** An interactiveRun step: it needs a terminal and completes when its execution ends. */
  interactive: boolean;
  /** Set for a templated interactiveRun, so a host can run it without the shell. */
  template?: StepCommandTemplate;
}

/** The customRun entry chosen for the runner, with its text already interpolated. */
export interface ResolvedCustomRun {
  prompt: string;
  /** Text the host appends to the agent system prompt. */
  systemPrompt?: string;
}

export interface CustomStepRequest extends StepExecutionRequestBase {
  /** Interpolated customRun; runConfig merges step, entry, then launch/default subagent preferences only. */
  customRun: ResolvedCustomRun;
}

/**
 * Host-provided step execution.
 *
 * `custom` runs `customRun` steps; without it they fall back to the step's
 * command. `command` replaces the built-in shell spawn for `run` and
 * `interactiveRun`, so a host can place each step in its own terminal. Timeouts,
 * stop and pause requests, and status-file completion stay with the engine,
 * which ends an execution through `stop`.
 */
export interface StepExecutor {
  /** Resolves undefined to decline, and the engine spawns the command itself. */
  command?(request: CommandStepRequest): Promise<StepExecution | undefined>;
  /** A trusted script-only host may receive profile secrets directly for its process stdin bridge. */
  script?(
    request: CommandStepRequest & { secretEnvironment: Readonly<Record<string, string>> },
  ): Promise<StepExecution | undefined>;
  custom?(request: CustomStepRequest): Promise<StepExecution>;
  /** Trusted job boundaries, after all post steps and before dependent jobs. Never a tool API. */
  validateJobs?(request: {
    job: string;
    env: Readonly<Record<string, string>>;
    jobs: readonly string[];
  }): Promise<void>;
}

/**
 * Resolves a `run` step's `secrets` from a Po profile, the way the session's
 * `po/profile-secrets` service does. It throws, without naming values, when any
 * name is unknown or unavailable.
 */
export type StepSecretResolver = (request: {
  cwd: string;
  profile: string;
  names: readonly string[];
}) => Promise<Record<string, string>>;

/** The member a role-bound job runs as, as kept in run state. */
export type JobIdentityBinding = PoWorkflowIdentityBinding;

/** Session-owned allocation capabilities. Legacy team methods remain compatibility-only. */
export type JobIdentityResolver = PoWorkflowIdentityService;

/** What one admitted job execution runs as: the local profile name (or none) and the evidence to verify it. */
export interface JobIdentityGrant {
  readonly profile: string | null;
  readonly identity: PoWorkflowExpectedIdentity;
  readonly allocation: PoWorkflowAllocation;
}

/**
 * Admits one job execution before its first step. Undefined means no allocation
 * applies. Throws, and the job runs nothing, when it cannot be admitted.
 */
export type JobIdentityAdmission = (request: {
  job: string;
  matrixIndex: number;
  roles: readonly string[] | undefined;
}) => Promise<JobIdentityGrant | undefined>;

export interface Logger {
  runInSpan?: PoTelemetry['runInSpan'];
  /** Operational debug telemetry; never appended to user-facing run transcripts. */
  debug?: (message: string) => void;
  /** Operational trace telemetry; never appended to user-facing run transcripts. */
  trace?: (message: string) => void;
  info: (message: string) => void;
  error: (message: string) => void;
  warn: (message: string) => void;
  event?: (
    level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal',
    name: string,
    options?: {
      attributes?: Record<string, string | number | boolean>;
      exception?: unknown;
    },
  ) => Promise<void>;
  flush?: () => Promise<void>;
}
