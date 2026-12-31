import { getOrThrow, pathExists } from '@agimon-ai/po-core/platform';
import { Schema as S } from 'effect';
import { Deferred, Effect, Exit, Fiber, FiberMap, Layer, Queue, Schedule, type Scope, Semaphore } from 'effect';

import { WorkflowAuthorizationError } from '../../dataTypes/WorkflowAuthorizationError';
import { WorkflowRefusal } from '../../dataTypes/workflowBoundaryFailure';
import { WorkflowConfigurationError } from '../../dataTypes/WorkflowConfigurationError';
import { isWorkflowEnvironmentError } from '../../dataTypes/WorkflowEnvironmentError';
import { WorkflowExecutionError } from '../../dataTypes/WorkflowExecutionError';
import {
  type WorkflowInterruptContext,
  WorkflowInterruptedError,
  WorkflowParkedError,
} from '../../dataTypes/workflowInterruptedErrors';
import {
  errnoCode,
  type WorkflowProcess,
  type WorkflowReadableStream,
  type WorkflowSignal,
} from '../../dataTypes/workflowPlatform';
import { WorkflowStepSpawnError } from '../../dataTypes/WorkflowStepSpawnError';
import { WorkflowStepTimeoutConfigError } from '../../dataTypes/WorkflowStepTimeoutConfigError';
import type {
  CommandRef,
  CustomRun,
  CustomRunEntry,
  RunConfig,
  Step,
  StepCommand,
  Workflow,
} from '../../schemas/workflowEngine';
import { StepTimeoutMinutesSchema, StepTimeoutRetriesSchema } from '../../schemas/workflowStepTimeout';
import { RunDirectoryService } from '../RunDirectoryService';
import { type StepArtifactSnapshot } from '../RunDirectoryService/types';
import {
  attemptDecision,
  nudgeCap,
  outcomeRefusal,
  type StepOutcomeBinding,
  WORKFLOW_DECISION_INSTRUCTIONS_ENV,
  WORKFLOW_RESTART_TARGETS_ENV,
} from '../StepDecisionService';
import type {
  InterpolationContext,
  Logger,
  ResolvedCustomRun,
  StepCommandTemplate,
  StepExecution,
  StepExecutor,
  StepRunBinding,
  StepRunOptions,
  StepSecretResolver,
} from '../workflowEngine/type';
/**
 * StepRunnerService
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Single responsibility principle
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 *
 * AVOID:
 * - Mixing concerns (keep focused on single domain)
 * - Direct tool implementation (services should be tool-agnostic)
 */
import { dirname, join, resolve } from '../workflowHost/path';
import { invokeWorkflow, runWorkflowBoundary, type WorkflowInvocation } from '../workflowInvocation';
import { StepRunner, WorkflowRuntimeEnv } from '../workflowLayers';
import { choiceSettings, commandTemplateOf, type WorkflowParserService } from '../WorkflowParserService';
import {
  assertWorkflowEnvironment,
  createUnmountedWorkflowInvocation,
  requireShell,
  workflowPromise,
} from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import { resolveStepCommand, resolveWorkflowChoice, resolveEffectiveRunConfig } from '../workflowSelection';
import { runWorkflowSpan } from '../workflowTelemetry';

const RESET = '\x1b[0m';
const DIM = '\x1b[2m';
const CYAN = '\x1b[36m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const RED = '\x1b[31m';
const INTERRUPT_EXIT_CODE = 130;
const TERMINATE_EXIT_CODE = 143;
const INTERRUPT_SIGNAL: WorkflowSignal = 'SIGINT';
const HANGUP_SIGNAL: WorkflowSignal = 'SIGHUP';
const TERMINATE_SIGNAL: WorkflowSignal = 'SIGTERM';
const DEFAULT_STEP_NAME = 'unnamed';
const FORCE_COLOR_KEY = 'FORCE_COLOR';
const FORCE_COLOR_VALUE = '1';
const PROJECT_PATH_ENV_KEY = 'PROJECT_PATH';
const UNKNOWN_EXIT_CODE = 1;
const STDIO_INHERIT = 'inherit';
const STDIO_PIPE = 'pipe';
const STDIO_IGNORE = 'ignore';
const COMMAND_LINE_BREAK = '\n';
const COMMAND_LOG_INDENT = '          ';
const COMMAND_LOG_PROMPT = '$ ';
const COMMAND_LOG_CONTINUATION = `${COMMAND_LINE_BREAK}${COMMAND_LOG_INDENT}${COMMAND_LOG_PROMPT}`;
const STEP_EXECUTION_PHASE = 'step_execution';
const STEP_RUNNER_SOURCE = 'StepRunnerService.runStep';
const STEP_RUNNER_EXECUTE_SOURCE = 'StepRunnerService.executeCommand';
const STATUS_SKIP = 'skip';
const STATUS_WARN = 'warn';
const STATUS_DRY = 'dry ';
const STATUS_RUN = 'run ';
const STATUS_ERROR = 'error';
const STATUS_PASS = 'pass';
const STATUS_FAIL = 'fail';
const STATUS_INTERRUPTED = 'interrupted';
const STATUS_WAIT = 'wait ';
const NO_ACTIVE_STEP_MESSAGE = 'no active step to stop';
const ALREADY_STOPPING_SUFFIX = 'already stopping';
const FAILED_TO_SIGNAL_MESSAGE = 'failed to signal';
const FAILED_TO_CLEANUP_PROCESS_GROUP_MESSAGE = 'failed to clean up process group for';
const UNSUPPORTED_ACTION_PREFIX = 'Unsupported action:';
const UNSUPPORTED_ACTION_SUFFIX = '(skipped)';
const CONTINUE_ON_ERROR_SUFFIX = '(continue-on-error)';
const SPAWN_FAILURE_PREFIX = 'unable to start step';
const SPAWN_ERROR_FALLBACK_HINT = 'check shell availability, PATH, and permissions';
const SPAWN_ERROR_RECOVERY_HINT = 'verify command, shell, and permissions';
const STEP_EXIT_FAILURE_PREFIX = 'step';
const STEP_EXIT_FAILURE_MIDDLE = 'exited with code';
const STEP_TIMEOUT_FAILURE_PREFIX = 'step timed out after';
const STEP_TIMEOUT_FORCE_KILL_SUFFIX = 'forcing SIGKILL';
const PLATFORM_WINDOWS = 'win32';
const ESRCH_ERROR_CODE = 'ESRCH';
const RUN_KEY = 'run';
const INTERACTIVE_RUN_KEY = 'interactiveRun';
const CUSTOM_RUN_KEY = 'customRun';
const CUSTOM_RUN_UNSUPPORTED_MESSAGE =
  'customRun needs a host step executor and no run or interactiveRun fallback exists for step';
const IN_PROCESS_ONLY_UNSUPPORTED_MESSAGE = 'has no run template, and this host cannot run it in-process';
const SECRETS_UNAVAILABLE_MESSAGE = 'profile secrets are unavailable for step';
const SECRETS_LOG_PREFIX = 'secrets: ';
const RUN_CONFIG_PROFILE_KEY = 'profile';
const REDACTED = '[redacted]';
const WORKFLOW_RUN_CONFIG_ENV_KEY = 'WORKFLOW_RUN_CONFIG';
const DEFAULT_CHOICE = 'default';
const OUTPUT_TAIL_LINES = 50;

/** Whether a customRun keyed by runner has an entry of its own for this runner. */
function customRunNames(customRun: CustomRun | undefined, runner: string | undefined): boolean {
  if (customRun === undefined || runner === undefined) return false;
  if (typeof (customRun as { prompt?: unknown }).prompt === 'string') return false;
  return Object.hasOwn(customRun, runner);
}

/**
 * The customRun entry a runner runs: the one entry of a plain customRun, the
 * runner's own entry of a runner map, or the map's first entry for a runner it
 * does not name, the way a command map falls back to its first command.
 */
/** Resolves once a child's piped output has ended, or after OUTPUT_DRAIN_TIMEOUT_MS. */
export function outputDrainedEffect(child: WorkflowProcess): Effect.Effect<void> {
  const ended = (stream: WorkflowReadableStream | null): Effect.Effect<void> =>
    !stream || (stream as { readableEnded?: boolean }).readableEnded
      ? Effect.void
      : Effect.callback<void>((resume) => {
          const done = () => resume(Effect.void);
          stream.once('end', done);
          stream.once('close', done);
          stream.once('error', done);
        });
  return Effect.all([ended(child.stdout), ended(child.stderr)], { concurrency: 'unbounded' }).pipe(
    Effect.timeoutOption(OUTPUT_DRAIN_TIMEOUT_MS),
    Effect.asVoid,
  );
}

/** A logger whose lines name the parallel step they came from. */
function labelledLogger(logger: Logger, label: string): Logger {
  const prefix = `${DIM}[${label}]${RESET} `;
  return {
    ...(logger.debug ? { debug: (message: string) => logger.debug?.(`${prefix}${message}`) } : {}),
    ...(logger.trace ? { trace: (message: string) => logger.trace?.(`${prefix}${message}`) } : {}),
    info: (message: string) => logger.info(`${prefix}${message}`),
    error: (message: string) => logger.error(`${prefix}${message}`),
    warn: (message: string) => logger.warn(`${prefix}${message}`),
    ...(logger.event ? { event: logger.event.bind(logger) } : {}),
    ...(logger.flush ? { flush: logger.flush.bind(logger) } : {}),
    ...(logger.runInSpan ? { runInSpan: logger.runInSpan.bind(logger) } : {}),
  };
}

function firstLine(text: string): string {
  return text.split(COMMAND_LINE_BREAK)[0] ?? '';
}

/** A step command in its legacy string or runner-map form; a templated list is resolved elsewhere. */
function legacyCommand(command: StepCommand | CommandRef[] | undefined): StepCommand | undefined {
  return Array.isArray(command) ? undefined : command;
}

function customRunEntry(customRun: CustomRun, runner: string | undefined): CustomRunEntry | undefined {
  if (typeof (customRun as { prompt?: unknown }).prompt === 'string') return customRun as CustomRunEntry;
  const entries = customRun as Record<string, CustomRunEntry>;
  return (runner === undefined ? undefined : entries[runner]) ?? Object.values(entries)[0];
}
const INTERACTIVE_OUTPUT_NOTICE = '(interactive: output renders directly to terminal)';
const STEP_TIMEOUT_MINUTES_KEY = 'timeout-minutes';
const STEP_TIMEOUT_RETRIES_KEY = 'timeout-retries';
const STATUS_RETRY = 'retry';
const STEP_TIMEOUT_RETRY_PREFIX = 'retrying step after timeout';
const TERMINATE_FORCE_KILL_SIGNAL: WorkflowSignal = 'SIGKILL';
const FORCE_KILL_GRACE_PERIOD_MS = 1_000;
const PROCESS_EXIT_POLL_INTERVAL_MS = 50;
const PROCESS_EXIT_WAIT_TIMEOUT_MS = 1_000;
/**
 * How long a finished step's output may still arrive. A child can exit before
 * its piped output is read; a background process that keeps the pipe open
 * must not hold the step past this.
 */
const OUTPUT_DRAIN_TIMEOUT_MS = 500;
const STEP_COMPLETION_KILL_GRACE_MS_ENV_KEY = 'WORKFLOW_STEP_FORCE_KILL_GRACE_MS';
// Grace for interactive stop and pause teardown, allowing the child to flush
// before escalation. A fast graceful exit settles immediately.
const STEP_COMPLETION_KILL_GRACE_MS = 5_000;
// Interactive teardown re-walks the process tree every round so descendants
// spawned or re-parented after an earlier snapshot are still reaped. The grace
// budget per signal phase is operator-tunable but defaults to today's value so
// ordinary steps see no behaviour change.
const INTERACTIVE_REAP_ROUND_INTERVAL_MS = 100;
const INTERACTIVE_PROCESS_TRACK_INTERVAL_MS = 1_000;
const INTERACTIVE_KILL_GRACE_MS_ENV_KEY = 'WORKFLOW_INTERACTIVE_KILL_GRACE_MS';
const WORKFLOW_RUN_DIR_ENV_KEY = 'WORKFLOW_RUN_DIR';
const INTERACTIVE_REAP_LOG_FILENAME = 'interactive-reap.json';
const INTERACTIVE_REAP_LOG_MAX_ENTRIES = 50;
const MINUTE_IN_MS = 60_000;
const TIMEOUT_UNIT_MILLISECONDS = 'ms';
const TIMEOUT_UNIT_MINUTES = 'minute(s)';
const STATUS_FILE_ENV_KEY = 'WORKFLOW_STATUS_FILE';
const WORKFLOW_JOB_NAME_ENV_KEY = 'WORKFLOW_JOB_NAME';
const WORKFLOW_STEP_NAME_ENV_KEY = 'WORKFLOW_STEP_NAME';
const WORKFLOW_STEP_DISPLAY_ENV_KEY = 'WORKFLOW_STEP_DISPLAY';
const WORKFLOW_STEP_ARTIFACTS_ENV_KEY = 'WORKFLOW_STEP_ARTIFACTS';
const WORKFLOW_TERMINAL_TITLE = 'workflow-mcp';
const STOP_REQUEST_POLL_INTERVAL_MS = 1_000;
const STATUS_STOP = 'stop';
const EXPLICIT_RUNNER_MISSING_PREFIX = 'runner';
const EXPLICIT_RUNNER_MISSING_MIDDLE = 'not found for step';
const EXPLICIT_RUNNER_AVAILABLE_PREFIX = 'available runner keys:';
const RESULT_STATUS_COMPLETED = 'completed' as const;
const RESULT_STATUS_SPAWN_ERROR = 'spawn_error' as const;
const RESULT_STATUS_SIGNALED = 'signaled' as const;
const RESULT_STATUS_TIMED_OUT = 'timed_out' as const;
const RESULT_STATUS_STOP_REQUESTED = 'stop_requested' as const;
const RESULT_STATUS_PAUSE_REQUESTED = 'pause_requested' as const;
const RESULT_STATUS_WAITING = 'waiting' as const;

/**
 * Normalized child-process termination states used by `runStep`.
 */
type StepExecutionResult = // `failure` is why a host execution failed, when it said so, in place of an exit code.
  (
    | { status: 'completed'; exitCode: number; outputTail?: string; failure?: string }
    | { status: 'pause_requested'; survivors?: InteractiveProcessReport[] }
    | { status: 'spawn_error'; error: WorkflowStepSpawnError }
    | { status: 'signaled'; signal: WorkflowSignal }
    | { status: 'timed_out'; timeoutMs: number }
    | { status: 'stop_requested' }
    | { status: 'waiting'; sessionId: string; approvalIds: string[] }
  ) & { completionGuarded?: boolean };

/** Why the step being run failed, filled in by the step as it fails. */
interface StepFailureReport {
  reason?: string;
}

/** The reason a step failure carries when nothing more specific was recorded. */
const STEP_FAILED_REASON = 'The step failed.';

/**
 * Snapshot of the currently running step process for cancellation.
 */
interface ActiveStepExecution {
  command: string;
  interactive: boolean;
  lastSignaledProcessIds: number[];
  process: WorkflowProcess;
  processGroupId: number | null;
  rootProcessId: number | null;
  stepName: string;
  trackedProcessGroupIds: number[];
  trackedProcessIds: number[];
}

/**
 * A step a host executor owns. `stopSignal` records the first stop request so
 * a later escalation is not sent twice and the outcome reads as a termination.
 */
interface ActiveExternalExecution {
  execution: StepExecution;
  stepName: string;
  stopSignal: WorkflowSignal | null;
}

interface ProcessTreeEntry {
  depth: number;
  pid: number;
}

interface InteractiveProcessReport {
  pid: number;
  command: string;
}

interface InteractiveReapResult {
  survivors: InteractiveProcessReport[];
  sigkillEscalated: boolean;
}

type InteractiveCompletionSource =
  | 'stop-request'
  | 'pause-request'
  | 'natural-exit'
  | 'timed-out'
  | 'signaled'
  | 'spawn-error';

/**
 * Forensic record written once per interactive run so a session that fails to
 * exit is self-diagnosing: it captures how completion was signalled and which
 * processes (with their command) survived termination.
 */
interface InteractiveCompletionRecord {
  timestamp: string;
  stepName: string;
  completionSource: InteractiveCompletionSource;
  sigkillEscalated: boolean;
  survivors: InteractiveProcessReport[];
}

/**
 * What a launch selected for templated interactiveRun steps: the workflow's
 * command templates and choices, and the `--command` and `--choice` it named.
 * `profile` is the launch's default `runConfig.profile` for every step.
 */
export interface CommandTemplateSelection {
  commands?: Workflow['commands'];
  choices?: Workflow['choices'];
  command?: string;
  choice?: string;
  profile?: string;
}

interface ResolvedStepCommand {
  agentKey?: string;
  command: string;
  /** Set for a templated interactiveRun: the structured values the command was rendered from. */
  template?: StepCommandTemplate;
  /** Why a templated interactiveRun could not be rendered; the step fails with it. */
  templateError?: string;
  /** Set for a command with no shell form: `command` is then only a label, and only an in-process run serves it. */
  inProcessOnly?: true;
  /** Set when a host executor runs the step's `customRun`; `command` is then only a label. */
  custom?: ResolvedCustomRun;
  /** Effective settings: step, selected entry, then the applicable choice settings. */
  runConfig?: RunConfig;
  missingRunner?: {
    availableKeys: string[];
    runner: string;
  };
  interactive: boolean;
}

/**
 * Mask each secret value in step output, in its raw, JSON-escaped and
 * URL-encoded forms, and line by line for a value that spans lines.
 */
export function secretRedactor(values: readonly string[]): (text: string) => string {
  const forms = new Set<string>();
  for (const value of values) {
    for (const form of [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value), ...value.split('\n')]) {
      if (form) forms.add(form);
    }
  }
  const longestFirst = [...forms].sort((left, right) => right.length - left.length);
  if (longestFirst.length === 0) return (text) => text;
  const pattern = new RegExp(longestFirst.map((form) => form.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|'), 'gu');
  return (text) => text.replace(pattern, () => REDACTED);
}

/**
 * Executes workflow steps in child processes and tracks the active process so
 * the workflow runner can interrupt it safely.
 *
 * Runtime configuration:
 * - Environment precedence is `runtime.baseEnvironment` -> workflow/job env -> step env.
 * - Child commands use the host-selected shell, matching workflow panes and services.
 * - `FORCE_COLOR=1` is injected so tool output keeps ANSI formatting.
 */
export class StepRunnerService {
  private activeStep: ActiveStepExecution | null = null;
  private activeExternal: ActiveExternalExecution | null = null;
  private lastInteractiveReap: InteractiveReapResult | null = null;
  private interruptedSignal: WorkflowSignal | null = null;

  private commandSelection: CommandTemplateSelection = {};
  /** Runners of a parallel group's steps, which a stop must reach too. */
  private readonly unmountedForks: StepRunnerService[] = [];
  /** Shared by a runner and its forks: one engine-spawned interactive step owns the terminal at a time. */
  private terminalSemaphore: Semaphore.Semaphore = Semaphore.makeUnsafe(1);

  /**
   * Create a step runner bound to the workflow parser and shared logger.
   *
   * `ownsTerminal` is false when the runner is embedded in a host that owns the
   * terminal itself, which is the Pi extension: there stdin is the TUI's
   * keyboard and stdout is its screen. A runner that does not own the terminal
   * must not hand a step's stdin to it, and must not `stty` or reset it
   * afterwards, however cooperative the intent.
   */
  constructor(
    private runtime: WorkflowRuntimeContext,
    private parser: WorkflowParserService,
    private logger: Logger,
    private runDirectoryService = new RunDirectoryService(runtime),
    private ownsTerminal = true,
    private stepExecutor?: StepExecutor,
    private resolveSecrets?: StepSecretResolver,
    private invocation?: WorkflowInvocation,
    private readonly forkFibers?: FiberMap.FiberMap<StepRunnerService, void, never>,
  ) {}

  /**
   * Use a workflow's command templates and choices, and what the launch
   * selected, for the templated interactiveRun steps this runner starts.
   * Called again whenever the workflow file is re-read.
   */
  useCommandTemplates(selection: CommandTemplateSelection): void {
    this.commandSelection = selection;
  }

  /** Resolve the same command/prompt bindings as execution, without starting or allocating a step. */
  previewStepCommand(step: Step, context: InterpolationContext, runner?: string): ResolvedStepCommand | null {
    const runConfig = step.customRun ? this.customRunChoiceConfig(step.runConfig) : step.runConfig;
    return this.resolveStepCommand({ ...step, runConfig }, { ...context, runConfig }, runner);
  }
  /**
   * A runner for one step of a parallel group. It shares this runner's
   * collaborators, command selection and terminal, and has its own active
   * step, so group members run side by side and a stop reaches each of them.
   * Release it once its step has finished.
   */
  private createChildRunner(label: string): StepRunnerService {
    const child = new StepRunnerService(
      this.runtime,
      this.parser,
      labelledLogger(this.logger, label),
      this.runDirectoryService,
      this.ownsTerminal,
      this.stepExecutor,
      this.resolveSecrets,
      this.invocation,
    );
    child.commandSelection = this.commandSelection;
    child.interruptedSignal = this.interruptedSignal;
    child.terminalSemaphore = this.terminalSemaphore;
    return child;
  }

  forkScoped(label: string): Effect.Effect<StepRunnerService, never, Scope.Scope> {
    const forkFibers = this.forkFibers;
    const unmountedForks = this.unmountedForks;
    const fork = this.fork.bind(this);
    const release = this.release.bind(this);
    return Effect.acquireRelease(
      Effect.gen(function* () {
        const child = fork(label);
        if (forkFibers) {
          const index = unmountedForks.indexOf(child);
          if (index !== -1) unmountedForks.splice(index, 1);
          yield* FiberMap.run(forkFibers, child, Effect.never);
        }
        return child;
      }),
      (child) =>
        Effect.gen(function* () {
          if (forkFibers && FiberMap.hasUnsafe(forkFibers, child)) {
            yield* FiberMap.remove(forkFibers, child);
          }
          release(child);
        }),
    );
  }

  fork(label: string): StepRunnerService {
    const child = this.createChildRunner(label);
    this.unmountedForks.push(child);
    return child;
  }

  async validateJobAcceptance(
    job: string,
    env: Readonly<Record<string, string>>,
    jobs: readonly string[],
  ): Promise<void> {
    if (jobs.length === 0) return;
    if (!this.stepExecutor?.validateJobs)
      throw new WorkflowConfigurationError({ message: 'This host cannot validate managed job acceptance.' });
    await this.stepExecutor.validateJobs({ job, env, jobs });
  }

  release(child: StepRunnerService): void {
    const index = this.unmountedForks.indexOf(child);
    if (index !== -1) this.unmountedForks.splice(index, 1);
    if (this.forkFibers && FiberMap.hasUnsafe(this.forkFibers, child)) {
      void runWorkflowBoundary(this.resolvedInvocation(), 'step.release_fork', FiberMap.remove(this.forkFibers, child));
    }
  }

  private resolvedInvocation(): WorkflowInvocation {
    return this.invocation ?? this.runtime.invocation ?? createUnmountedWorkflowInvocation();
  }

  /**
   * Clear a previous workflow's shutdown state before starting a new run.
   */
  resetInterruption(): void {
    this.interruptedSignal = null;
  }

  /**
   * Stop the active step process during workflow shutdown.
   */
  stopActiveStep(signal: WorkflowSignal): void {
    this.interruptedSignal = signal;
    if (this.forkFibers) {
      let forwarded = false;
      for (const [child] of this.forkFibers) {
        forwarded = true;
        child.stopActiveStep(signal);
      }
      if (forwarded) return;
    }
    if (this.unmountedForks.length > 0) {
      for (const child of this.unmountedForks) child.stopActiveStep(signal);
      return;
    }
    if (this.activeExternal) {
      if (this.activeExternal.stopSignal) {
        this.logger.info(
          `    ${DIM}${STATUS_SKIP}${RESET}  ${this.activeExternal.stepName} ${ALREADY_STOPPING_SUFFIX}`,
        );
        return;
      }
      this.logger.info(
        `    ${YELLOW}${STATUS_INTERRUPTED}${RESET}  stopping ${this.activeExternal.stepName} (${signal})`,
      );
      this.stopExternal(this.activeExternal, signal);
      return;
    }

    if (!this.activeStep) {
      this.logger.info(`    ${DIM}${STATUS_SKIP}${RESET}  ${NO_ACTIVE_STEP_MESSAGE}`);
      return;
    }

    if (this.activeStep.process.killed) {
      this.logger.info(`    ${DIM}${STATUS_SKIP}${RESET}  ${this.activeStep.stepName} ${ALREADY_STOPPING_SUFFIX}`);
      return;
    }

    this.logger.info(`    ${YELLOW}${STATUS_INTERRUPTED}${RESET}  sending ${signal} to ${this.activeStep.stepName}`);
    const killRequested = this.killActiveStep(signal);
    if (!killRequested) {
      this.logger.warn(`    ${YELLOW}${STATUS_WARN}${RESET}  ${FAILED_TO_SIGNAL_MESSAGE} ${this.activeStep.stepName}`);
    }
  }

  /**
   * Execute a single workflow step and stream its output to the workflow logger.
   *
   * The runner interpolates the final command before execution, resolves the
   * working directory relative to the workflow root, and merges step-scoped
   * environment variables over the inherited process environment.
   */
  async runStep(step: Step, context: InterpolationContext, options: StepRunOptions): Promise<boolean> {
    const execute = async () => {
      const report: StepFailureReport = {};
      const ok = await this.executeStep(step, context, options, report);
      if (!ok) options.onFailure?.(report.reason ?? STEP_FAILED_REASON);
      return ok;
    };
    return this.invocation ? invokeWorkflow(this.invocation, 'execute_step', execute) : execute();
  }

  /**
   * Run one step. Each cause of a failure is logged through `fail`, which also
   * keeps it on `report`, so the step's failure carries its reason to the job's
   * progress log and telemetry instead of existing only as a log line.
   */
  private async executeStep(
    step: Step,
    context: InterpolationContext,
    options: StepRunOptions,
    report: StepFailureReport,
  ): Promise<boolean> {
    let policyEnvironment: Record<string, string> = {};
    if (!options.dryRun && options.run) {
      const record = await options.run.registry.readRunRecordById(options.run.handle.runId);
      if (record.admission?.binding) {
        if (record.runId !== context.env.WORKFLOW_RUN_ID || !record.admission.ready)
          throw new WorkflowAuthorizationError({
            message: 'Managed workflow execution is not admitted for this generation.',
            context: { runId: record.runId, expectedRunId: context.env.WORKFLOW_RUN_ID },
          });
        policyEnvironment = record.admission.environment ?? {};
        Object.assign(context.env, policyEnvironment);
      }
    }
    const fail = (reason: string): void => {
      this.logger.error(`    ${RED}${STATUS_ERROR}${RESET} ${reason}`);
      report.reason = reason;
    };
    if (step.customRun) step = { ...step, runConfig: this.customRunChoiceConfig(step.runConfig) };
    const stepContext: InterpolationContext = step.runConfig ? { ...context, runConfig: step.runConfig } : context;
    const runner = this.resolveRunner(options);
    const hydrate = options.hydrate;
    const resolvedStepCommand = this.resolveStepCommand(step, stepContext, runner);
    const stepName = step.name
      ? this.parser.interpolate(step.name, stepContext)
      : resolvedStepCommand?.command.slice(0, 60) || step.uses || DEFAULT_STEP_NAME;

    if (this.interruptedSignal) {
      throw new WorkflowInterruptedError({
        signal: this.interruptedSignal,
        cause: new Error(`Workflow interrupted before step started: ${stepName}`),
        context: this.createInterruptContext(stepName, resolvedStepCommand?.command ?? ''),
      });
    }

    if (step.uses) {
      const action = this.parser.interpolate(step.uses, stepContext);
      if (this.parser.isActionSkipped(action)) {
        this.logger.info(`    ${DIM}${STATUS_SKIP}${RESET}  ${action}`);
        return true;
      }
      this.logger.warn(
        `    ${YELLOW}${STATUS_WARN}${RESET}  ${UNSUPPORTED_ACTION_PREFIX} ${action} ${UNSUPPORTED_ACTION_SUFFIX}`,
      );
      return true;
    }

    if (!resolvedStepCommand) {
      if (!step.customRun) return true;
      // A step that only a host can run must not pass by doing nothing.
      fail(`${CUSTOM_RUN_UNSUPPORTED_MESSAGE} "${stepName}"`);
      if (step['continue-on-error'] || options.continueOnError) {
        this.logger.warn(`    ${YELLOW}${STATUS_FAIL}${RESET}  ${stepName} ${CONTINUE_ON_ERROR_SUFFIX}\n`);
        return true;
      }
      this.logger.error(`    ${RED}${STATUS_FAIL}${RESET}  ${stepName}\n`);
      return false;
    }

    if (resolvedStepCommand.missingRunner) {
      fail(
        `${EXPLICIT_RUNNER_MISSING_PREFIX} "${resolvedStepCommand.missingRunner.runner}" ${EXPLICIT_RUNNER_MISSING_MIDDLE} "${stepName}" (${EXPLICIT_RUNNER_AVAILABLE_PREFIX} ${resolvedStepCommand.missingRunner.availableKeys.join(', ')})`,
      );
      if (step['continue-on-error'] || options.continueOnError) {
        this.logger.warn(`    ${YELLOW}${STATUS_FAIL}${RESET}  ${stepName} ${CONTINUE_ON_ERROR_SUFFIX}\n`);
        return true;
      }
      this.logger.error(`    ${RED}${STATUS_FAIL}${RESET}  ${stepName}\n`);
      return false;
    }

    if (resolvedStepCommand.templateError) {
      fail(`step "${stepName}": ${resolvedStepCommand.templateError}`);
      if (step['continue-on-error'] || options.continueOnError) {
        this.logger.warn(`    ${YELLOW}${STATUS_FAIL}${RESET}  ${stepName} ${CONTINUE_ON_ERROR_SUFFIX}\n`);
        return true;
      }
      this.logger.error(`    ${RED}${STATUS_FAIL}${RESET}  ${stepName}\n`);
      return false;
    }

    const { command, custom, inProcessOnly, interactive, template } = resolvedStepCommand;
    const shouldContinue = step['continue-on-error'] || options.continueOnError;
    let timeoutMs: number | null;
    try {
      timeoutMs = this.resolveTimeoutMs(step, stepName);
    } catch (error) {
      if (!(error instanceof WorkflowStepTimeoutConfigError)) {
        throw error;
      }

      fail(`invalid ${error.context.configKey} for "${stepName}": ${String(error.context.timeoutValue)}`);
      if (shouldContinue) {
        this.logger.warn(`    ${YELLOW}${STATUS_FAIL}${RESET}  ${stepName} ${CONTINUE_ON_ERROR_SUFFIX}\n`);
        return true;
      }
      this.logger.error(`    ${RED}${STATUS_FAIL}${RESET}  ${stepName}\n`);
      return false;
    }

    const workDir = step['working-directory']
      ? resolve(this.runtime.cwd, options.workflowDir, this.parser.interpolate(step['working-directory'], stepContext))
      : resolve(this.runtime.cwd, options.workflowDir);
    const stepEnv: Record<string, string | undefined> = { ...this.runtime.baseEnvironment, ...stepContext.env };
    if (step.env) {
      for (const [key, val] of Object.entries(step.env)) {
        stepEnv[key] = this.parser.interpolate(String(val), stepContext);
      }
    }
    Object.assign(stepEnv, policyEnvironment);
    // YAML cannot retarget the run whose capabilities this step receives.
    for (const key of [
      'WORKFLOW_RUN_ID',
      'WORKFLOW_RUN_KEY',
      'WORKFLOW_RUN_DIR',
      'WORKFLOW_WORKSPACE',
      'WORKFLOW_PHASE',
      'WORKFLOW_JOB_ID',
      'WORKFLOW_JOB_NAME',
    ]) {
      if (stepContext.env[key] !== undefined) stepEnv[key] = stepContext.env[key];
      else delete stepEnv[key];
    }
    // A globally hosted workflow-mcp can execute another checkout. Pin every
    // nested MCP runtime to the checkout containing this step, not the host cwd.
    stepEnv[PROJECT_PATH_ENV_KEY] = workDir;
    stepEnv[WORKFLOW_STEP_NAME_ENV_KEY] = stepName;
    stepEnv[WORKFLOW_STEP_DISPLAY_ENV_KEY] = this.formatStepDisplay(stepEnv[WORKFLOW_JOB_NAME_ENV_KEY], stepName);
    const stepRunConfig = resolvedStepCommand?.runConfig ?? step.runConfig;
    const launchProfile = this.commandSelection.profile;
    // An admitted job's profile wins over every layer that selects one.
    const runConfig =
      options.profile !== undefined
        ? { ...stepRunConfig, [RUN_CONFIG_PROFILE_KEY]: options.profile }
        : launchProfile === undefined || stepRunConfig?.[RUN_CONFIG_PROFILE_KEY] !== undefined
          ? stepRunConfig
          : { ...stepRunConfig, [RUN_CONFIG_PROFILE_KEY]: launchProfile };
    // An explicit empty payload clears stale preferences inherited from the host.
    stepEnv[WORKFLOW_RUN_CONFIG_ENV_KEY] = JSON.stringify(runConfig ?? {});
    if (step.if !== undefined && !options.dryRun) {
      const condition = await this.evaluateStepCondition(step.if, stepContext, workDir, stepEnv, stepName, timeoutMs);
      if (!condition.run) {
        if (condition.error) fail(condition.error);
        return condition.error ? Boolean(shouldContinue) : true;
      }
    }
    // What an agent step is held to before it stops: its own artifacts, updated
    // during the step, and, when it ends its job, the job's outputs, written
    // during the job's attempt.
    let artifactSnapshots: StepArtifactSnapshot[] | undefined;
    const jobOutputs = interactive || custom ? (options.jobOutputs ?? []) : [];
    if ((interactive || custom) && ((step.artifacts?.length ?? 0) > 0 || jobOutputs.length > 0)) {
      const runDir = stepEnv[WORKFLOW_RUN_DIR_ENV_KEY];
      if (!runDir) {
        fail(`step "${stepName}" declares artifacts but WORKFLOW_RUN_DIR is unavailable`);
        return false;
      }
      const artifactPaths = (step.artifacts ?? []).map((path) => this.parser.interpolate(path, stepContext));
      const stepSnapshots =
        artifactPaths.length > 0 ? await this.runDirectoryService.snapshotStepArtifacts(runDir, artifactPaths) : [];
      const own = new Set(stepSnapshots.map((snapshot) => snapshot.path));
      const described = stepSnapshots.map((snapshot) => {
        const description = jobOutputs.find((output) => output.path === snapshot.path)?.description;
        return description === undefined ? snapshot : { ...snapshot, description };
      });
      // A resumed step is held to what stood when it first began, not to what it already wrote.
      artifactSnapshots = hydrate?.artifactSnapshot ?? [
        ...described,
        ...jobOutputs.filter((output) => !own.has(output.path)),
      ];
      stepEnv[WORKFLOW_STEP_ARTIFACTS_ENV_KEY] = JSON.stringify(artifactSnapshots);
    }
    // A job step of a tracked run may record its outcome natively, and a templated agent step
    // must; a step that must leave artifacts is gated too. Outside jobs nothing routes an outcome.
    const outcomePolicy =
      options.dryRun || !options.run || !stepContext.env[WORKFLOW_RUN_DIR_ENV_KEY]
        ? undefined
        : stepContext.env[WORKFLOW_DECISION_INSTRUCTIONS_ENV] !== undefined
          ? {
              restartTargets: (stepContext.env[WORKFLOW_RESTART_TARGETS_ENV] ?? '').split(',').filter(Boolean),
              required: template !== undefined,
            }
          : artifactSnapshots !== undefined
            ? { restartTargets: [], required: false }
            : undefined;
    delete stepEnv[WORKFLOW_DECISION_INSTRUCTIONS_ENV];
    delete stepEnv[WORKFLOW_RESTART_TARGETS_ENV];

    const stepStartedAt = Date.now();
    await this.logStepLifecycle('info', 'workflow.step.started', stepEnv, {
      'workflow.step.interactive': interactive,
    });

    // Retired hook completion must never reach a child step.
    delete stepEnv[STATUS_FILE_ENV_KEY];

    if (options.dryRun) {
      this.logger.info(`    ${CYAN}${STATUS_DRY}${RESET}  ${stepName}`);
      this.logger.info(
        `${COMMAND_LOG_INDENT}${DIM}${COMMAND_LOG_PROMPT}${command.split(COMMAND_LINE_BREAK).join(COMMAND_LOG_CONTINUATION)}${RESET}`,
      );
      // Names only: a dry run never resolves values.
      if (step.secrets !== undefined && step.secrets.length > 0) {
        this.logger.info(`${COMMAND_LOG_INDENT}${DIM}${SECRETS_LOG_PREFIX}${step.secrets.join(', ')}${RESET}`);
      }
      await this.logStepLifecycle('info', 'workflow.step.finished', stepEnv, {
        'workflow.step.duration_ms': Date.now() - stepStartedAt,
        'workflow.step.outcome': 'dry-run',
      });
      return true;
    }

    const pausePolicy = step['pause-policy'] ?? 'replay';
    const run = options.run;
    if (run && (await this.pauseAction(run)) === 'pause') {
      if (await this.hasStop(run)) {
        throw new WorkflowInterruptedError({
          signal: TERMINATE_SIGNAL,
          cause: new Error(`Workflow stop requested before pause acknowledgement for "${stepName}"`),
          context: this.createInterruptContext(stepName, command),
        });
      }
      await this.markPaused(run, stepName, pausePolicy);
      await options.onExecutionStateChange?.('paused', stepName);
      Object.assign(stepContext.env, await this.waitForResume(run, stepName, stepContext.env.WORKFLOW_RUN_ID));
      await options.onExecutionStateChange?.('resumed', stepName);
      return this.executeStep(step, stepContext, options, report);
    }

    let maxTimeoutRetries: number;
    try {
      maxTimeoutRetries = this.resolveTimeoutRetries(step, stepName);
    } catch (error) {
      if (!(error instanceof WorkflowStepTimeoutConfigError)) {
        throw error;
      }

      fail(`invalid ${error.context.configKey} for "${stepName}": ${String(error.context.timeoutValue)}`);
      if (shouldContinue) {
        this.logger.warn(`    ${YELLOW}${STATUS_FAIL}${RESET}  ${stepName} ${CONTINUE_ON_ERROR_SUFFIX}\n`);
        return true;
      }
      this.logger.error(`    ${RED}${STATUS_FAIL}${RESET}  ${stepName}\n`);
      return false;
    }

    const checkStepEnvironment = async (): Promise<void> => {
      if (!run?.environmentBinding) return;
      try {
        await assertWorkflowEnvironment(this.runtime, run.environmentBinding, {
          signal: this.runtime.workflowSignal,
        });
      } catch (error) {
        if (isWorkflowEnvironmentError(error)) {
          throw new WorkflowInterruptedError({
            signal: TERMINATE_SIGNAL,
            cause: error,
            context: this.createInterruptContext(stepName, command),
          });
        }
        throw error;
      }
    };
    await checkStepEnvironment();

    let secretEnv: Record<string, string> | undefined;
    if (step.secrets !== undefined && step.secrets.length > 0) {
      secretEnv = await this.resolveStepSecrets(
        step.secrets,
        runConfig,
        interactive || custom !== undefined || inProcessOnly === true,
      );
      await checkStepEnvironment();
      if (secretEnv === undefined) {
        fail(`${SECRETS_UNAVAILABLE_MESSAGE} "${stepName}"`);
        if (shouldContinue) {
          this.logger.warn(`    ${YELLOW}${STATUS_FAIL}${RESET}  ${stepName} ${CONTINUE_ON_ERROR_SUFFIX}\n`);
          return true;
        }
        this.logger.error(`    ${RED}${STATUS_FAIL}${RESET}  ${stepName}\n`);
        return false;
      }
    }

    // A resumed step continues the timeout attempt it parked in, with its full timeout again.
    const firstAttempt = hydrate?.timeoutAttempt ?? 0;
    // Each execution of this step, including a pause replay, owns its attempts.
    const execution = crypto.randomUUID();
    for (let attempt = firstAttempt; attempt <= maxTimeoutRetries; attempt++) {
      const resume = hydrate !== undefined && attempt === firstAttempt ? { sessionId: hydrate.sessionId } : undefined;
      const outcome =
        outcomePolicy && run
          ? await this.openStepOutcome(run, {
              ...outcomePolicy,
              job: stepContext.env[WORKFLOW_JOB_NAME_ENV_KEY] ?? stepContext.env.WORKFLOW_PHASE ?? '',
              step: stepName,
              key: `${stepName}#${execution}`,
              matrixIndex: options.matrixIndex,
              retry: attempt,
              nudgeCap: nudgeCap(stepContext.env),
              resumeAttemptId: resume === undefined ? undefined : hydrate?.attemptId,
            })
          : undefined;

      if (attempt > 0) {
        this.logger.warn(
          `    ${YELLOW}${STATUS_RETRY}${RESET} ${STEP_TIMEOUT_RETRY_PREFIX} "${stepName}" (attempt ${attempt + 1}/${maxTimeoutRetries + 1})`,
        );
      } else {
        this.logger.info(`    ${CYAN}${STATUS_RUN}${RESET}  ${stepName}`);
      }
      this.logger.info(
        `${COMMAND_LOG_INDENT}${DIM}${COMMAND_LOG_PROMPT}${command.split(COMMAND_LINE_BREAK)[0]}${command.includes(COMMAND_LINE_BREAK) ? ' ...' : ''}${RESET}`,
      );

      await checkStepEnvironment();
      if (run && (await this.hasStop(run))) {
        this.logger.info(`\n    ${YELLOW}${STATUS_INTERRUPTED}${RESET}  ${stepName} (${STATUS_STOP})`);
        throw new WorkflowInterruptedError({
          signal: TERMINATE_SIGNAL,
          cause: new Error(`Workflow stop requested before "${stepName}"`),
          context: this.createInterruptContext(stepName, command),
        });
      }

      const executionPromise = runWorkflowSpan(
        this.logger,
        'workflow.step.attempt',
        {
          'workflow.run.id': stepEnv.WORKFLOW_RUN_ID ?? '',
          'workflow.job.name': stepEnv.WORKFLOW_JOB_NAME ?? stepEnv.WORKFLOW_PHASE ?? '',
          'workflow.step.name': stepName,
          'workflow.step.attempt': attempt + 1,
        },
        (trace) =>
          this.startStepExecution({
            traceparent: trace?.traceparent,
            runId: run?.handle.runId ?? options.runId,
            command,
            inProcessOnly: inProcessOnly === true,
            custom,
            interactive,
            onExecutionStarted: options.onExecutionStarted,
            runConfig,
            secretEnv,
            stepEnv,
            stepName,
            jobEnvironment: this.definedEnv({ ...this.runtime.baseEnvironment, ...stepContext.env }),
            attempt: attempt + 1,
            outcome,
            template,
            identity: options.identity,
            allocation: options.allocation,
            matrixIndex: options.matrixIndex,
            resume,
            timeoutMs,
            workDir,
          }),
      );

      const executionResult = interactive
        ? await this.raceInteractiveCompletion(executionPromise, stepName, run, step['pause-policy'] ?? 'replay')
        : run
          ? await this.raceStopRequest(executionPromise, run, step['pause-policy'] ?? 'replay')
          : await executionPromise;

      if (executionResult.status === RESULT_STATUS_PAUSE_REQUESTED) {
        await this.logStepLifecycle('info', 'workflow.step.pause_requested', stepEnv, {
          'workflow.step.outcome': pausePolicy === 'replay' ? 'cancelled_for_pause' : 'protected_boundary',
          'workflow.step.pause_policy': pausePolicy,
        });
        await this.markPaused(run, stepName, pausePolicy, executionResult.survivors);
        await options.onExecutionStateChange?.('paused', stepName);
        Object.assign(stepContext.env, await this.waitForResume(run, stepName, stepContext.env.WORKFLOW_RUN_ID));
        await options.onExecutionStateChange?.('resumed', stepName);
        if (pausePolicy === 'protected') return true;
        await this.logStepLifecycle('info', 'workflow.step.replay', stepEnv, {
          'workflow.step.outcome': 'replay-current',
        });
        return this.executeStep(step, stepContext, options, report);
      }

      if (executionResult.status === RESULT_STATUS_WAITING) {
        this.logger.info(`\n    ${YELLOW}wait${RESET}  ${stepName} waits for the person's approval\n`);
        await this.logStepLifecycle('info', 'workflow.step.finished', stepEnv, {
          'workflow.step.duration_ms': Date.now() - stepStartedAt,
          'workflow.step.outcome': 'waiting',
        });
        // The attempt row is kept parked; its resume epoch is claimed once on wake.
        if (outcome && run)
          await run.registry.parkStepAttempt(outcome.attemptId, {
            sessionId: executionResult.sessionId,
            approvalIds: executionResult.approvalIds,
          });
        throw new WorkflowParkedError({
          steps: [
            {
              stepName,
              sessionId: executionResult.sessionId,
              approvalIds: executionResult.approvalIds,
              timeoutAttempt: attempt,
              ...(outcome ? { attemptId: outcome.attemptId } : {}),
            },
          ],
        });
      }

      if (executionResult.status === 'stop_requested') {
        this.logger.info(`\n    ${YELLOW}${STATUS_INTERRUPTED}${RESET}  ${stepName} (${STATUS_STOP})`);
        throw new WorkflowInterruptedError({
          signal: TERMINATE_SIGNAL,
          cause: new Error(`Workflow stop requested during "${stepName}"`),
          context: this.createInterruptContext(stepName, command),
        });
      }

      if (executionResult.status === 'signaled') {
        this.logger.info(`\n    ${YELLOW}${STATUS_INTERRUPTED}${RESET}  ${stepName}`);
        throw new WorkflowInterruptedError({
          signal: executionResult.signal,
          cause: new Error(`Step process ended with ${executionResult.signal}`),
          context: this.createInterruptContext(stepName, command),
        });
      }

      if (
        executionResult.status === 'completed' &&
        (executionResult.exitCode === INTERRUPT_EXIT_CODE || executionResult.exitCode === TERMINATE_EXIT_CODE)
      ) {
        const interruptSignal = executionResult.exitCode === INTERRUPT_EXIT_CODE ? INTERRUPT_SIGNAL : TERMINATE_SIGNAL;
        this.logger.info(`\n    ${YELLOW}${STATUS_INTERRUPTED}${RESET}  ${stepName}`);
        throw new WorkflowInterruptedError({
          signal: interruptSignal,
          cause: new Error(`Step process exited with ${executionResult.exitCode}`),
          context: this.createInterruptContext(stepName, command),
        });
      }

      if (executionResult.status === 'spawn_error') {
        fail(
          `${SPAWN_FAILURE_PREFIX} "${stepName}" in ${executionResult.error.context.workDir} (${this.formatSpawnError(
            executionResult.error,
          )})`,
        );
        if (shouldContinue) {
          await this.logStepLifecycle('warn', 'workflow.step.finished', stepEnv, {
            'workflow.step.duration_ms': Date.now() - stepStartedAt,
            'workflow.step.outcome': 'continued',
          });
          this.logger.warn(`    ${YELLOW}${STATUS_FAIL}${RESET}  ${stepName} ${CONTINUE_ON_ERROR_SUFFIX}\n`);
          return true;
        }
        this.logger.error(`    ${RED}${STATUS_FAIL}${RESET}  ${stepName}\n`);
        await this.logStepLifecycle('error', 'workflow.step.finished', stepEnv, {
          'workflow.step.duration_ms': Date.now() - stepStartedAt,
          'workflow.step.outcome': 'failed',
          'workflow.step.failure_reason': report.reason ?? '',
        });
        return false;
      }

      // Managed criteria/child completion is authoritative. A recorded outcome cannot
      // turn a timeout or failed guard into success or request a repair replay.
      if (
        executionResult.completionGuarded &&
        !(
          executionResult.status === 'completed' &&
          executionResult.exitCode === 0 &&
          executionResult.failure === undefined
        )
      ) {
        const reason =
          executionResult.status === 'timed_out'
            ? `${STEP_TIMEOUT_FAILURE_PREFIX} ${this.formatTimeoutMs(executionResult.timeoutMs)} "${stepName}"`
            : executionResult.status === 'completed'
              ? (executionResult.failure ?? 'Managed workflow completion failed.')
              : 'Managed workflow execution did not complete.';
        // A lead's own fail ends it through the guard: settle it and report that fail as the decided failure.
        const settled =
          executionResult.status === 'completed' && outcome && run
            ? await run.registry.settleStepAttempt(outcome.attemptId, {
                status: executionResult.status,
                exitCode: executionResult.exitCode,
              })
            : undefined;
        const decision = attemptDecision(settled);
        if (decision?.decision === 'fail') {
          fail(`step "${stepName}" failed: ${firstLine(decision.reason)}`);
          options.onDecision?.({ ...decision, step: stepName });
        } else fail(reason);
        return this.failStep(stepName, stepEnv, stepStartedAt, false, report);
      }
      // Settling first fences the attempt, so a late tool call cannot change what is routed.
      const settled =
        outcome && run
          ? await run.registry.settleStepAttempt(outcome.attemptId, {
              status: executionResult.status,
              ...('exitCode' in executionResult ? { exitCode: executionResult.exitCode } : {}),
            })
          : undefined;
      const decision = executionResult.completionGuarded ? undefined : attemptDecision(settled);
      if (decision) {
        if (decision.decision === 'complete') {
          const artifactProblem = artifactSnapshots
            ? await this.describeArtifactWarnings(stepEnv, artifactSnapshots)
            : undefined;
          if (!artifactProblem) {
            this.logger.info(
              `\n    ${GREEN}${STATUS_PASS}${RESET}  ${stepName}${decision.summary ? ` (${decision.summary})` : ''}\n`,
            );
            await this.logStepLifecycle('info', 'workflow.step.finished', stepEnv, {
              'workflow.step.duration_ms': Date.now() - stepStartedAt,
              'workflow.step.outcome': 'success',
            });
            return true;
          }
          fail(`step "${stepName}" ${artifactProblem}`);
        } else if (decision.decision === 'fix' && options.onDecision) {
          this.logger.warn(
            `\n    ${YELLOW}fix${RESET}   ${stepName} asks to restart from "${decision.restartFrom}": ${firstLine(decision.reason)}\n`,
          );
          options.onDecision({ ...decision, step: stepName });
          await this.logStepLifecycle('warn', 'workflow.step.finished', stepEnv, {
            'workflow.step.duration_ms': Date.now() - stepStartedAt,
            'workflow.step.outcome': 'fix',
          });
          return true;
        } else if (decision.decision === 'fail') {
          fail(`step "${stepName}" failed: ${firstLine(decision.reason)}`);
          if (!shouldContinue) options.onDecision?.({ ...decision, step: stepName });
        } else {
          fail(`step "${stepName}" asked for a fix, which only a job can route`);
        }
        return this.failStep(stepName, stepEnv, stepStartedAt, shouldContinue, report);
      }

      if (executionResult.status === 'timed_out') {
        fail(
          `${STEP_TIMEOUT_FAILURE_PREFIX} ${this.formatTimeoutMs(
            executionResult.timeoutMs,
          )} "${stepName}" (${command.split(COMMAND_LINE_BREAK)[0]})`,
        );

        if (attempt < maxTimeoutRetries) {
          continue;
        }

        if (shouldContinue) {
          await this.logStepLifecycle('warn', 'workflow.step.finished', stepEnv, {
            'workflow.step.duration_ms': Date.now() - stepStartedAt,
            'workflow.step.outcome': 'continued',
          });
          this.logger.warn(`    ${YELLOW}${STATUS_FAIL}${RESET}  ${stepName} ${CONTINUE_ON_ERROR_SUFFIX}\n`);
          return true;
        }
        this.logger.error(`    ${RED}${STATUS_FAIL}${RESET}  ${stepName}\n`);
        await this.logStepLifecycle('error', 'workflow.step.finished', stepEnv, {
          'workflow.step.duration_ms': Date.now() - stepStartedAt,
          'workflow.step.outcome': 'timed-out',
          'workflow.step.failure_reason': report.reason ?? '',
        });
        return false;
      }

      if (
        outcomePolicy?.required &&
        // Only a Po session the engine bound can reach the outcome tools; a shell ends on its exit code.
        settled?.sessionId !== undefined &&
        !executionResult.completionGuarded &&
        !(executionResult.status === 'completed' && executionResult.failure !== undefined)
      ) {
        fail(`step "${stepName}" ended without a workflow outcome (workflow.complete, workflow.fix or workflow.fail)`);
        return this.failStep(stepName, stepEnv, stepStartedAt, shouldContinue, report);
      }

      const restartFrom = step['restart-from'];
      if (
        restartFrom &&
        options.onDecision &&
        executionResult.status === 'completed' &&
        executionResult.exitCode !== 0
      ) {
        const tail = executionResult.outputTail?.trim();
        const ended = executionResult.failure
          ? `failed: ${executionResult.failure}`
          : `exited with code ${executionResult.exitCode}.`;
        const reason = `\`${command.split(COMMAND_LINE_BREAK)[0]}\` ${ended}${
          tail ? `\n\nLast output:\n\n\`\`\`\n${tail}\n\`\`\`` : ''
        }`;
        this.logger.warn(`\n    ${YELLOW}fix${RESET}   ${stepName} failed; restarting from "${restartFrom}"\n`);
        options.onDecision({ decision: 'fix', restartFrom, reason, step: stepName });
        await this.logStepLifecycle('warn', 'workflow.step.finished', stepEnv, {
          'workflow.step.duration_ms': Date.now() - stepStartedAt,
          'workflow.step.outcome': 'fix',
        });
        return true;
      }

      if (executionResult.status === 'completed' && executionResult.exitCode === 0) {
        // The host may have stopped past the gate's cap, so check artifacts
        // once the step ends.
        const artifactProblem = artifactSnapshots
          ? await this.describeArtifactWarnings(stepEnv, artifactSnapshots)
          : undefined;
        if (!artifactProblem) {
          this.logger.info(`\n    ${GREEN}${STATUS_PASS}${RESET}  ${stepName}\n`);
          await this.logStepLifecycle('info', 'workflow.step.finished', stepEnv, {
            'workflow.step.duration_ms': Date.now() - stepStartedAt,
            'workflow.step.outcome': 'success',
          });
          return true;
        }
        fail(`step "${stepName}" ${artifactProblem}`);
      }

      if (executionResult.status === 'completed' && executionResult.exitCode !== 0) {
        fail(
          executionResult.failure
            ? `step "${stepName}" failed: ${executionResult.failure}`
            : `${STEP_EXIT_FAILURE_PREFIX} "${stepName}" ${STEP_EXIT_FAILURE_MIDDLE} ${executionResult.exitCode} (${command.split(COMMAND_LINE_BREAK)[0]})`,
        );
      }

      if (shouldContinue) {
        await this.logStepLifecycle('warn', 'workflow.step.finished', stepEnv, {
          'workflow.step.duration_ms': Date.now() - stepStartedAt,
          'workflow.step.outcome': 'continued',
        });
        this.logger.warn(`    ${YELLOW}${STATUS_FAIL}${RESET}  ${stepName} ${CONTINUE_ON_ERROR_SUFFIX}\n`);
        return true;
      }

      this.logger.error(`    ${RED}${STATUS_FAIL}${RESET}  ${stepName}\n`);
      await this.logStepLifecycle('error', 'workflow.step.finished', stepEnv, {
        'workflow.step.duration_ms': Date.now() - stepStartedAt,
        'workflow.step.outcome': 'failed',
        'workflow.step.failure_reason': report.reason ?? '',
      });
      return false;
    }

    return false;
  }

  /**
   * Admit one step attempt in the store, or claim the resume of the parked one, and return
   * the binding its session records through. Identity comes from the engine, never the agent.
   */
  private async openStepOutcome(
    run: StepRunBinding,
    request: {
      job: string;
      step: string;
      key: string;
      matrixIndex: number | undefined;
      retry: number;
      restartTargets: string[];
      required: boolean;
      nudgeCap: number;
      resumeAttemptId: string | undefined;
    },
  ): Promise<StepOutcomeBinding> {
    const { registry, handle } = run;
    const stepRun = await registry.readStepRun(handle.runId);
    if (stepRun === undefined)
      throw new WorkflowAuthorizationError({
        message: 'The step belongs to a run this activation does not own.',
        context: { runId: handle.runId },
      });
    let attemptId: string;
    if (request.resumeAttemptId !== undefined) {
      const parked = await registry.readStepAttempt(request.resumeAttemptId);
      // A recovery runs as a new generation of the same run key, so the parked attempt may be the previous one's.
      const parkedRun = parked && (await registry.readStepRun(parked.runId));
      if (!parked || parkedRun?.runKey !== stepRun.runKey || parkedRun.workspace !== stepRun.workspace)
        throw new WorkflowExecutionError({
          message: `Step "${request.step}" has no parked attempt in this run.`,
          context: { step: request.step, attemptId: request.resumeAttemptId },
        });
      if (parked.state === 'parked') {
        if ((await registry.resumeStepAttempt(parked.attemptId, parked.resumeEpoch)) === undefined)
          throw new WorkflowExecutionError({
            message: `Step "${request.step}" was already resumed.`,
            context: { step: request.step, attemptId: parked.attemptId },
          });
      } else if (parked.state !== 'running') {
        throw new WorkflowExecutionError({
          message: `Step "${request.step}" cannot resume an attempt that is ${parked.state}.`,
          context: { step: request.step, attemptId: parked.attemptId, state: parked.state },
        });
      }
      attemptId = parked.attemptId;
    } else {
      const admitted = await registry.admitStepAttempt({
        runId: handle.runId,
        job: request.job,
        ...(request.matrixIndex === undefined ? {} : { matrixIndex: request.matrixIndex }),
        step: request.key,
        retry: request.retry,
        allowedRestartTargets: request.restartTargets,
      });
      if (admitted.status !== 'admitted')
        throw new WorkflowExecutionError({
          message: `Step "${request.step}" attempt is ${admitted.attempt.state}; it is not run again blindly.`,
          context: { step: request.step, state: admitted.attempt.state },
        });
      attemptId = admitted.attempt.attemptId;
    }
    return Object.freeze({
      attemptId,
      run: { runId: stepRun.runId, runKey: stepRun.runKey, workspace: stepRun.workspace },
      job: request.job,
      step: request.step,
      attempt: request.retry + 1,
      restartTargets: Object.freeze([...request.restartTargets]),
      required: request.required,
      nudgeCap: request.nudgeCap,
      bind: async (sessionId: string) => {
        await registry.bindStepSession(attemptId, sessionId);
      },
      read: () => registry.readStepAttempt(attemptId),
      record: async (sessionId: string, outcome: Parameters<StepOutcomeBinding['record']>[1]) => {
        const result = await registry.recordStepOutcome(attemptId, outcome, sessionId);
        if (result.status === 'refused')
          throw new WorkflowExecutionError({
            message: outcomeRefusal(result.reason),
            context: { attemptId, status: result.status, reason: result.reason },
          });
        if (result.status === 'conflict')
          throw new WorkflowExecutionError({
            message: outcomeRefusal('conflict'),
            context: { attemptId, status: result.status },
          });
        return result.attempt;
      },
      nudge: () => registry.nudgeStepAttempt(attemptId, request.nudgeCap),
      context: async () => (await registry.readStepRun(handle.runId))?.context ?? {},
    });
  }

  /** Report a failed step, which passes under continue-on-error. */
  private async failStep(
    stepName: string,
    stepEnv: Record<string, string | undefined>,
    stepStartedAt: number,
    shouldContinue: boolean | undefined,
    report: StepFailureReport,
  ): Promise<boolean> {
    if (shouldContinue) {
      await this.logStepLifecycle('warn', 'workflow.step.finished', stepEnv, {
        'workflow.step.duration_ms': Date.now() - stepStartedAt,
        'workflow.step.outcome': 'continued',
      });
      this.logger.warn(`    ${YELLOW}${STATUS_FAIL}${RESET}  ${stepName} ${CONTINUE_ON_ERROR_SUFFIX}\n`);
      return true;
    }
    this.logger.error(`    ${RED}${STATUS_FAIL}${RESET}  ${stepName}\n`);
    await this.logStepLifecycle('error', 'workflow.step.finished', stepEnv, {
      'workflow.step.duration_ms': Date.now() - stepStartedAt,
      'workflow.step.outcome': 'failed',
      'workflow.step.failure_reason': report.reason ?? '',
    });
    return false;
  }

  private async logStepLifecycle(
    level: 'info' | 'warn' | 'error',
    message: string,
    env: Record<string, string | undefined>,
    attributes: Record<string, string | number | boolean>,
  ): Promise<void> {
    await this.logger.event?.(level, message, {
      attributes: {
        'workflow.id': env.WORKFLOW_ID ?? '',
        'workflow.name': env.WORKFLOW_NAME ?? '',
        'workflow.workspace': env.WORKFLOW_WORKSPACE ?? '',
        'workflow.run.id': env.WORKFLOW_RUN_ID ?? '',
        'workflow.run.key': env.WORKFLOW_RUN_KEY ?? '',
        'workflow.phase': env.WORKFLOW_PHASE ?? 'job',
        'workflow.job.id': env.WORKFLOW_JOB_ID ?? '',
        'workflow.job.name': env.WORKFLOW_JOB_NAME ?? '',
        'workflow.step.name': env[WORKFLOW_STEP_NAME_ENV_KEY] ?? '',
        ...attributes,
      },
    });
  }

  /**
   * A shell predicate through the runtime's po/shell, never a native spawn: exit 0 runs the step, 1
   * skips it, anything else fails closed. A host without a shell refused the workflow at preflight.
   */
  private async evaluateStepCondition(
    expression: string,
    context: InterpolationContext,
    workDir: string,
    stepEnv: Record<string, string | undefined>,
    stepName: string,
    timeoutMs: number | null,
  ): Promise<{ run: boolean; error?: string }> {
    const command = this.parser.interpolate(expression, context).trim();
    if (!command) return { run: false, error: `empty condition for step "${stepName}"` };
    const env = { ...stepEnv };
    delete env[STATUS_FILE_ENV_KEY];
    // A condition sees what its step's process sees: the outcome policy's keys stay out of both.
    delete env[WORKFLOW_DECISION_INSTRUCTIONS_ENV];
    delete env[WORKFLOW_RESTART_TARGETS_ENV];
    const result = await requireShell(this.runtime).exec(
      command,
      {
        cwd: workDir,
        env: this.definedEnv(env),
        inheritEnv: false,
        // po/shell counts its timeout in seconds.
        timeout: Math.min(timeoutMs ?? 30_000, 30_000) / 1000,
      },
      this.runtime.ioContext,
    );
    if (this.interruptedSignal) {
      throw new WorkflowInterruptedError({
        signal: this.interruptedSignal,
        cause: new Error(`Workflow interrupted during condition for "${stepName}"`),
        context: this.createInterruptContext(stepName, command),
      });
    }
    if (result.ok && result.value.exitCode === 0) return { run: true };
    if (result.ok && result.value.exitCode === 1) {
      this.logger.info(`    ${DIM}${STATUS_SKIP}${RESET}  ${stepName} (condition is false)`);
      await this.logStepLifecycle('info', 'workflow.step.skipped', stepEnv, { 'workflow.step.outcome': 'skipped' });
      return { run: false };
    }
    const reason = result.ok ? `exit code ${result.value.exitCode}` : result.error.message;
    return { run: false, error: `condition for step "${stepName}" failed: ${reason}` };
  }

  /**
   * Resolve a run step's secrets for its child alone, or undefined when they
   * cannot be: this host has no resolver, the step is not a plain run, no
   * profile applies, or the resolver fails. The failure stays generic so no
   * value or alias detail reaches the log.
   */
  private async resolveStepSecrets(
    names: readonly string[],
    runConfig: RunConfig | undefined,
    hostedStep: boolean,
  ): Promise<Record<string, string> | undefined> {
    const profile = runConfig?.[RUN_CONFIG_PROFILE_KEY];
    if (this.resolveSecrets === undefined || hostedStep || typeof profile !== 'string' || profile === '') {
      return undefined;
    }
    try {
      return await this.resolveSecrets({ cwd: this.runtime.cwd, profile, names });
    } catch {
      this.logger.warn('Step secret resolution failed. The command will not run.');
      return undefined;
    }
  }

  /**
   * Spawn a child shell for the step command and normalize its termination
   * into a typed result.
   */
  private async executeCommand(
    command: string,
    workDir: string,
    stepEnv: Record<string, string | undefined>,
    stepName: string,
    interactive: boolean,
    timeoutMs: number | null,
    secretEnv?: Readonly<Record<string, string>>,
  ): Promise<StepExecutionResult> {
    const redact = secretEnv === undefined ? undefined : secretRedactor(Object.values(secretEnv));
    if (interactive) {
      this.logger.info(`    ${DIM}${INTERACTIVE_OUTPUT_NOTICE}${RESET}`);
    }

    const captureTerminalState = this.captureTerminalState.bind(this);
    const cleanupInteractiveProcessTree = this.cleanupInteractiveProcessTree.bind(this);
    const restoreTerminalState = this.restoreTerminalState.bind(this);
    const cleanupProcessGroup = this.cleanupProcessGroup.bind(this);
    return runWorkflowBoundary(
      this.resolvedInvocation(),
      'step.execute_command',
      Effect.scoped(
        Effect.gen({ self: this }, function* () {
          const done = yield* Deferred.make<StepExecutionResult>();
          const terminalState = interactive ? captureTerminalState() : null;
          // Interactive steps inherit all stdio so the child process gets a real
          // TTY — required for TUI tools like Claude Code that detect isTTY to
          // render their interactive UI. The trade-off is that stdout/stderr are
          // null (not piped), so output goes directly to the terminal instead of
          // through this.logger. Step lifecycle events (run/pass/fail/timeout)
          // are still logged normally by the caller.
          //
          // Interactive steps are NOT detached (detached: false) because
          // detaching moves the child into a separate process group, which
          // breaks terminal job control for TTY-attached programs. On
          // timeout/interrupt, killActiveStep falls back to child.kill(signal)
          // which sends SIGTERM to the shell. Descendant ownership is sampled
          // while the step runs so cleanup retains children that re-parent before
          // the interactive shell receives that signal.
          const child = interactive
            ? this.runtime.workflowHost.spawn(command, [], {
                stdio: [STDIO_INHERIT, STDIO_INHERIT, STDIO_INHERIT],
                cwd: workDir,
                detached: false,
                env: { ...stepEnv, [FORCE_COLOR_KEY]: FORCE_COLOR_VALUE },
                shell: this.runtime.workflowHost.shellPath,
              })
            : this.runtime.workflowHost.spawn(command, [], {
                // Non-interactive steps inherit stdin so a CLI run can still prompt.
                // Embedded, that stdin is the host's keyboard: a `pre:`/`post:` shell
                // step would sit there silently eating the user's keystrokes.
                stdio: [this.ownsTerminal ? STDIO_INHERIT : STDIO_IGNORE, STDIO_PIPE, STDIO_PIPE],
                cwd: workDir,
                detached: this.runtime.workflowHost.platform !== PLATFORM_WINDOWS,
                env: { ...stepEnv, ...secretEnv, [FORCE_COLOR_KEY]: FORCE_COLOR_VALUE },
                shell: this.runtime.workflowHost.shellPath,
              });

          this.activeStep = {
            command,
            interactive,
            lastSignaledProcessIds: [],
            process: child,
            processGroupId:
              this.runtime.workflowHost.platform !== PLATFORM_WINDOWS && !interactive && typeof child.pid === 'number'
                ? child.pid
                : null,
            rootProcessId: typeof child.pid === 'number' ? child.pid : null,
            stepName,
            trackedProcessGroupIds: [],
            trackedProcessIds: [],
          };

          let ownershipFiber: Fiber.Fiber<void, never> | null = null;
          if (interactive) {
            this.captureInteractiveProcessOwnership(child);
            ownershipFiber = yield* Effect.forkScoped(
              Effect.repeat(
                Effect.sync(() => this.captureInteractiveProcessOwnership(child)),
                Schedule.spaced(INTERACTIVE_PROCESS_TRACK_INTERVAL_MS),
              ).pipe(Effect.asVoid),
            );
          }

          let timeoutFiber: Fiber.Fiber<void, never> | null = null;
          let timedOut = false;
          let settled = false;
          const settle = async (result: StepExecutionResult) => {
            if (settled) {
              return;
            }

            settled = true;
            // Only tear down / clear the active step if it is still THIS invocation's
            // child. A stop or pause race may settle before an unkillable child exits.
            // By the time that stale child finally emits its
            // exit event a later step may already own `activeStep`, and reaping it
            // here would terminate the wrong process tree.
            const ownsActiveStep = this.activeStep?.process === child;
            if (interactive) {
              if (ownsActiveStep) {
                this.captureInteractiveProcessOwnership(child);
                await cleanupInteractiveProcessTree(TERMINATE_SIGNAL);
              }
              restoreTerminalState(terminalState);
            }
            if (ownsActiveStep) {
              this.activeStep = null;
            }
            Deferred.doneUnsafe(done, Exit.succeed(result));
          };

          if (timeoutMs !== null) {
            timeoutFiber = yield* Effect.forkScoped(
              Effect.sleep(timeoutMs).pipe(
                Effect.andThen(
                  Effect.gen({ self: this }, function* () {
                    timedOut = true;
                    const terminateRequested = this.killActiveStep(TERMINATE_SIGNAL);
                    if (terminateRequested) {
                      yield* Effect.sleep(FORCE_KILL_GRACE_PERIOD_MS);
                      if (!settled) {
                        this.logger.warn(
                          `    ${YELLOW}${STATUS_WARN}${RESET}  ${stepName} ${STEP_TIMEOUT_FORCE_KILL_SUFFIX}`,
                        );
                        this.killActiveStep(TERMINATE_FORCE_KILL_SIGNAL);
                      }
                      return;
                    }
                    yield* workflowPromise(() => settle({ status: 'timed_out', timeoutMs }));
                  }),
                ),
                Effect.ignore,
              ),
            );
          }

          // The end of the output becomes the reason when a failing
          // `restart-from` step turns into a fix request.
          const outputTail: string[] = [];
          const keep = (line: string) => {
            outputTail.push(line);
            if (outputTail.length > OUTPUT_TAIL_LINES) outputTail.shift();
          };

          const lineReader = (emit: (line: string) => void) => {
            let pending = '';
            const show = (line: string) => {
              if (!line) return;
              const shown = redact === undefined ? line : redact(line);
              keep(shown);
              emit(shown);
            };
            return {
              push: (data: Uint8Array | string) => {
                const lines = (
                  pending +
                  (typeof data === 'string'
                    ? data
                    : new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(data))
                ).split('\n');
                // Redacting holds a partial line back, so a value split across chunks is still found.
                pending = redact === undefined ? '' : (lines.pop() ?? '');
                for (const line of lines) show(line);
              },
              flush: () => {
                show(pending);
                pending = '';
              },
            };
          };
          const stdout = lineReader((line) => this.logger.info(line));
          const stderr = lineReader((line) => this.logger.error(line));
          child.stdout?.on('data', stdout.push);
          child.stderr?.on('data', stderr.push);

          child.on('error', (error) => {
            void settle({
              status: 'spawn_error',
              error: new WorkflowStepSpawnError({
                context: {
                  commandPreview: command.split(COMMAND_LINE_BREAK)[0],
                  source: STEP_RUNNER_EXECUTE_SOURCE,
                  stepName,
                  workDir,
                },
                cause: error,
              }),
            });
          });

          child.on('exit', async (code, signal) => {
            // Kill the process group to clean up any orphaned background processes
            // (e.g. http servers spawned by claude during manual testing)
            if (!interactive) {
              await cleanupProcessGroup();
            }
            // The exit event can come before the last output is read, and that
            // output is what the step's log and a restart-from reason report.
            await runWorkflowBoundary(this.resolvedInvocation(), 'step.output_drain', outputDrainedEffect(child));
            stdout.flush();
            stderr.flush();

            if (timedOut && timeoutMs !== null) {
              void settle({ status: 'timed_out', timeoutMs });
              return;
            }

            if (signal === INTERRUPT_SIGNAL) {
              void settle({ status: 'signaled', signal: INTERRUPT_SIGNAL });
              return;
            }

            if (signal === TERMINATE_SIGNAL) {
              void settle({ status: 'signaled', signal: TERMINATE_SIGNAL });
              return;
            }

            // A hangup is a termination like the two above. Falling through would
            // report the killed step as completed with an unknown exit code, and
            // the run would carry on as if nothing had gone wrong.
            if (signal === HANGUP_SIGNAL) {
              void settle({ status: 'signaled', signal: HANGUP_SIGNAL });
              return;
            }

            void settle({
              status: 'completed',
              exitCode: code ?? UNKNOWN_EXIT_CODE,
              ...(outputTail.length === 0 ? {} : { outputTail: outputTail.join(COMMAND_LINE_BREAK) }),
            });
          });
          const outcome = yield* Deferred.await(done);
          if (timeoutFiber) yield* Fiber.interrupt(timeoutFiber);
          if (ownershipFiber) yield* Fiber.interrupt(ownershipFiber);
          return outcome;
        }),
      ),
    );
  }

  /**
   * Start a step through the host executor when it offers one, else spawn it.
   */
  private startStepExecution(request: {
    traceparent?: string;
    runId?: string;
    identity?: StepRunOptions['identity'];
    allocation?: StepRunOptions['allocation'];
    matrixIndex?: number;
    resume: { sessionId: string } | undefined;
    command: string;
    custom: ResolvedCustomRun | undefined;
    inProcessOnly: boolean;
    interactive: boolean;
    onExecutionStarted: StepRunOptions['onExecutionStarted'];
    runConfig: RunConfig | undefined;
    /** Set when the step declares `secrets`: only a direct spawn receives them. */
    secretEnv: Record<string, string> | undefined;
    stepEnv: Record<string, string | undefined>;
    stepName: string;
    jobEnvironment: Readonly<Record<string, string>>;
    attempt: number;
    /** The store attempt a Po session records its outcome through. */
    outcome?: StepOutcomeBinding;
    template: StepCommandTemplate | undefined;
    timeoutMs: number | null;
    workDir: string;
  }): Promise<StepExecutionResult> {
    const { command, custom, inProcessOnly, interactive, stepEnv, stepName, template, timeoutMs, workDir } = request;
    const executor = this.stepExecutor;
    const base = {
      traceparent: request.traceparent,
      ...(request.runId === undefined ? {} : { runId: request.runId }),
      ...(request.identity === undefined ? {} : { identity: request.identity }),
      ...(request.allocation === undefined ? {} : { allocation: request.allocation }),
      ...(request.matrixIndex === undefined ? {} : { matrixIndex: request.matrixIndex }),
      cwd: workDir,
      env: this.definedEnv({ ...stepEnv, [FORCE_COLOR_KEY]: FORCE_COLOR_VALUE }),
      stepName,
      jobEnvironment: request.jobEnvironment,
      attempt: request.attempt,
      ...(request.outcome === undefined ? {} : { outcome: request.outcome }),
      timeoutMs,
      ...(request.resume === undefined ? {} : { resume: request.resume }),
      ...(request.runConfig ? { runConfig: request.runConfig } : {}),
    };
    if (request.secretEnv !== undefined) {
      // Only an explicitly script-only executor may admit these; never an agent session or pane.
      const executeScript = executor?.script?.bind(executor);
      if (executeScript)
        return this.executeExternal(
          () => executeScript({ ...base, command, interactive: false, secretEnvironment: request.secretEnv! }),
          stepName,
          workDir,
          command,
          timeoutMs,
          request.onExecutionStarted,
        );
      return this.executeCommand(command, workDir, stepEnv, stepName, false, timeoutMs, request.secretEnv);
    }
    if (request.identity && interactive && !template?.inProcess)
      throw new WorkflowConfigurationError({ message: 'Allocated agent execution requires an in-process command.' });
    const executeCustom = executor?.custom?.bind(executor);
    if (request.identity && custom && !executeCustom)
      throw new WorkflowConfigurationError({ message: 'Allocated customRun requires a managed executor.' });
    if (custom && executeCustom) {
      return this.executeExternal(
        () => executeCustom.call(executor, { ...base, customRun: custom }),
        stepName,
        workDir,
        command,
        timeoutMs,
        request.onExecutionStarted,
      );
    }

    const executeCommand = executor?.command?.bind(executor);
    if (inProcessOnly || (request.identity !== undefined && template?.inProcess === true)) {
      // No shell form exists to fall back on, so only an in-process run passes.
      const notInProcess = () =>
        Promise.resolve<StepExecutionResult>({
          status: RESULT_STATUS_COMPLETED,
          exitCode: UNKNOWN_EXIT_CODE,
          failure: `command "${template?.name}" ${IN_PROCESS_ONLY_UNSUPPORTED_MESSAGE}`,
        });
      if (!executeCommand) return notInProcess();
      return this.executeExternal(
        () => executeCommand.call(executor, { ...base, interactive, ...(template === undefined ? {} : { template }) }),
        stepName,
        workDir,
        command,
        timeoutMs,
        request.onExecutionStarted,
        notInProcess,
      );
    }

    const executionCommand = interactive ? this.withInteractiveTerminalTitle(command, stepEnv) : command;
    const spawnHere = () =>
      interactive
        ? this.withTerminal(() =>
            this.interruptedSignal
              ? Promise.resolve<StepExecutionResult>({ status: RESULT_STATUS_SIGNALED, signal: this.interruptedSignal })
              : this.executeCommand(executionCommand, workDir, stepEnv, stepName, interactive, timeoutMs),
          )
        : this.executeCommand(executionCommand, workDir, stepEnv, stepName, interactive, timeoutMs);
    if (!executeCommand) {
      return spawnHere();
    }
    return this.executeExternal(
      () =>
        executeCommand.call(executor, {
          ...base,
          command: executionCommand,
          interactive,
          ...(template === undefined ? {} : { template }),
        }),
      stepName,
      workDir,
      command,
      timeoutMs,
      request.onExecutionStarted,
      spawnHere,
    );
  }

  /**
   * Run with the terminal to itself. An interactive step the engine spawns
   * inherits the terminal, so parallel ones take turns instead of fighting
   * over one keyboard; a host places its steps in panes of their own.
   */
  private withTerminal<T>(run: () => Promise<T>): Promise<T> {
    return runWorkflowBoundary(
      this.resolvedInvocation(),
      'step.terminal_lock',
      this.terminalSemaphore.withPermit(workflowPromise(run)),
    );
  }

  /**
   * Await a host-owned execution and normalize it like a child process.
   *
   * The engine keeps ownership of the timeout; stop and pause
   * completion reach the execution through `killActiveStep`, which calls its
   * `stop`. A stopped execution reads as signalled so shutdown still interrupts
   * the workflow, while the completion races report their own outcome.
   */
  private async executeExternal(
    start: () => Promise<StepExecution | undefined>,
    stepName: string,
    workDir: string,
    command: string,
    timeoutMs: number | null,
    onExecutionStarted: StepRunOptions['onExecutionStarted'],
    declined?: () => Promise<StepExecutionResult>,
  ): Promise<StepExecutionResult> {
    let execution: StepExecution | undefined;
    try {
      execution = await start();
    } catch (error) {
      return {
        status: RESULT_STATUS_SPAWN_ERROR,
        error: new WorkflowStepSpawnError({
          context: {
            commandPreview: command.split(COMMAND_LINE_BREAK)[0],
            source: STEP_RUNNER_EXECUTE_SOURCE,
            stepName,
            workDir,
          },
          cause: error,
        }),
      };
    }

    if (!execution) {
      if (declined) return declined();
      return {
        status: RESULT_STATUS_SPAWN_ERROR,
        error: new WorkflowStepSpawnError({
          context: {
            commandPreview: command.split(COMMAND_LINE_BREAK)[0],
            source: STEP_RUNNER_EXECUTE_SOURCE,
            stepName,
            workDir,
          },
        }),
      };
    }

    const active: ActiveExternalExecution = { execution, stepName, stopSignal: null };
    this.activeExternal = active;
    return runWorkflowBoundary(
      this.resolvedInvocation(),
      'step.execute_external',
      Effect.scoped(
        Effect.gen({ self: this }, function* () {
          let timedOut = false;
          const timeoutFiber =
            timeoutMs === null
              ? null
              : yield* Effect.forkScoped(
                  Effect.sleep(timeoutMs).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        timedOut = true;
                        this.stopExternal(active, TERMINATE_SIGNAL);
                      }),
                    ),
                  ),
                );
          return yield* Effect.ensuring(
            Effect.gen({ self: this }, function* () {
              if (execution.ref) {
                this.logger.info(`    ${DIM}${execution.ref.kind}${RESET}  ${execution.ref.label ?? execution.ref.id}`);
                if (onExecutionStarted) {
                  yield* workflowPromise(() => Promise.resolve(onExecutionStarted(execution.ref!)));
                }
              }
              const outcome = yield* workflowPromise(() =>
                execution.completion.catch((error: unknown) => ({
                  error: error instanceof Error ? error : new Error(String(error)),
                })),
              );
              const guarded = execution.completionGuarded ? { completionGuarded: true } : {};
              if (timedOut && timeoutMs !== null) return { status: RESULT_STATUS_TIMED_OUT, timeoutMs, ...guarded };
              if (active.stopSignal) return { status: RESULT_STATUS_SIGNALED, signal: active.stopSignal, ...guarded };
              if ('waiting' in outcome) return { status: RESULT_STATUS_WAITING, ...outcome.waiting, ...guarded };
              if ('error' in outcome) {
                return {
                  status: RESULT_STATUS_COMPLETED,
                  exitCode: UNKNOWN_EXIT_CODE,
                  failure: outcome.error.message,
                  ...guarded,
                };
              }
              return {
                status: RESULT_STATUS_COMPLETED,
                ...guarded,
                exitCode: outcome.exitCode,
                ...(outcome.outputTail === undefined ? {} : { outputTail: outcome.outputTail }),
              };
            }),
            Effect.gen({ self: this }, function* () {
              if (timeoutFiber) yield* Fiber.interrupt(timeoutFiber);
              if (this.activeExternal === active) this.activeExternal = null;
            }),
          );
        }),
      ),
    );
  }

  /** Ask a host execution to end, once. A failed request is reported, not thrown. */
  private stopExternal(active: ActiveExternalExecution, signal: WorkflowSignal): void {
    if (active.stopSignal) return;
    active.stopSignal = signal;
    void active.execution.stop().catch((error: unknown) => {
      this.logger.warn(
        `    ${YELLOW}${STATUS_WARN}${RESET}  ${FAILED_TO_SIGNAL_MESSAGE} ${active.stepName} (${error instanceof Error ? error.message : String(error)})`,
      );
    });
  }

  private definedEnv(env: Record<string, string | undefined>): Record<string, string> {
    const defined: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined) defined[key] = value;
    }
    return defined;
  }

  /**
   * Why the step's own artifacts fail it, or undefined when all were updated.
   * The job's outputs it was reminded of are the job's to check once it ends,
   * since a later step may still write them.
   */
  private async describeArtifactWarnings(
    stepEnv: Record<string, string | undefined>,
    snapshots: StepArtifactSnapshot[],
  ): Promise<string | undefined> {
    const runDir = stepEnv[WORKFLOW_RUN_DIR_ENV_KEY];
    if (!runDir) return undefined;
    const own = snapshots.filter((snapshot) => snapshot.job === undefined);
    if (own.length === 0) return undefined;
    const warnings = await this.runDirectoryService.findStepArtifactWarnings(runDir, own);
    if (warnings.length === 0) return undefined;
    return `did not update its declared artifacts: ${warnings.map((warning) => `${warning.path} (${warning.status})`).join(', ')}`;
  }

  /**
   * Build interruption metadata for downstream workflow error handling.
   */
  private createInterruptContext(stepName: string, command: string): WorkflowInterruptContext {
    return {
      phase: STEP_EXECUTION_PHASE,
      stepName,
      commandPreview: command.split(COMMAND_LINE_BREAK)[0],
      source: STEP_RUNNER_SOURCE,
    };
  }

  /**
   * Render a safe summary of the spawn failure cause for operator logs.
   */
  private formatSpawnError(error: WorkflowStepSpawnError): string {
    const cause = error.cause;
    if (!(cause instanceof Error)) {
      return SPAWN_ERROR_FALLBACK_HINT;
    }

    // A host executor that could not start the step says why in its message; an
    // OS spawn failure says it in its code.
    if (!('code' in cause) || typeof cause.code !== 'string') return cause.message || SPAWN_ERROR_FALLBACK_HINT;
    const causePath = 'path' in cause && typeof cause.path === 'string' ? ` at ${cause.path}` : '';
    return `${cause.code}${causePath}; ${SPAWN_ERROR_RECOVERY_HINT}`;
  }

  /** Only launch/default subagent preferences affect customRun, never runner-name overrides. */
  private customRunChoiceConfig(runConfig: RunConfig | undefined): RunConfig | undefined {
    const selection = this.commandSelection;
    const settings = choiceSettings(selection.choices?.[selection.choice ?? DEFAULT_CHOICE]);
    const { subagentModel, subagentThinking } = settings;
    if (subagentModel === undefined && subagentThinking === undefined) return runConfig;
    return {
      ...runConfig,
      ...(subagentModel === undefined ? {} : { subagentModel }),
      ...(subagentThinking === undefined ? {} : { subagentThinking }),
    };
  }

  private resolveStepCommand(step: Step, context: InterpolationContext, runner?: string): ResolvedStepCommand | null {
    if (Array.isArray(step.interactiveRun)) {
      return this.resolveTemplateCommand(step, step.interactiveRun, context, runner);
    }
    const customRun = step[CUSTOM_RUN_KEY];
    // A command mapped to the selected runner is that runner's own way to run the
    // step, so it beats customRun, unless customRun names the runner too: the
    // command is then the runner's terminal fallback for a host with no executor.
    const runnerCommand = runner !== undefined && this.collectMappedRunnerKeys(step).includes(runner);
    const entry = customRun ? customRunEntry(customRun, runner) : undefined;
    if (entry && this.stepExecutor?.custom && (!runnerCommand || customRunNames(customRun, runner))) {
      const runConfig = this.customRunChoiceConfig(
        entry.runConfig ? { ...step.runConfig, ...entry.runConfig } : step.runConfig,
      );
      const entryContext: InterpolationContext = runConfig ? { ...context, runConfig } : context;
      const prompt = this.parser.interpolate(entry.prompt, entryContext);
      const systemPrompt =
        entry.systemPrompt === undefined ? undefined : this.parser.interpolate(entry.systemPrompt, entryContext);
      return {
        command: `${CUSTOM_RUN_KEY}: ${prompt.split(COMMAND_LINE_BREAK)[0]}`,
        custom: { prompt, ...(systemPrompt === undefined ? {} : { systemPrompt }) },
        ...(runConfig === undefined ? {} : { runConfig }),
        interactive: false,
      };
    }

    const interactiveRun = legacyCommand(step[INTERACTIVE_RUN_KEY]);
    const hasInteractiveRun = interactiveRun != null;
    const primary = hasInteractiveRun
      ? { command: interactiveRun, interactive: true }
      : { command: step[RUN_KEY], interactive: false };
    const secondary = hasInteractiveRun
      ? { command: step[RUN_KEY], interactive: false }
      : { command: interactiveRun, interactive: true };

    const exactPrimary = this.resolveExactAgentCommand(primary.command, context, runner);
    if (exactPrimary) {
      return { ...exactPrimary, interactive: primary.interactive };
    }

    const exactSecondary = this.resolveExactAgentCommand(secondary.command, context, runner);
    if (exactSecondary) {
      return { ...exactSecondary, interactive: secondary.interactive };
    }

    // A customRun step's commands are its fallback on a host without an executor,
    // so a runner they do not name, such as a named custom runner, is not missing.
    const missingRunner = customRun ? null : this.resolveMissingExplicitRunner(step, runner);
    if (missingRunner) {
      return { command: '', interactive: false, missingRunner };
    }

    const stringPrimary = this.resolveStringCommand(primary.command, context);
    if (stringPrimary) {
      return { command: stringPrimary, interactive: primary.interactive };
    }

    const stringSecondary = this.resolveStringCommand(secondary.command, context);
    if (stringSecondary) {
      return { command: stringSecondary, interactive: secondary.interactive };
    }

    const firstPrimary = this.resolveFirstMappedCommand(primary.command, context);
    if (firstPrimary) {
      return { command: firstPrimary, interactive: primary.interactive };
    }

    const firstSecondary = this.resolveFirstMappedCommand(secondary.command, context);
    if (firstSecondary) {
      return { command: firstSecondary, interactive: secondary.interactive };
    }

    return null;
  }

  /**
   * Render a templated interactiveRun for the selected command and choice.
   *
   * The command is the launch's `--command`, else `--runner` when the step
   * offers a command of that name, else the step's first. The choice is the
   * entry's, else the step's, else the launch's `--choice`, else `default`.
   * Its step/subagent settings, with the command's own override, lay over the
   * step's runConfig; the result feeds both the template and host executors.
   */
  private resolveTemplateCommand(
    step: Step,
    offered: CommandRef[],
    context: InterpolationContext,
    runner: string | undefined,
  ): ResolvedStepCommand {
    const selection = this.commandSelection;
    const failed = (templateError: string): ResolvedStepCommand => ({ command: '', interactive: true, templateError });
    const selected = resolveStepCommand({
      offered,
      commands: selection.commands,
      requestedCommand: selection.command,
      requestedRunner: offered.some((ref) => ref.command === runner) ? runner : undefined,
      preferInProcess: this.runtime.workflowHost.platform === 'edge' || this.runtime.shell === undefined,
    });
    if ('error' in selected)
      return failed(
        selection.command !== undefined && !offered.some((entry) => entry.command === selection.command)
          ? 'command "' + selection.command + '" is not offered by this step'
          : selected.error,
      );
    const { entry, declared } = selected;
    const { choiceName, choice } = resolveWorkflowChoice({
      entryChoice: entry.choice,
      stepChoice: step.choice,
      launchChoice: selection.choice,
      choices: selection.choices,
    });
    const { runConfig } = resolveEffectiveRunConfig({
      stepRunConfig: step.runConfig,
      entryRunConfig: entry.runConfig,
      choiceRunConfig: choiceSettings(choice, entry.command),
      profile: selection.profile,
      implicitStepPreset: commandTemplateOf(declared).inProcess
        ? this.runtime.workflowHost.implicitStepPreset
        : undefined,
    });
    const promptContext: InterpolationContext = { ...context, runConfig };
    const promptSource = entry.prompt ?? step.prompt ?? '';
    const prompt = this.parser.interpolate(promptSource, promptContext);
    const systemPromptSource = entry.systemPrompt ?? step.systemPrompt;
    const { run, inProcess } = commandTemplateOf(declared);
    const systemPrompt =
      [
        systemPromptSource === undefined ? undefined : this.parser.interpolate(systemPromptSource, promptContext),
        // Only a Po session can reach the native outcome tools; a shell command ends on its exit code.
        inProcess ? context.env[WORKFLOW_DECISION_INSTRUCTIONS_ENV] : undefined,
      ]
        .filter((part): part is string => part !== undefined && part.length > 0)
        .join('\n\n') || undefined;

    // A command with no system-prompt flag still has to carry its instructions, so they lead its prompt instead.
    const passesSystemPrompt = run !== undefined && this.parser.templateUsesSystemPrompt(run);
    const values: Record<string, unknown> = {
      ...runConfig,
      command: entry.command,
      prompt: systemPrompt === undefined || passesSystemPrompt ? prompt : `${systemPrompt}\n\n${prompt}`,
      ...(choiceName === undefined ? {} : { choice: choiceName }),
      ...(systemPrompt === undefined || !passesSystemPrompt ? {} : { systemPrompt }),
    };
    // A command with no shell form is only a label here; a host runs it in-process.
    let command = `${entry.command}: ${prompt.split(COMMAND_LINE_BREAK)[0]}`;
    if (run !== undefined) {
      try {
        command = this.parser.renderCommandTemplate(run, values);
      } catch (error) {
        return failed(
          `command "${entry.command}" did not render: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return {
      agentKey: entry.command,
      command,
      ...(run === undefined ? { inProcessOnly: true } : {}),
      interactive: true,
      runConfig,
      template: {
        name: entry.command,
        inProcess,
        prompt,
        reads: [
          ...new Set(
            offered.flatMap((candidate) => {
              const offeredTemplate = selection.commands?.[candidate.command];
              const offeredRun = offeredTemplate === undefined ? undefined : commandTemplateOf(offeredTemplate).run;
              return offeredRun === undefined ? [] : this.parser.templateVariables(offeredRun);
            }),
          ),
        ],
        ...(choiceName === undefined ? {} : { choice: choiceName }),
        ...(systemPrompt === undefined ? {} : { systemPrompt }),
      },
    };
  }

  private resolveExactAgentCommand(
    command: StepCommand | undefined,
    context: InterpolationContext,
    runner?: string,
  ): ResolvedStepCommand | null {
    if (!runner || !command || typeof command === 'string') {
      return null;
    }
    const exactCommand = command[runner];
    return exactCommand
      ? {
          agentKey: runner,
          command: this.parser.interpolate(exactCommand, context),
          interactive: false,
        }
      : null;
  }

  private resolveStringCommand(command: StepCommand | undefined, context: InterpolationContext): string | null {
    if (!command || typeof command !== 'string') {
      return null;
    }
    return this.parser.interpolate(command, context);
  }

  private resolveFirstMappedCommand(command: StepCommand | undefined, context: InterpolationContext): string | null {
    if (!command || typeof command === 'string') {
      return null;
    }
    const [firstCommand] = Object.values(command);
    return firstCommand ? this.parser.interpolate(firstCommand, context) : null;
  }

  private resolveMissingExplicitRunner(
    step: Step,
    runner: string | undefined,
  ): { availableKeys: string[]; runner: string } | null {
    if (!runner) {
      return null;
    }

    const availableKeys = this.collectMappedRunnerKeys(step);
    if (availableKeys.length === 0) {
      return null;
    }

    return availableKeys.includes(runner) ? null : { availableKeys, runner };
  }

  private collectMappedRunnerKeys(step: Step): string[] {
    const keys = new Set<string>();
    for (const command of [legacyCommand(step[INTERACTIVE_RUN_KEY]), step[RUN_KEY]]) {
      if (command && typeof command !== 'string') {
        for (const key of Object.keys(command)) {
          keys.add(key);
        }
      }
    }
    return [...keys];
  }

  private resolveRunner(options: StepRunOptions): string | undefined {
    return options.runner;
  }

  private formatStepDisplay(jobName: string | undefined, stepName: string): string {
    return jobName ? `${jobName} > ${stepName}` : stepName;
  }

  private withInteractiveTerminalTitle(command: string, stepEnv: Record<string, string | undefined>): string {
    const stepDisplay =
      stepEnv[WORKFLOW_STEP_DISPLAY_ENV_KEY] ?? command.split(COMMAND_LINE_BREAK)[0] ?? DEFAULT_STEP_NAME;
    const title = `${WORKFLOW_TERMINAL_TITLE}: ${stepDisplay}`;
    const setTitleCommand = `[ -t 1 ] && printf '\\033]0;%s\\007' ${this.escapeShellArg(title)}`;
    const resetTitleCommand = `[ -t 1 ] && printf '\\033]0;%s\\007' ${this.escapeShellArg(WORKFLOW_TERMINAL_TITLE)}`;
    return `trap ${this.escapeShellArg(resetTitleCommand)} EXIT${COMMAND_LINE_BREAK}${setTitleCommand}${COMMAND_LINE_BREAK}${command}`;
  }

  private escapeShellArg(value: string): string {
    return `'${value.replace(/'/g, "'\\''")}'`;
  }

  /**
   * Resolve the per-step timeout from workflow YAML into milliseconds.
   */
  private resolveTimeoutMs(step: Step, stepName: string): number | null {
    const timeoutMinutes = step[STEP_TIMEOUT_MINUTES_KEY];
    if (timeoutMinutes === undefined) {
      return null;
    }

    try {
      const parsedTimeoutMinutes = S.decodeUnknownSync(StepTimeoutMinutesSchema)(timeoutMinutes);
      return Math.ceil(parsedTimeoutMinutes * MINUTE_IN_MS);
    } catch (error) {
      throw new WorkflowStepTimeoutConfigError({
        context: {
          stepName,
          configKey: STEP_TIMEOUT_MINUTES_KEY,
          timeoutValue: timeoutMinutes,
        },
        cause: error,
      });
    }
  }

  /**
   * Resolve the per-step timeout retry count from workflow YAML.
   */
  private resolveTimeoutRetries(step: Step, stepName: string): number {
    const rawValue = step[STEP_TIMEOUT_RETRIES_KEY];
    try {
      return S.decodeUnknownSync(StepTimeoutRetriesSchema)(rawValue);
    } catch (error) {
      throw new WorkflowStepTimeoutConfigError({
        context: {
          stepName,
          configKey: STEP_TIMEOUT_RETRIES_KEY,
          timeoutValue: rawValue,
        },
        cause: error,
      });
    }
  }

  /**
   * Format timeout durations for operator-facing logs.
   */
  private formatTimeoutMs(timeoutMs: number): string {
    return timeoutMs % MINUTE_IN_MS === 0
      ? `${timeoutMs / MINUTE_IN_MS} ${TIMEOUT_UNIT_MINUTES}`
      : `${timeoutMs}${TIMEOUT_UNIT_MILLISECONDS}`;
  }

  /**
   * Send SIGTERM to the active step's process group to clean up orphaned
   * background processes (e.g. http servers spawned during manual testing).
   * Silently ignores ESRCH when the group has already exited.
   */
  private async cleanupProcessGroup(): Promise<void> {
    const processGroupId = this.activeStep?.processGroupId;
    const stepName = this.activeStep?.stepName;
    if (processGroupId === null || processGroupId === undefined || !stepName) {
      return;
    }
    try {
      this.runtime.workflowHost.signal(-processGroupId, TERMINATE_SIGNAL);
    } catch (error) {
      const errorCode = errnoCode(error);
      if (errorCode !== ESRCH_ERROR_CODE) {
        this.logger.warn(
          `    ${YELLOW}${STATUS_WARN}${RESET}  ${FAILED_TO_CLEANUP_PROCESS_GROUP_MESSAGE} ${stepName} (pgid=${processGroupId}, error=${errorCode})`,
        );
      } else {
        this.logger.info(`    ${DIM}cleanup${RESET}  process group ${processGroupId} already exited (ESRCH)`);
      }
      return;
    }

    await this.waitForProcessGroupToExit(processGroupId, FORCE_KILL_GRACE_PERIOD_MS);
    if (!this.isProcessGroupAlive(processGroupId)) return;

    this.logger.warn(
      `    ${YELLOW}${STATUS_WARN}${RESET}  ${stepName} process group did not exit after SIGTERM, forcing SIGKILL`,
    );
    try {
      this.runtime.workflowHost.signal(-processGroupId, TERMINATE_FORCE_KILL_SIGNAL);
    } catch (error) {
      if (errnoCode(error) !== ESRCH_ERROR_CODE) {
        this.logger.warn(
          `    ${YELLOW}${STATUS_WARN}${RESET}  ${FAILED_TO_CLEANUP_PROCESS_GROUP_MESSAGE} ${stepName} (pgid=${processGroupId}, error=${errnoCode(error)})`,
        );
      }
      return;
    }
    await this.waitForProcessGroupToExit(processGroupId, PROCESS_EXIT_WAIT_TIMEOUT_MS);
  }

  private isProcessGroupAlive(processGroupId: number): boolean {
    try {
      this.runtime.workflowHost.signal(-processGroupId, 0);
      return true;
    } catch (error) {
      return errnoCode(error) !== ESRCH_ERROR_CODE;
    }
  }

  waitForProcessGroupToExitEffect(processGroupId: number, timeoutMs: number): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      while (this.isProcessGroupAlive(processGroupId)) {
        yield* Effect.sleep(PROCESS_EXIT_POLL_INTERVAL_MS);
      }
    }).pipe(Effect.timeoutOption(timeoutMs), Effect.asVoid);
  }

  private waitForProcessGroupToExit(processGroupId: number, timeoutMs: number): Promise<void> {
    return runWorkflowBoundary(
      this.resolvedInvocation(),
      'step.wait_process_group_exit',
      this.waitForProcessGroupToExitEffect(processGroupId, timeoutMs),
    );
  }

  /**
   * Best-effort cleanup for interactive commands that inherit the terminal.
   * These commands are intentionally not detached, so keep an explicit PID
   * snapshot before signaling; once the shell exits, descendants may be
   * re-parented and no longer discoverable from the shell PID.
   */
  private async cleanupInteractiveProcessTree(signal: WorkflowSignal): Promise<boolean> {
    if (!this.activeStep || !this.activeStep.interactive) {
      return false;
    }

    const stepName = this.activeStep.stepName;
    this.captureInteractiveProcessOwnership(this.activeStep.process);
    const initialProcessIds = this.collectInteractiveProcessIds();
    if (initialProcessIds.length === 0) {
      this.lastInteractiveReap = { survivors: [], sigkillEscalated: false };
      return false;
    }

    const initialProcessGroupIds = [
      ...new Set([
        ...this.activeStep.trackedProcessGroupIds,
        ...this.collectInteractiveProcessGroupIds(initialProcessIds),
      ]),
    ];
    this.logger.info(
      `    ${DIM}cleanup${RESET}  reaping ${stepName} interactive pids [${initialProcessIds.join(', ')}]${initialProcessGroupIds.length > 0 ? ` groups [${initialProcessGroupIds.join(', ')}]` : ''}`,
    );

    const graceMs = this.interactiveKillGraceMs();
    if (signal !== TERMINATE_FORCE_KILL_SIGNAL) {
      await this.reapInteractiveTree(signal, graceMs);
    }

    const sigkillEscalated = this.collectInteractiveProcessIds().length > 0;
    if (sigkillEscalated) {
      // Anything alive after the SIGTERM grace is force-killed. Re-walking each
      // round catches descendants that re-parented away from the original root
      // after the shell exited and would escape a single snapshot.
      await this.reapInteractiveTree(TERMINATE_FORCE_KILL_SIGNAL, graceMs);
    }

    const survivors = this.collectInteractiveProcessIds().map((pid) => ({
      pid,
      command: this.describeProcess(pid),
    }));
    this.lastInteractiveReap = { survivors, sigkillEscalated };
    if (survivors.length > 0) {
      this.logger.warn(
        `    ${YELLOW}${STATUS_WARN}${RESET}  ${stepName} interactive processes survived termination: ${survivors
          .map((entry) => `${entry.pid} (${entry.command})`)
          .join(', ')}`,
      );
    }

    return true;
  }

  /**
   * Re-signal the live interactive descendants until none remain or `budgetMs`
   * elapses, re-walking the process tree each round. An interactive TUI keeps
   * spawning and re-parenting descendants (MCP servers, browser/render helpers)
   * that a single snapshot misses; group-signalling also reaps members spawned
   * after the snapshot. Returns as soon as the tree is empty so the common,
   * already-exited case adds no latency.
   */
  private async reapInteractiveTree(signal: WorkflowSignal, budgetMs: number): Promise<void> {
    const deadline = Date.now() + budgetMs;
    do {
      this.captureInteractiveProcessOwnership(this.activeStep?.process);
      const liveProcessIds = this.collectInteractiveProcessIds();
      if (liveProcessIds.length === 0) {
        return;
      }

      if (this.activeStep) {
        this.activeStep.lastSignaledProcessIds = liveProcessIds;
      }
      this.signalProcessIds(liveProcessIds, signal);
      this.signalProcessGroups(
        [
          ...new Set([
            ...(this.activeStep?.trackedProcessGroupIds ?? []),
            ...this.collectInteractiveProcessGroupIds(liveProcessIds),
          ]),
        ],
        signal,
      );
      await this.waitForProcessIdsToExit(liveProcessIds, INTERACTIVE_REAP_ROUND_INTERVAL_MS);
    } while (Date.now() < deadline);
  }

  /**
   * Operator-tunable SIGTERM→SIGKILL grace per teardown phase. Defaults to the
   * process-exit wait so ordinary interactive steps see no behaviour change.
   */
  private interactiveKillGraceMs(): number {
    const raw = this.runtime.baseEnvironment[INTERACTIVE_KILL_GRACE_MS_ENV_KEY];
    if (raw === undefined) {
      return PROCESS_EXIT_WAIT_TIMEOUT_MS;
    }

    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : PROCESS_EXIT_WAIT_TIMEOUT_MS;
  }

  /**
   * Grace for interactive stop and pause teardown, allowing telemetry to flush.
   * A fast graceful exit still settles
   * immediately, so this only adds latency when a child lingers. Operator-tunable
   * via `WORKFLOW_STEP_FORCE_KILL_GRACE_MS`; defaults to STEP_COMPLETION_KILL_GRACE_MS.
   */
  private stepCompletionKillGraceMs(): number {
    const raw = this.runtime.baseEnvironment[STEP_COMPLETION_KILL_GRACE_MS_ENV_KEY];
    if (raw === undefined) {
      return STEP_COMPLETION_KILL_GRACE_MS;
    }

    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : STEP_COMPLETION_KILL_GRACE_MS;
  }

  /** Resolve a pid to its `ps` command line so survivors are identifiable. */
  private describeProcess(processId: number): string {
    try {
      const command = this.runtime.workflowHost.inspectProcesses('command', processId).trim();
      return command.length > 0 ? command : 'unknown';
    } catch {
      this.logger.warn(`Could not inspect process ${processId} for the interactive completion log.`);
      return 'unknown';
    }
  }

  /**
   * Append a forensic record for an interactive run to a capped JSON log so a
   * session that does not exit is self-diagnosing (which signal completed it and
   * what survived). Best-effort: logging never affects step control flow.
   */
  private async recordInteractiveCompletion(record: InteractiveCompletionRecord): Promise<void> {
    try {
      const logPath = await this.interactiveReapLogPath();
      const entries = await this.readInteractiveCompletionLog(logPath);
      entries.push(record);
      getOrThrow(await this.runtime.fs.createDir(dirname(logPath), { recursive: true }, this.runtime.ioContext));
      getOrThrow(
        await this.runtime.fs.writeFile(
          logPath,
          `${JSON.stringify(entries.slice(-INTERACTIVE_REAP_LOG_MAX_ENTRIES), null, 2)}\n`,
          this.runtime.ioContext,
        ),
      );
    } catch (error) {
      this.logger.warn(
        `    ${YELLOW}${STATUS_WARN}${RESET}  interactive-reap log write failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async interactiveReapLogPath(): Promise<string> {
    const runDir = this.runtime.baseEnvironment[WORKFLOW_RUN_DIR_ENV_KEY];
    const baseDir =
      runDir && (await pathExists(this.runtime.fs, runDir, this.runtime.ioContext))
        ? runDir
        : join(this.runtime.cwd, 'tmp');
    return join(baseDir, INTERACTIVE_REAP_LOG_FILENAME);
  }

  private async readInteractiveCompletionLog(logPath: string): Promise<InteractiveCompletionRecord[]> {
    const result = await this.runtime.fs.readTextFile(logPath, this.runtime.ioContext);
    if (!result.ok && result.error.code === 'not_found') return [];
    const parsed: unknown = JSON.parse(getOrThrow(result));
    if (!Array.isArray(parsed))
      throw new WorkflowExecutionError({
        message: 'Invalid interactive completion log format.',
        context: { logPath },
      });
    return parsed as InteractiveCompletionRecord[];
  }

  private captureInteractiveProcessOwnership(expectedProcess?: WorkflowProcess): void {
    const activeStep = this.activeStep;
    if (
      !activeStep?.interactive ||
      activeStep.rootProcessId === null ||
      (expectedProcess !== undefined && activeStep.process !== expectedProcess)
    ) {
      return;
    }

    const treeRoots = this.uniqueLiveProcessIds([
      activeStep.rootProcessId,
      ...activeStep.trackedProcessIds,
      ...activeStep.lastSignaledProcessIds,
    ]);
    const treeProcessIds = this.snapshotProcessTree(treeRoots).map((entry) => entry.pid);
    activeStep.trackedProcessIds = this.uniqueLiveProcessIds([
      ...activeStep.trackedProcessIds,
      ...activeStep.lastSignaledProcessIds,
      ...treeProcessIds,
      activeStep.rootProcessId,
    ]);
    activeStep.trackedProcessGroupIds = this.collectInteractiveProcessGroupIds(activeStep.trackedProcessIds);
  }

  private collectInteractiveProcessIds(): number[] {
    if (!this.activeStep?.interactive || this.activeStep.rootProcessId === null) {
      return [];
    }

    const rootProcessId = this.activeStep.rootProcessId;
    // Walk from every process observed while it was still owned by the
    // interactive root. A descendant can re-parent before teardown begins, so
    // final cleanup must not depend on current PPID ancestry alone.
    const treeRoots = this.uniqueLiveProcessIds([
      rootProcessId,
      ...this.activeStep.trackedProcessIds,
      ...this.activeStep.lastSignaledProcessIds,
    ]);
    const treeProcessIds = this.snapshotProcessTree(treeRoots).map((entry) => entry.pid);
    const processIds = [
      ...treeProcessIds,
      ...this.activeStep.trackedProcessIds,
      ...this.activeStep.lastSignaledProcessIds,
      rootProcessId,
    ];
    return this.uniqueLiveProcessIds(processIds);
  }

  private snapshotProcessTree(rootProcessIds: number[]): ProcessTreeEntry[] {
    if (rootProcessIds.length === 0) {
      return [];
    }

    let processRows: string;
    try {
      processRows = this.runtime.workflowHost.inspectProcesses('parents');
    } catch (error) {
      this.logger.warn(
        `    ${YELLOW}${STATUS_WARN}${RESET}  unable to inspect process tree for [${rootProcessIds.join(', ')}] (${error instanceof Error ? error.message : String(error)})`,
      );
      return rootProcessIds.filter((pid) => this.isProcessAlive(pid)).map((pid) => ({ depth: 0, pid }));
    }

    const childrenByParent = new Map<number, number[]>();
    for (const line of processRows.split(COMMAND_LINE_BREAK)) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      const [pidRaw, parentPidRaw] = trimmed.split(/\s+/);
      const pid = Number(pidRaw);
      const parentPid = Number(parentPidRaw);
      if (!Number.isInteger(pid) || !Number.isInteger(parentPid)) {
        continue;
      }

      const children = childrenByParent.get(parentPid) ?? [];
      children.push(pid);
      childrenByParent.set(parentPid, children);
    }

    const entries: ProcessTreeEntry[] = [];
    const visited = new Set<number>();
    const walk = (pid: number, depth: number) => {
      if (visited.has(pid)) {
        return;
      }
      visited.add(pid);
      if (pid !== this.runtime.workflowHost.processId) {
        entries.push({ depth, pid });
      }

      for (const childPid of childrenByParent.get(pid) ?? []) {
        walk(childPid, depth + 1);
      }
    };

    for (const rootProcessId of rootProcessIds) {
      walk(rootProcessId, 0);
    }
    return entries.sort((left, right) => right.depth - left.depth);
  }

  private signalProcessIds(processIds: number[], signal: WorkflowSignal): boolean {
    let signaled = false;
    for (const processId of processIds) {
      if (processId === this.runtime.workflowHost.processId) {
        continue;
      }

      try {
        this.runtime.workflowHost.signal(processId, signal);
        signaled = true;
      } catch (error) {
        const code = errnoCode(error);
        if (code !== ESRCH_ERROR_CODE) {
          this.logger.warn(
            `    ${YELLOW}${STATUS_WARN}${RESET}  ${FAILED_TO_SIGNAL_MESSAGE} pid ${processId} (${code ?? (error as Error).message})`,
          );
        }
      }
    }

    return signaled;
  }

  /**
   * Resolve the distinct process-group ids owned by the given pids, excluding
   * the runner's own group so a `kill(-pgid)` can never terminate this process.
   *
   * Interactive TUIs such as Claude Code make themselves process-group leaders
   * (pid === pgid) and spawn descendants into that group. Reaping by pid alone
   * leaves anything spawned after the one-shot tree snapshot alive, which keeps
   * the interactive session running after a stop or pause request.
   */
  private collectInteractiveProcessGroupIds(processIds: number[]): number[] {
    if (processIds.length === 0) {
      return [];
    }

    let processRows: string;
    try {
      processRows = this.runtime.workflowHost.inspectProcesses('groups');
    } catch (error) {
      this.logger.warn(
        `    ${YELLOW}${STATUS_WARN}${RESET}  unable to inspect process groups (${error instanceof Error ? error.message : String(error)})`,
      );
      return [];
    }

    const processGroupByPid = new Map<number, number>();
    for (const line of processRows.split(COMMAND_LINE_BREAK)) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      const [pidRaw, processGroupRaw] = trimmed.split(/\s+/);
      const pid = Number(pidRaw);
      const processGroupId = Number(processGroupRaw);
      if (Number.isInteger(pid) && Number.isInteger(processGroupId)) {
        processGroupByPid.set(pid, processGroupId);
      }
    }

    const runnerProcessGroupId = processGroupByPid.get(this.runtime.workflowHost.processId);
    const processGroupIds = new Set<number>();
    for (const pid of processIds) {
      const processGroupId = processGroupByPid.get(pid);
      if (processGroupId === undefined || processGroupId <= 1 || processGroupId === runnerProcessGroupId) {
        continue;
      }
      processGroupIds.add(processGroupId);
    }

    return [...processGroupIds];
  }

  private signalProcessGroups(processGroupIds: number[], signal: WorkflowSignal): boolean {
    let signaled = false;
    for (const processGroupId of processGroupIds) {
      try {
        this.runtime.workflowHost.signal(-processGroupId, signal);
        signaled = true;
      } catch (error) {
        const code = errnoCode(error);
        if (code !== ESRCH_ERROR_CODE) {
          this.logger.warn(
            `    ${YELLOW}${STATUS_WARN}${RESET}  ${FAILED_TO_SIGNAL_MESSAGE} process group ${processGroupId} (${code ?? (error as Error).message})`,
          );
        }
      }
    }

    return signaled;
  }

  private uniqueLiveProcessIds(processIds: number[]): number[] {
    const seen = new Set<number>();
    const liveProcessIds: number[] = [];
    for (const processId of processIds) {
      if (
        !Number.isInteger(processId) ||
        processId <= 0 ||
        processId === this.runtime.workflowHost.processId ||
        seen.has(processId)
      ) {
        continue;
      }

      seen.add(processId);
      if (this.isProcessAlive(processId)) {
        liveProcessIds.push(processId);
      }
    }

    return liveProcessIds;
  }

  private isProcessAlive(processId: number): boolean {
    try {
      this.runtime.workflowHost.signal(processId, 0);
      return true;
    } catch (error) {
      if (errnoCode(error) !== ESRCH_ERROR_CODE) {
        this.logger.warn(`Unable to verify process ${processId} is alive.`);
      }
      return false;
    }
  }

  waitForProcessIdsToExitEffect(processIds: number[], timeoutMs: number): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      while (processIds.some((processId) => this.isProcessAlive(processId))) {
        yield* Effect.sleep(PROCESS_EXIT_POLL_INTERVAL_MS);
      }
    }).pipe(Effect.timeoutOption(timeoutMs), Effect.asVoid);
  }

  private waitForProcessIdsToExit(processIds: number[], timeoutMs: number): Promise<void> {
    return runWorkflowBoundary(
      this.resolvedInvocation(),
      'step.wait_process_ids_exit',
      this.waitForProcessIdsToExitEffect(processIds, timeoutMs),
    );
  }

  /**
   * Signal the active step, preferring the detached process group so shell
   * pipelines shut down as a unit before falling back to the shell process.
   *
   * @param signal POSIX signal used to interrupt the running step.
   * @returns `true` when a signal was dispatched successfully, otherwise `false`.
   */
  private killActiveStep(signal: WorkflowSignal): boolean {
    if (this.activeExternal) {
      this.stopExternal(this.activeExternal, signal);
      return true;
    }

    if (!this.activeStep) {
      return false;
    }

    if (this.activeStep.interactive) {
      this.captureInteractiveProcessOwnership(this.activeStep.process);
      const processIds = this.collectInteractiveProcessIds();
      if (processIds.length > 0) {
        this.activeStep.lastSignaledProcessIds = processIds;
        const signaledPids = this.signalProcessIds(processIds, signal);
        // Also reap the session's process group(s): an interactive TUI makes
        // itself a group leader and spawns descendants that escape a one-shot
        // pid snapshot, so a per-pid signal alone can leave the session alive.
        const signaledGroups = this.signalProcessGroups(
          [
            ...new Set([
              ...this.activeStep.trackedProcessGroupIds,
              ...this.collectInteractiveProcessGroupIds(processIds),
            ]),
          ],
          signal,
        );
        return signaledPids || signaledGroups;
      }
    }

    const { process: child, processGroupId } = this.activeStep;
    if (processGroupId !== null) {
      try {
        this.runtime.workflowHost.signal(-processGroupId, signal);
        return true;
      } catch (error) {
        const code = errnoCode(error);
        if (code !== ESRCH_ERROR_CODE) {
          this.logger.warn(
            `    ${YELLOW}${STATUS_WARN}${RESET}  ${FAILED_TO_SIGNAL_MESSAGE} process group for ${this.activeStep.stepName}`,
          );
        } else {
          this.logger.info(
            `    ${DIM}signal${RESET}  process group for ${this.activeStep.stepName} already exited (ESRCH)`,
          );
        }
      }
    }

    try {
      return child.kill(signal);
    } catch (error) {
      this.logger.warn(
        `    ${YELLOW}${STATUS_WARN}${RESET}  ${FAILED_TO_SIGNAL_MESSAGE} ${this.activeStep.stepName} (${(error as Error).message})`,
      );
      return false;
    }
  }

  /** Race interactive execution against workflow stop and pause requests. */
  private raceInteractiveCompletion(
    executionPromise: Promise<StepExecutionResult>,
    stepName: string,
    run: StepRunBinding | undefined,
    pausePolicy: 'replay' | 'protected',
  ): Promise<StepExecutionResult> {
    const recordInteractiveCompletion = this.recordInteractiveCompletion.bind(this);
    const stepCompletionKillGraceMs = this.stepCompletionKillGraceMs.bind(this);
    const getLastInteractiveReap = () => this.lastInteractiveReap;
    const setLastInteractiveReap = (value: InteractiveReapResult | null) => {
      this.lastInteractiveReap = value;
    };
    return runWorkflowBoundary(
      this.resolvedInvocation(),
      'step.race_interactive_completion',
      Effect.scoped(
        Effect.gen({ self: this }, function* () {
          const done = yield* Deferred.make<StepExecutionResult>();
          let settled = false;
          let stopRequestTriggered = false;
          let pauseRequestTriggered = false;
          let sigkillEscalated = false;
          let forceKillFiber: Fiber.Fiber<void, never> | null = null;
          let completionSettleFiber: Fiber.Fiber<void, never> | null = null;

          const resolveCompletionSource = (result: StepExecutionResult): InteractiveCompletionSource => {
            if (stopRequestTriggered) {
              return 'stop-request';
            }
            if (pauseRequestTriggered) {
              return 'pause-request';
            }
            switch (result.status) {
              case RESULT_STATUS_TIMED_OUT:
                return 'timed-out';
              case RESULT_STATUS_SPAWN_ERROR:
                return 'spawn-error';
              case RESULT_STATUS_SIGNALED:
                return 'signaled';
              default:
                return 'natural-exit';
            }
          };

          const settle = async (result: StepExecutionResult) => {
            if (settled) return;
            settled = true;
            const settledResult =
              result.status === RESULT_STATUS_PAUSE_REQUESTED && getLastInteractiveReap()?.survivors.length
                ? { ...result, survivors: getLastInteractiveReap()!.survivors }
                : result;
            await recordInteractiveCompletion({
              timestamp: new Date().toISOString(),
              stepName,
              completionSource: resolveCompletionSource(settledResult),
              sigkillEscalated: sigkillEscalated || (getLastInteractiveReap()?.sigkillEscalated ?? false),
              survivors: getLastInteractiveReap()?.survivors ?? [],
            });
            setLastInteractiveReap(null);
            Deferred.doneUnsafe(done, Exit.succeed(settledResult));
          };

          // Bound stop and pause teardown even if the child never exits.
          // If a child ignores SIGTERM *and* SIGKILL its exit event never fires, so
          // `executionPromise` never resolves. Rather than hang the workflow until
          // `timeout-minutes`, settle the control request once the kill grace
          // has elapsed, recording any survivors for the forensic reap log.
          const scheduleAbsoluteSettle = (result: StepExecutionResult, delayMs: number) =>
            Effect.gen({ self: this }, function* () {
              if (settled || completionSettleFiber) {
                return;
              }
              completionSettleFiber = yield* Effect.forkScoped(
                Effect.sleep(delayMs).pipe(
                  Effect.andThen(
                    Effect.gen({ self: this }, function* () {
                      if (settled) return;
                      const survivors = this.collectInteractiveProcessIds().map((pid) => ({
                        pid,
                        command: this.describeProcess(pid),
                      }));
                      if (survivors.length > 0) {
                        setLastInteractiveReap({ survivors, sigkillEscalated: true });
                        this.logger.warn(
                          `    ${YELLOW}${STATUS_WARN}${RESET}  ${stepName} signalled completion but ${survivors.length} process(es) survived termination; proceeding to the next step: ${survivors
                            .map((entry) => `${entry.pid} (${entry.command})`)
                            .join(', ')}`,
                        );
                      }
                      yield* workflowPromise(() => settle(result));
                    }),
                  ),
                  Effect.ignore,
                ),
              );
            });

          const scheduleForceKill = (delayMs: number, message: string) =>
            Effect.gen({ self: this }, function* () {
              forceKillFiber = yield* Effect.forkScoped(
                Effect.sleep(delayMs).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      if (settled) return;
                      sigkillEscalated = true;
                      this.logger.warn(`    ${YELLOW}${STATUS_WARN}${RESET}  ${message}`);
                      this.killActiveStep(TERMINATE_FORCE_KILL_SIGNAL);
                    }),
                  ),
                ),
              );
            });

          const checkControls = Effect.gen({ self: this }, function* () {
            if (!run) return;
            const stopExists = yield* workflowPromise(() => this.hasStop(run)).pipe(
              Effect.catch((error) =>
                Effect.sync(() => {
                  this.logger.warn(`Workflow control check failed: ${String(error)}`);
                  return false;
                }),
              ),
            );
            if (stopExists && !settled && !stopRequestTriggered) {
              stopRequestTriggered = true;
              const graceMs = stepCompletionKillGraceMs();
              const signalDelivered = this.killActiveStep(TERMINATE_SIGNAL);
              if (!signalDelivered) {
                this.logger.warn(
                  `    ${YELLOW}${STATUS_WARN}${RESET}  ${stepName} stop request: SIGTERM could not be delivered, process may have already exited`,
                );
                yield* scheduleAbsoluteSettle({ status: RESULT_STATUS_STOP_REQUESTED }, PROCESS_EXIT_WAIT_TIMEOUT_MS);
              } else {
                yield* scheduleForceKill(
                  graceMs,
                  `${stepName} did not exit after stop-request SIGTERM, forcing SIGKILL`,
                );
                yield* scheduleAbsoluteSettle(
                  { status: RESULT_STATUS_STOP_REQUESTED },
                  graceMs + PROCESS_EXIT_WAIT_TIMEOUT_MS,
                );
              }
            }

            if (settled || stopRequestTriggered || pauseRequestTriggered) return;
            const pauseExists = yield* workflowPromise(async () => (await this.pauseAction(run)) === 'pause').pipe(
              Effect.catch((error) =>
                Effect.sync(() => {
                  this.logger.warn(`Workflow control check failed: ${String(error)}`);
                  return false;
                }),
              ),
            );
            if (!pauseExists || settled || stopRequestTriggered || pauseRequestTriggered) return;
            pauseRequestTriggered = true;
            if (pausePolicy === 'protected') return;

            const graceMs = stepCompletionKillGraceMs();
            const signalDelivered = this.killActiveStep(TERMINATE_SIGNAL);
            if (!signalDelivered) {
              this.logger.warn(
                `    ${YELLOW}${STATUS_WARN}${RESET}  ${stepName} pause request: SIGTERM could not be delivered, process may have already exited`,
              );
              yield* scheduleAbsoluteSettle({ status: RESULT_STATUS_PAUSE_REQUESTED }, PROCESS_EXIT_WAIT_TIMEOUT_MS);
              return;
            }
            yield* scheduleForceKill(graceMs, `${stepName} did not exit after pause-request SIGTERM, forcing SIGKILL`);
            yield* scheduleAbsoluteSettle(
              { status: RESULT_STATUS_PAUSE_REQUESTED },
              graceMs + PROCESS_EXIT_WAIT_TIMEOUT_MS,
            );
          });

          if (run) {
            const wake = yield* this.#watchControl(run);
            yield* Effect.forkScoped(
              Effect.gen({ self: this }, function* () {
                while (!settled) {
                  yield* checkControls;
                  if (stopRequestTriggered) return;
                  yield* Queue.take(wake);
                }
              }),
            );
          }

          yield* Effect.forkScoped(
            workflowPromise(() => executionPromise).pipe(
              Effect.andThen((result) =>
                workflowPromise(() => {
                  if (stopRequestTriggered) {
                    if (sigkillEscalated) {
                      this.logger.warn(
                        `    ${YELLOW}${STATUS_WARN}${RESET}  ${stepName} required SIGKILL escalation after stop request`,
                      );
                    }
                    return settle({ status: RESULT_STATUS_STOP_REQUESTED });
                  }
                  const protectedPauseEligible = result.status === RESULT_STATUS_COMPLETED && result.exitCode === 0;
                  if (pauseRequestTriggered && (pausePolicy !== 'protected' || protectedPauseEligible)) {
                    return settle({ status: RESULT_STATUS_PAUSE_REQUESTED });
                  }
                  return settle(result);
                }),
              ),
              Effect.ignore,
            ),
          );

          const outcome = yield* Deferred.await(done);
          if (forceKillFiber) yield* Fiber.interrupt(forceKillFiber);
          if (completionSettleFiber) yield* Fiber.interrupt(completionSettleFiber);
          return outcome;
        }),
      ),
    );
  }

  private async raceStopRequest(
    executionPromise: Promise<StepExecutionResult>,
    run: StepRunBinding,
    pausePolicy: 'replay' | 'protected',
  ): Promise<StepExecutionResult> {
    const guarded = Effect.gen({ self: this }, function* () {
      const wake = yield* this.#watchControl(run);
      let stopRequested = false;
      let pauseRequested = false;
      let terminating = false;
      const monitor = Effect.gen({ self: this }, function* () {
        while (true) {
          if (yield* workflowPromise(() => this.hasStop(run))) {
            stopRequested = true;
          } else if (!pauseRequested && (yield* workflowPromise(() => this.pauseAction(run))) === 'pause') {
            pauseRequested = true;
          }
          if (!terminating && (stopRequested || (pauseRequested && pausePolicy === 'replay'))) {
            terminating = true;
            this.killActiveStep(TERMINATE_SIGNAL);
            yield* Effect.forkScoped(
              Effect.sleep(FORCE_KILL_GRACE_PERIOD_MS).pipe(
                Effect.andThen(Effect.sync(() => this.killActiveStep(TERMINATE_FORCE_KILL_SIGNAL))),
              ),
            );
          }
          if (stopRequested) return;
          yield* Queue.take(wake);
        }
      });
      yield* Effect.forkScoped(monitor);
      const result = yield* workflowPromise(() => executionPromise);
      if (stopRequested) return { status: RESULT_STATUS_STOP_REQUESTED } as const;
      const protectedPauseEligible = result.status === RESULT_STATUS_COMPLETED && result.exitCode === 0;
      if (pauseRequested && (pausePolicy !== 'protected' || protectedPauseEligible)) {
        return { status: RESULT_STATUS_PAUSE_REQUESTED } as const;
      }
      return result;
    });
    return runWorkflowBoundary(this.resolvedInvocation(), 'step.race_stop_request', Effect.scoped(guarded));
  }

  /** Keep a change arriving during the registry read, without starting overlapping checks. */
  #watchControl(run: StepRunBinding) {
    return Effect.gen(function* () {
      const wake = yield* Queue.sliding<void>(1);
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          run.registry.watchRun(run.handle.runId, () => {
            Queue.offerUnsafe(wake, undefined);
          }),
        ),
        (off) => Effect.sync(off),
      );
      return wake;
    });
  }

  private async hasStop(run: StepRunBinding): Promise<boolean> {
    try {
      return await run.registry.hasStopRequest(run.handle);
    } catch {
      this.logger.warn('Could not read the workflow stop request.');
      return false;
    }
  }

  private async pauseAction(run: StepRunBinding): Promise<'pause' | 'resume' | undefined> {
    try {
      return (await run.registry.readPauseRequest(run.handle))?.action;
    } catch {
      this.logger.warn('Could not read the workflow pause request.');
      return undefined;
    }
  }

  private async markPaused(
    run: StepRunBinding | undefined,
    stepName: string,
    pausePolicy: 'replay' | 'protected',
    survivors: InteractiveProcessReport[] = [],
    resumeMode: 'replay-current' | 'continue-next' = pausePolicy === 'protected' ? 'continue-next' : 'replay-current',
  ): Promise<void> {
    if (!run) return;
    if (await this.hasStop(run)) {
      throw new WorkflowInterruptedError({
        signal: TERMINATE_SIGNAL,
        cause: new Error(`Workflow stop requested before pause acknowledgement for "${stepName}"`),
        context: this.createInterruptContext(stepName, ''),
      });
    }
    if (survivors.length > 0) {
      throw new WorkflowExecutionError({
        message: `Cannot acknowledge pause for "${stepName}" because ${survivors.length} child process(es) survived termination: ${survivors
          .map((entry) => `${entry.pid} (${entry.command})`)
          .join(', ')}`,
        context: { stepName, survivors },
      });
    }
    try {
      const record = await run.registry.readRunRecordById(run.handle.runId);
      const cursor = record.executionCursor ?? { executionGeneration: 1, phase: 'step', resumeMode: 'replay-current' };
      const request = await run.registry.readPauseRequest(run.handle);
      await run.registry.updateExecutionState(
        run.handle,
        'paused',
        {
          ...cursor,
          phase: 'step',
          requestId: request?.requestId ?? cursor.requestId,
          revision: (cursor.revision ?? 0) + 1,
          stepName,
          resumeMode,
        },
        cursor.revision ?? 0,
      );
    } catch (error) {
      this.logger.warn(`    ${YELLOW}${STATUS_WARN}${RESET} could not persist paused state: ${String(error)}`);
      throw error;
    }
  }

  private async waitForResume(
    run: StepRunBinding | undefined,
    stepName: string,
    expectedRunId?: string,
  ): Promise<Record<string, string>> {
    if (!run) return {};
    this.logger.info(`    ${YELLOW}${STATUS_WAIT}${RESET}  ${stepName} paused; waiting for resume`);
    const wait = Effect.gen({ self: this }, function* () {
      const wake = yield* this.#watchControl(run);
      while (true) {
        if (this.interruptedSignal) {
          return yield* new WorkflowInterruptedError({
            signal: this.interruptedSignal,
            cause: new Error(`Workflow interrupted while paused: ${stepName}`),
            context: this.createInterruptContext(stepName, ''),
          });
        }
        if (yield* workflowPromise(() => this.hasStop(run)))
          return yield* new WorkflowInterruptedError({
            signal: TERMINATE_SIGNAL,
            cause: new Error(`Workflow stop requested while paused: ${stepName}`),
            context: this.createInterruptContext(stepName, ''),
          });
        if ((yield* workflowPromise(() => this.pauseAction(run))) === 'resume') {
          const current = yield* workflowPromise(() => run.registry.readRunRecordById(run.handle.runId));
          if (expectedRunId !== undefined && current.runId !== expectedRunId)
            return yield* new WorkflowRefusal({ message: 'Workflow generation changed while paused.' });
          const admitted = yield* workflowPromise(() =>
            run.registry.authorizeExecution(run.handle, true, run.admitAllocation),
          );
          return admitted.admission?.environment ?? {};
        }
        // Also check local interruption when there has been no registry change.
        yield* Queue.take(wake).pipe(Effect.timeoutOption(STOP_REQUEST_POLL_INTERVAL_MS));
      }
    });
    return runWorkflowBoundary(this.resolvedInvocation(), 'step.wait_for_resume', Effect.scoped(wait));
  }

  private captureTerminalState(): string | null {
    // Not ours to save or put back. The host that owns this terminal is the one
    // that knows what state it wants, and it is still using it while we run.
    if (!this.ownsTerminal) {
      return null;
    }

    return this.runtime.workflowHost.readTerminalState() ?? null;
  }

  private restoreTerminalState(terminalState: string | null): void {
    if (!this.ownsTerminal) return;
    try {
      this.runtime.workflowHost.restoreTerminalState(terminalState ?? undefined);
    } catch (error) {
      this.logger.warn(`    ${YELLOW}${STATUS_WARN}${RESET}  failed to restore terminal state: ${String(error)}`);
    }
  }
}

export const StepRunnerLayer = (
  parser: WorkflowParserService,
  logger: Logger,
  runDirectoryService?: RunDirectoryService,
  ownsTerminal = true,
  stepExecutor?: StepExecutor,
  resolveSecrets?: StepSecretResolver,
  invocation?: WorkflowInvocation,
) =>
  Layer.effect(
    StepRunner,
    Effect.gen(function* () {
      const runtime = yield* WorkflowRuntimeEnv;
      const forks = yield* FiberMap.make<StepRunnerService, void, never>();
      return new StepRunnerService(
        runtime,
        parser,
        logger,
        runDirectoryService ?? new RunDirectoryService(runtime),
        ownsTerminal,
        stepExecutor,
        resolveSecrets,
        invocation ?? runtime.invocation,
        forks,
      );
    }),
  );
