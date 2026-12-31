import { formatMessage } from '@agimon-ai/po-core/locale';
import { getOrThrow } from '@agimon-ai/po-core/platform';
import type { PoWorkflowAllocation, PoWorkflowAssignments } from '@agimon-ai/po-core/workflow';
import { Context, Effect, Layer } from 'effect';
import { stringify as serializeYaml } from 'yaml';

import { type WorkflowBoundaryFailure, workflowBoundaryCause } from '../../dataTypes/workflowBoundaryFailure';
import { WorkflowCapacityError } from '../../dataTypes/WorkflowCapacityError';
import { WorkflowConfigurationError } from '../../dataTypes/WorkflowConfigurationError';
import { isWorkflowEnvironmentError } from '../../dataTypes/WorkflowEnvironmentError';
/**
 * RunWorkflowService
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Orchestrator pattern coordinating sub-services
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
import {
  type WorkflowInterruptContext,
  WorkflowInterruptedError,
  WorkflowParkedError,
} from '../../dataTypes/workflowInterruptedErrors';
import type { WorkflowSignal } from '../../dataTypes/workflowPlatform';
import { WorkflowRecoveryError } from '../../dataTypes/WorkflowRecoveryError';
import type {
  WorkflowAdmissionMetadata,
  WorkflowEnvironmentBinding,
  MatrixEntry,
  StepExecutionRef,
  Workflow,
  WorkflowExecutionCursor,
  WorkflowLauncherMetadata,
  WorkflowOutcome,
  WorkflowRepairRecord,
  WorkflowRunHandle,
  WorkflowRunRecord,
  WorkflowRunWait,
} from '../../schemas/workflowEngine';
import { BackgroundServiceManager, BackgroundServicesLayer } from '../BackgroundServiceManager';
import {
  admitWorkflowAllocation,
  assertWorkflowAllocationExecution,
  createJobIdentityAdmission,
  workflowDefinitionRevision,
  workflowIdentityRequirements,
} from '../jobIdentity';
import { JobRunnerLayer, JobRunnerService } from '../JobRunnerService';
import { parseYaml } from '../parseYaml';
import { RunDirectoryLayer, RunDirectoryService } from '../RunDirectoryService';
import { StepRunnerLayer, StepRunnerService } from '../StepRunnerService';
import { TriggerRunnerLayer, TriggerService } from '../TriggerService';
import { assertShellCapability, collectSteps } from '../workflowCapabilities';
import { compatibleCommands } from '../WorkflowCatalogService';
import { WorkflowContentService } from '../workflowContent';
import { renderWorkflowContext } from '../workflowContextExport';
import type {
  JobIdentityResolver,
  Logger,
  StepExecutor,
  StepRunBinding,
  StepSecretResolver,
} from '../workflowEngine/type';
import { basename, dirname, extname, relative, resolve } from '../workflowHost/path';
import { runWorkflowBoundary, type WorkflowInvocation } from '../workflowInvocation';
import {
  BackgroundServices,
  JobRunner,
  RunDirectory as RunDirectoryTag,
  RunWorkflow,
  StepRunner,
  TriggerRunner,
  WorkflowContent,
  WorkflowParser,
  WorkflowRegistry,
  WorkflowRepair,
  WorkflowRuntimeEnv,
} from '../workflowLayers';
import { librarySourceOf, workflowDefinitionRef } from '../workflowLibrary';
import { choiceSettings, commandTemplateOf, WorkflowParserLive, WorkflowParserService } from '../WorkflowParserService';
import { PHASE_JOB_POST, PHASE_JOB_PRE, WorkflowProgressService } from '../WorkflowProgressService';
import type { WorkflowRecoveryPolicy } from '../workflowRecoverySettings/type';
import {
  workflowLaunchFingerprint,
  WorkflowRegistryCoordinatorLayer,
  WorkflowRegistryLayer,
  WorkflowRegistryService,
} from '../WorkflowRegistryService';
import { WorkflowRepairLive, WorkflowRepairService } from '../WorkflowRepairService';
import {
  assertWorkflowEnvironment,
  captureWorkflowEnvironment,
  createUnmountedWorkflowInvocation,
  resolveBoundWorkflowEnvironment,
  workflowPromise,
  workflowShellOutput,
} from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import {
  applyWorkflowInputDefaults,
  collectReachableExecution,
  resolveEffectiveRunConfig,
  resolveWorkflowChoice,
  resolveStepCommand,
  summarizeSelectionWarnings,
  type WorkflowSelectionWarning,
} from '../workflowSelection';
import { escapeShellArg } from '../workflowShell';
import { createWorkflowLogger, runWorkflowSpan } from '../workflowTelemetry';

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const RED = '\x1b[31m';
const BLUE = '\x1b[34m';
const INTERRUPT_SIGNAL: WorkflowSignal = 'SIGINT';
const TERMINATE_SIGNAL: WorkflowSignal = 'SIGTERM';
// A run hosted in a terminal pane is hung up, not interrupted, when that pane
// goes away. Without a handler Node takes the default action and dies on the
// spot, so the active step's descendants are never reaped and survive as
// orphans holding the checkout open.
const HANGUP_SIGNAL: WorkflowSignal = 'SIGHUP';
const INTERRUPTED_EXIT_CODE = 130;
const WORKFLOW_FAILED_EXIT_CODE = 1;
const WORKFLOW_SKIPPED_EXIT_CODE = 2;
const WORKFLOW_PHASE = 'workflow_execution';
const GIT_DIRNAME = '.git';
const FIX_FILENAME = 'fix.md';
const FIX_FRONTMATTER_DELIMITER = '---';
const FIX_RESTART_FROM_KEY = 'restart-from';
const FIX_STATUS_KEY = 'status';
const FIX_TERMINAL_TARGET = 'stop';
const PROCEED_FILENAME = 'proceed.md';
const PROCEED_TO_KEY = 'proceed-to';
const DRY_RUN_ARTIFACT_PREFIX = 'workflow-mcp-dry-run-';
const DRY_RUN_ARTIFACT_FILENAME = 'assembled-workflow.yml';
const TRIGGER_USER_PROMPT = 'user_prompt';
const TRIGGER_AGENT_DECISION = 'agent_decision';
const TRIGGER_WORKFLOW_DISPATCH = 'workflow_dispatch';
const SERVICE_STARTUP_DELAY_MS = 2_000;
const DEFAULT_WORKSPACE = 'default';
const WORKFLOW_SUCCESS_TEXT = 'Workflow completed successfully';
const WORKFLOW_SKIPPED_TEXT = 'Workflow skipped: agent decided nothing to do';
const WORKFLOW_ABORTED_PROMPT_TEXT = 'Workflow aborted: no prompt provided';
const WORKFLOW_ABORTED_PRECONDITIONS_TEXT = 'Workflow aborted: pre-conditions failed';
const WORKFLOW_POST_FAILED_TEXT = 'Workflow post-cleanup failed';
const WORKFLOW_FAILED_AT_JOB_PREFIX = 'Workflow failed at job';
/** How a launch or recovery whose run parked on the person's approval answers its caller. */
export const WORKFLOW_WAITING_TEXT =
  "Workflow is waiting for the person's approval; it resumes on its own once they answer.";
const RECOVERY_EDIT_MISSING_JOB_TEXT =
  'The edited workflow has no recovery job "{job}". Nothing ran and no recovery was spent.';
const RECOVERY_EDIT_ACTIVE_REPAIR_TEXT =
  'Cannot adopt this edit while the run has an active repair. Nothing ran and no recovery was spent.';
const RECOVERY_EDIT_CHECKED_TEXT =
  'Edit checks are on. The edit changes jobs before "{job}": {jobs}. Nothing ran and no recovery was spent.';
const RECOVERY_EDIT_UNREADABLE_TEXT = ' Workflow settings could not be read, so edits are checked: {error}';
const RECOVERY_EDIT_UNCHECKED_TEXT =
  'Recovered using the edited workflow. Edit checks are off; jobs before "{job}" were not rerun: {jobs}.';
const WORKFLOW_DEFINITION_CHANGED_TEXT =
  "The workflow definition changed since this run was approved. Recover the run to accept the edit, or launch a fresh run. A run with role assignments, or one launched into another session's checkout, accepts an edit only in Help mode.";
/** The owner agent's next step once a run spent its repair budget: recovery alone replays only once more. */
const FIX_LOOP_BUDGET_SPENT_TEXT =
  'The repair budget is spent, so a recovery replays only one more attempt. Fix the cause and recover. Giving budget back needs the person: request approval with workflow.helpRepair (fixLoopCycle).';
const COMPLETED_STAGE = 'completed';
const ERROR_STAGE = 'error';
const OUTCOME_SUCCESS: WorkflowOutcome = 'success';
const OUTCOME_SKIPPED: WorkflowOutcome = 'skipped';
const OUTCOME_FAILED: WorkflowOutcome = 'failed';
const OUTCOME_INTERRUPTED: WorkflowOutcome = 'interrupted';

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_MAX_FIX_CYCLES = 3;
const MAX_OUTPUT_LINES = 5_000;
const CMUX_SURFACE_ID_ENV = 'CMUX_SURFACE_ID';
const CMUX_WORKSPACE_ID_ENV = 'CMUX_WORKSPACE_ID';
const TMUX_PANE_ENV = 'TMUX_PANE';
const WORKFLOW_LAUNCHER_TYPE_ENV = 'WORKFLOW_LAUNCHER_TYPE';
const NATIVE_LAUNCHER_TYPE = 'native';
const WORKFLOW_TMUX_SESSION_NAME_ENV = 'WORKFLOW_TMUX_SESSION_NAME';
const WORKFLOW_LAUNCHER_ORIGIN_PANE_ID_ENV = 'WORKFLOW_LAUNCHER_ORIGIN_PANE_ID';
const WORKFLOW_LAUNCHER_ORIGIN_SESSION_ID_ENV = 'WORKFLOW_LAUNCHER_ORIGIN_SESSION_ID';
const WORKFLOW_LAUNCHER_ORIGIN_SURFACE_ID_ENV = 'WORKFLOW_LAUNCHER_ORIGIN_SURFACE_ID';
const WORKFLOW_LAUNCHER_ORIGIN_WORKSPACE_ID_ENV = 'WORKFLOW_LAUNCHER_ORIGIN_WORKSPACE_ID';
const WORKFLOW_FIX_LOOP_DISABLED_ENV = 'WORKFLOW_FIX_LOOP_DISABLED';
const WORKFLOW_PHASE_ENV = 'WORKFLOW_PHASE';
/**
 * Progress-log names for the two phases that are not jobs.
 *
 * A reader renders these beside real jobs the way GitHub Actions shows "Set up
 * job" and "Post job cleanup" around the jobs between them. Named for what the
 * console already prints for these phases, so the log and the terminal agree.
 *
 * A workflow whose own job is literally named `pre` would merge into this entry.
 * That is cosmetic rather than corrupting, and is not worth an escaping scheme.
 */
// Taken from the progress module rather than restated here: these names are the
// log's format, and a reader classifying phases has to agree with this writer.
const PRE_PHASE_JOB = PHASE_JOB_PRE;
const POST_PHASE_JOB = PHASE_JOB_POST;
const WORKFLOW_EXIT_CODE_ENV = 'WORKFLOW_EXIT_CODE';
const WORKFLOW_OUTCOME_ENV = 'WORKFLOW_OUTCOME';
const WORKFLOW_FAILED_JOB_ENV = 'WORKFLOW_FAILED_JOB';
const WORKFLOW_ACTIVE_REPAIR_ID_ENV = 'WORKFLOW_ACTIVE_REPAIR_ID';
const WORKFLOW_ACTIVE_REPAIR_DIR_ENV = 'WORKFLOW_ACTIVE_REPAIR_DIR';
const WORKFLOW_ACTIVE_REPAIR_FILE_ENV = 'WORKFLOW_ACTIVE_REPAIR_FILE';
const WORKFLOW_ACTIVE_ISSUE_FILE_ENV = 'WORKFLOW_ACTIVE_ISSUE_FILE';
const REPAIR_TRIAGE_JOB_NAME = 'repair-triage';

function parsePositiveIntegerEnv(value: string | undefined, defaultValue: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : defaultValue;
}

function envFlagEnabled(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    String(value ?? '')
      .trim()
      .toLowerCase(),
  );
}
export interface RunWorkflowInput {
  /** Host-only metadata, absent from tool/CLI schemas. */
  admission?: WorkflowAdmissionMetadata;
  /** Trusted prepared/recovery evidence, never accepted from tool or HTTP parameters. */
  allocation?: PoWorkflowAllocation;
  runner?: string;
  /** Command templated interactiveRun steps run through; defaults to each step's first. */
  command?: string;
  /** Choice for steps that do not pin one; defaults to the choice named `default`. */
  choice?: string;
  /** Default profile for roleless workflows; cannot override explicit role assignments. */
  profile?: string;
  /** Legacy team selector. Never fills or overrides explicit assignments. */
  team?: string;
  /** Exact per-launch stable references, not a team selection or profile name. */
  assignments?: PoWorkflowAssignments;
  workflowPath: string;
  job?: string;
  inputs?: Record<string, string>;
  env?: Record<string, string>;
  secretFile?: string;
  /** Nonsecret session environment fence preserved on recovery or replay. */
  environmentBinding?: WorkflowEnvironmentBinding;
  dryRun?: boolean;
  continueOnError?: boolean;
  prompt?: string;
  name?: string;
  workspace?: string;
  /**
   * The run is registered and its directory is ready: the earliest point a
   * host can follow it, identified exactly rather than guessed from the registry.
   */
  onRegistered?: (run: WorkflowRunRegistration) => void;
  /** Host-only admission after the registry assigns the ID, before any workflow steps. */
  authorizeRegistration?: (runId: string, fingerprint: string) => Promise<void>;
  /** The engine reloaded its definition for the next job or repair cycle. */
  onConfigChanged?: (run: WorkflowRunRegistration) => void;
  /**
   * Host-only live Help mode check, absent from tool/CLI schemas. Read at every definition check,
   * so turning Help off mid-run makes the next reload strict again. Absent means strict.
   */
  helpActive?: () => boolean;
  /**
   * Host-only definition a launcher validated in its own checkout, absent from tool/CLI schemas. The run uses it
   * instead of the file at workflowPath, even in Help mode, so a local edit runs in another session's checkout.
   */
  definition?: Workflow;
  recovery?: {
    activeRepairId?: string;
    /** Omitted only for a read-only recovery dry run. */
    claimId?: string;
    previousRunId?: string;
    originalJob?: string;
    runKey: string;
    startJob?: string;
    /** Bindings the failed generation admitted; recovery revalidates them instead of resolving again. */
    identities?: WorkflowRunRecord['identities'];
    /** Fix cycles the failed record had spent; the recovered generation continues from it. */
    fixLoopCycle?: number;
    /** Chosen recoveries of this run key, including this one; written to the recovered generation. */
    recoveries?: number;
    /** Definition revision the failed generation last ran under; recovery refuses a different one. */
    approvedRevision?: string;
    requireCodeMode?: boolean;
    selectionWarnings?: WorkflowRunRecord['selectionWarnings'];
    /**
     * The definition the failed generation last ran, from its run record. Recovery runs it, so an edited or deleted
     * file (or stored workflow) cannot stop it; the file is read, to adopt an edit, only in Help mode or with
     * adoptDefinition.
     */
    definition?: Workflow;
    /**
     * Read the definition file once, when this recovery starts, and adopt its edit. Set only for a recovery its
     * owner chose, of a run with no role assignments that runs in the checkout it was launched from. Reloads
     * later in the run stay strict.
     */
    adoptDefinition?: boolean;
    /**
     * The `workflows.recovery` setting, read once when the recovery was requested, so its preflight and its run
     * judge an edit the same way. Absent means edit checks are off.
     */
    editPolicy?: WorkflowRecoveryPolicy;
    /**
     * The parked run's wait: its triggers, `pre:` steps and running limit are skipped, and its job attempt
     * resumes with finished steps replayed and waiting steps reopened in their own sessions.
     */
    hydrate?: WorkflowRunWait;
  };
}

export interface RunWorkflowResult {
  selectionWarnings?: readonly WorkflowSelectionWarning[];
  exitCode: number;
  output: string;
  /** Parked on the person's approval: interrupted rather than failed, and resumed by its owner once they answer. */
  waiting?: true;
}

/** Where a registered run lives, as `RunWorkflowInput.onRegistered` reports it. */
export interface WorkflowRunRegistration {
  selectionWarnings?: readonly WorkflowSelectionWarning[];
  runKey: string;
  runId: string;
  workspace: string;
  runDir: string;
  displayName: string;
  /** The resolved parsed definition used by this execution, never a later disk read. */
  workflow: Workflow;
  revision: string;
}

/**
 * Optional collaborators for `RunWorkflowService`.
 *
 * Supplying these allows tests and higher-level callers to replace concrete
 * orchestration services without changing the public command API.
 */
export interface RunWorkflowDependencies {
  invocation?: WorkflowInvocation;
  runtime: WorkflowRuntimeContext;
  /**
   * Launcher identity to persist instead of inferring one from this process.
   *
   * An embedded host can itself run inside cmux or tmux without that host
   * terminal being the workflow's launcher. It supplies `native` so readers do
   * not later scrape or foreground the host application's own terminal.
   */
  launcherMetadata?: WorkflowLauncherMetadata;
  /**
   * Whether this process owns the terminal its steps would write to.
   *
   * A step spawned by `StepRunnerService` reaches the terminal, and an
   * interactive one also runs `stty` over it. An embedded host passes false
   * to keep both away.
   */
  ownsTerminal?: boolean;
  /**
   * Host execution for `customRun` steps, and optionally for commands.
   *
   * Only an embedding host can supply one: it runs inside the host process.
   */
  stepExecutor?: StepExecutor;
  codeModeActive?: () => boolean;
  /**
   * Resolves `run` step `secrets` from a Po profile. Only an embedding host
   * with a profile secrets service supplies one; without it such steps fail.
   */
  resolveSecrets?: StepSecretResolver;
  /** Resolves role-bound jobs to team members. Without it such jobs block. */
  resolveIdentity?: JobIdentityResolver;
  /** Canonical admitted workspace, not the caller-selected registry workspace. */
  identityWorkspaceId?: string;
  parser?: WorkflowParserService;
  serviceManager?: BackgroundServiceManager;
  stepRunner?: StepRunnerService;
  jobRunner?: JobRunnerService;
  triggerService?: TriggerService;
  registry?: WorkflowRegistryService;
  repairService?: WorkflowRepairService;
  runDirectoryService?: RunDirectoryService;
}

interface DryRunPromptAssembly {
  jobName: string;
  matrix: MatrixEntry;
  prompt: string;
}

/**
 * Orchestrates local workflow execution, including triggers, jobs, services,
 * and graceful interruption handling. Checkout isolation belongs to launchers.
 */
const DEFER_RUN_WORKFLOW_GRAPH = Symbol('RunWorkflowService.deferGraph');

export class RunWorkflowService {
  readonly runtime: WorkflowRuntimeContext;
  readonly #ownsProcessSignals: boolean;
  private readonly invocation: WorkflowInvocation | undefined;
  private logger: Logger;
  private parser: WorkflowParserService;
  private serviceManager: BackgroundServiceManager;
  private stepRunner: StepRunnerService;
  private jobRunner: JobRunnerService;
  private triggerService: TriggerService;
  private registry: WorkflowRegistryService;
  private repairService: WorkflowRepairService;
  private runDirectoryService: RunDirectoryService;
  private resolveIdentity: JobIdentityResolver | undefined;
  private identityWorkspaceId: string | undefined;
  private allocationExecution: { custom: boolean; commandExecution: boolean };
  private outputLines: string[] = [];
  private interruptedSignal: WorkflowSignal | null = null;
  private launcherMetadata: WorkflowLauncherMetadata | undefined;

  /**
   * Create a workflow runner with an optional logger and overridable
   * collaborators for tests or alternate orchestration behavior.
   */
  constructor(logger: Logger | undefined, dependencies: RunWorkflowDependencies) {
    this.runtime = dependencies.runtime;
    this.invocation = dependencies.invocation;
    this.#ownsProcessSignals = dependencies.ownsTerminal !== false;
    const baseLogger = createWorkflowLogger(
      logger ?? {
        info: (message: string) => this.runtime.workflowHost.writeStdout(`${message}\n`),
        error: (message: string) => this.runtime.workflowHost.writeStderr(`${message}\n`),
        warn: (message: string) => this.runtime.workflowHost.writeStderr(`${message}\n`),
      },
    );

    const pushLine = (message: string) => {
      this.outputLines.push(message);
      if (this.outputLines.length > MAX_OUTPUT_LINES) {
        this.outputLines.shift();
      }
    };

    this.logger = {
      debug: (message: string) => {
        baseLogger.debug?.(message);
      },
      ...(baseLogger.trace
        ? {
            trace: (message: string) => {
              baseLogger.trace?.(message);
            },
          }
        : {}),
      info: (message: string) => {
        pushLine(message);
        baseLogger.info(message);
      },
      error: (message: string) => {
        pushLine(message);
        baseLogger.error(message);
      },
      warn: (message: string) => {
        pushLine(message);
        baseLogger.warn(message);
      },
      runInSpan: baseLogger.runInSpan?.bind(baseLogger),
      event: baseLogger.event?.bind(baseLogger),
      flush: baseLogger.flush?.bind(baseLogger),
    };

    this.launcherMetadata = dependencies.launcherMetadata;
    if (DEFER_RUN_WORKFLOW_GRAPH in dependencies) {
      this.parser = dependencies.parser as WorkflowParserService;
      this.serviceManager = dependencies.serviceManager as BackgroundServiceManager;
      this.stepRunner = dependencies.stepRunner as StepRunnerService;
      this.registry = dependencies.registry as WorkflowRegistryService;
      this.runDirectoryService = dependencies.runDirectoryService as RunDirectoryService;
      this.jobRunner = dependencies.jobRunner as JobRunnerService;
      this.triggerService = dependencies.triggerService as TriggerService;
      this.repairService = dependencies.repairService as WorkflowRepairService;
    } else {
      this.parser = dependencies.parser ?? new WorkflowParserService(this.runtime);
      this.serviceManager = dependencies.serviceManager ?? new BackgroundServiceManager(this.runtime, this.logger);
      // The two `undefined`s keep the control-file watcher and
      // run-directory service on their own defaults; only terminal ownership,
      // the host executor and the secret resolver are being set here.
      this.stepRunner =
        dependencies.stepRunner ??
        new StepRunnerService(
          this.runtime,
          this.parser,
          this.logger,
          undefined,
          dependencies.ownsTerminal,
          dependencies.stepExecutor,
          dependencies.resolveSecrets,
          dependencies.invocation,
        );
      this.registry = dependencies.registry ?? new WorkflowRegistryService(this.runtime);
      this.runDirectoryService =
        dependencies.runDirectoryService ?? new RunDirectoryService(this.runtime, this.registry.writeCoordinator);
      this.jobRunner =
        dependencies.jobRunner ??
        new JobRunnerService(this.runtime, this.parser, this.stepRunner, this.logger, this.runDirectoryService);
      this.triggerService =
        dependencies.triggerService ?? new TriggerService(this.runtime, this.stepRunner, this.logger);
      this.repairService = dependencies.repairService ?? new WorkflowRepairService(this.runtime);
    }
    this.resolveIdentity = dependencies.resolveIdentity;
    this.identityWorkspaceId = dependencies.identityWorkspaceId;
    this.allocationExecution = {
      custom: dependencies.stepExecutor?.custom !== undefined,
      commandExecution: dependencies.stepExecutor?.command !== undefined,
    };
  }

  private resolveInvocation(): WorkflowInvocation {
    return this.invocation ?? this.runtime.invocation ?? createUnmountedWorkflowInvocation();
  }

  /**
   * Run the workflow from trigger preparation through cleanup.
   */
  async run(input: RunWorkflowInput): Promise<RunWorkflowResult> {
    return runWorkflowBoundary(this.resolveInvocation(), 'workflow.run', this.runEffect(input));
  }

  /**
   * Effect-native workflow execution entrypoint with typed failures.
   */
  runEffect(
    input: RunWorkflowInput,
  ): Effect.Effect<RunWorkflowResult, WorkflowConfigurationError | WorkflowBoundaryFailure> {
    return Effect.gen({ self: this }, function* () {
      if ('cliAgent' in input) {
        return yield* new WorkflowConfigurationError({
          message: 'cliAgent is retired. Use runner explicitly.',
          code: 'CLI_AGENT_RETIRED',
        });
      }
      this.stepRunner.resetInterruption();
      this.triggerService.resetInterruption();
      this.outputLines = [];
      this.interruptedSignal = null;
      const dryRun = input.dryRun ?? false;
      const continueOnError = input.continueOnError ?? false;
      let isCleaningUp = false;

      const cleanup = (signal: WorkflowSignal) => {
        if (isCleaningUp) {
          return;
        }
        isCleaningUp = true;
        this.interrupt(signal);
      };
      const lifecycle = Effect.gen({ self: this }, function* () {
        // LIFO: remove signal handlers, drain services, then flush their logs.
        yield* Effect.addFinalizer(() => Effect.promise(async () => this.logger.flush?.()));
        yield* Effect.addFinalizer(() => Effect.promise(() => this.serviceManager.stopAll()));
        if (this.#ownsProcessSignals) {
          for (const signal of [INTERRUPT_SIGNAL, TERMINATE_SIGNAL, HANGUP_SIGNAL] as const) {
            yield* Effect.acquireRelease(
              Effect.sync(() => this.runtime.workflowHost.onSignal(signal, () => cleanup(signal))),
              (off) => Effect.sync(off),
            );
          }
        }
        // The engine handles shutdown and explicit stop separately. Do not tear down
        // its services until the in-flight run has acknowledged its final state.
        return yield* Effect.uninterruptible(
          workflowPromise(() =>
            runWorkflowSpan(this.logger, 'workflow.run', {}, () =>
              this.#executeWorkflow(input, dryRun, continueOnError),
            ),
          ),
        ).pipe(
          Effect.catchIf(
            (error) => workflowBoundaryCause(error) instanceof WorkflowInterruptedError || this.isInterrupted(),
            () => Effect.succeed(this.createInterruptedResult()),
          ),
        );
      });
      return yield* Effect.scoped(lifecycle);
    });
  }

  /**
   * Trigger the same interruption cleanup path used by process signal handlers.
   *
   * The optional context records where shutdown started so subsequent
   * `WorkflowInterruptedError` instances carry structured diagnostics.
   */
  interrupt(signal: WorkflowSignal, context: WorkflowInterruptContext = { phase: WORKFLOW_PHASE }): void {
    if (this.interruptedSignal) {
      return;
    }

    this.interruptedSignal = signal;
    const contextSuffix = context.phase === WORKFLOW_PHASE ? '' : ` (${context.phase})`;
    this.logger.info(`\n\n${YELLOW}${BOLD}Interrupted, shutting down...${RESET}${contextSuffix}`);
    // SIGHUP can be ignored by non-interactive shells. Record the original signal,
    // but use SIGTERM so the active process tree shuts down reliably.
    const shutdownSignal = signal === HANGUP_SIGNAL ? TERMINATE_SIGNAL : signal;
    this.triggerService.abortActivePrompt(shutdownSignal);
    this.stepRunner.stopActiveStep(shutdownSignal);

    void this.serviceManager.stopAll();
  }

  /**
   * Check whether workflow shutdown has been requested.
   */
  private isInterrupted(): boolean {
    return (
      this.interruptedSignal === INTERRUPT_SIGNAL ||
      this.interruptedSignal === TERMINATE_SIGNAL ||
      this.interruptedSignal === HANGUP_SIGNAL
    );
  }

  /**
   * Build the standard process-style result for an interrupted workflow run.
   */
  private createInterruptedResult(): RunWorkflowResult {
    return { exitCode: INTERRUPTED_EXIT_CODE, output: this.outputLines.join('\n') };
  }

  /**
   * Extract the restart-from job name from fix.md YAML frontmatter.
   * Returns the parsed target and any invalid target for caller logging.
   */
  private parseFixRestartFrom(
    fixContent: string,
    jobOrder: string[],
    allowTerminalStop: boolean,
  ): {
    restartFrom?: string;
    invalidTarget?: string;
    terminal?: boolean;
    terminalRequested?: boolean;
  } {
    let requestedTarget: string | undefined;
    let requestedStatus: string | undefined;
    if (fixContent.startsWith(FIX_FRONTMATTER_DELIMITER)) {
      const endIndex = fixContent.indexOf(FIX_FRONTMATTER_DELIMITER, FIX_FRONTMATTER_DELIMITER.length);
      if (endIndex >= 0) {
        const frontmatter = fixContent.slice(FIX_FRONTMATTER_DELIMITER.length, endIndex);
        for (const line of frontmatter.split('\n')) {
          const separatorIndex = line.indexOf(':');
          if (separatorIndex < 0) {
            continue;
          }
          const key = line.slice(0, separatorIndex).trim().toLowerCase();
          if (key === FIX_RESTART_FROM_KEY) {
            requestedTarget = line.slice(separatorIndex + 1).trim();
          }
          if (key === FIX_STATUS_KEY) {
            requestedStatus = line.slice(separatorIndex + 1).trim();
          }
        }
      }
    }

    const normalizedTarget = requestedTarget?.toLowerCase();
    const terminalRequested =
      requestedStatus?.toLowerCase() === FIX_TERMINAL_TARGET || normalizedTarget === FIX_TERMINAL_TARGET;
    if (terminalRequested && allowTerminalStop) {
      return { terminal: true, terminalRequested: true };
    }

    if (normalizedTarget && normalizedTarget !== FIX_TERMINAL_TARGET) {
      const exactMatch = jobOrder.find((jobName) => jobName.toLowerCase() === normalizedTarget);
      if (exactMatch) {
        return { restartFrom: exactMatch, terminalRequested };
      }
    }

    const normalizedFixContent = fixContent.toLowerCase();
    const contentMatch = jobOrder
      .map((jobName, order) => ({
        index: normalizedFixContent.indexOf(jobName.toLowerCase()),
        jobName,
        order,
      }))
      .filter((candidate) => candidate.index >= 0)
      .sort(
        (left, right) =>
          left.index - right.index || right.jobName.length - left.jobName.length || left.order - right.order,
      )[0];

    if (contentMatch) {
      return { restartFrom: contentMatch.jobName, terminalRequested };
    }

    if (requestedTarget && normalizedTarget !== FIX_TERMINAL_TARGET) {
      return { invalidTarget: requestedTarget, terminalRequested };
    }

    return { terminalRequested };
  }

  /**
   * Extract the proceed-to job name from proceed.md YAML frontmatter.
   *
   * Frontmatter only, with no fall back to job names mentioned in the body the
   * way fix.md routing does. A mis-routed restart costs re-run time; a
   * mis-routed forward jump silently drops jobs that were supposed to run, so a
   * request this parser cannot read exactly is one the caller should ignore.
   */
  private parseProceedTo(proceedContent: string, jobOrder: string[]): { target?: string; invalidTarget?: string } {
    let requestedTarget: string | undefined;
    if (proceedContent.startsWith(FIX_FRONTMATTER_DELIMITER)) {
      const endIndex = proceedContent.indexOf(FIX_FRONTMATTER_DELIMITER, FIX_FRONTMATTER_DELIMITER.length);
      if (endIndex >= 0) {
        const frontmatter = proceedContent.slice(FIX_FRONTMATTER_DELIMITER.length, endIndex);
        for (const line of frontmatter.split('\n')) {
          const separatorIndex = line.indexOf(':');
          if (separatorIndex < 0) {
            continue;
          }
          if (line.slice(0, separatorIndex).trim().toLowerCase() === PROCEED_TO_KEY) {
            requestedTarget = line.slice(separatorIndex + 1).trim();
          }
        }
      }
    }

    if (!requestedTarget) {
      return {};
    }

    const normalizedTarget = requestedTarget.toLowerCase();
    const exactMatch = jobOrder.find((jobName) => jobName.toLowerCase() === normalizedTarget);
    return exactMatch ? { target: exactMatch } : { invalidTarget: requestedTarget };
  }

  /**
   * Check whether a file-system path exists while preserving non-ENOENT errors.
   */
  private async pathExists(path: string): Promise<boolean> {
    try {
      getOrThrow(await this.runtime.fs.fileInfo(path, this.runtime.ioContext));
      return true;
    } catch (error) {
      if (['ENOENT', 'not_found'].includes(String((error as { code?: string }).code))) {
        return false;
      }
      throw error;
    }
  }

  /** Start in authored order. Cleanup services must still start on an interrupted run. */
  private startPhaseServicesEffect(
    services: NonNullable<import('../../schemas/workflowEngine').PreBlock['services']>,
    baseEnv: Record<string, string>,
    options: { workflowDir: string; dryRun: boolean; continueOnError: boolean },
    phase: 'pre' | 'post',
  ): Effect.Effect<boolean, WorkflowBoundaryFailure> {
    return Effect.gen({ self: this }, function* () {
      for (const service of services) {
        const started = yield* workflowPromise(() =>
          this.serviceManager.startService(service, baseEnv, options.workflowDir, options.dryRun),
        );
        if (!started || !service['ready-check'] || options.dryRun) continue;
        const ready = yield* workflowPromise(() =>
          this.serviceManager.waitForServiceReady(
            service,
            options.workflowDir,
            baseEnv,
            () => phase === 'pre' && this.interruptedSignal !== null,
          ),
        );
        if (phase === 'pre' && this.isInterrupted()) return false;
        if (!ready && !options.continueOnError) {
          if (phase === 'pre') yield* workflowPromise(() => this.serviceManager.stopAll());
          return false;
        }
      }
      if (!options.dryRun && this.serviceManager.getRunningServices().length > 0) {
        yield* Effect.sleep(SERVICE_STARTUP_DELAY_MS);
      }
      return true;
    });
  }

  /**
   * Hand the step runner the workflow's command templates and what the launch
   * selected, refusing unsupported commands before anything runs.
   */
  private useCommandSelection(workflow: Workflow, input: RunWorkflowInput): void {
    if (input.command !== undefined) {
      const offered = compatibleCommands(
        collectReachableExecution(workflow, { job: input.recovery ? input.recovery.originalJob : input.job }),
      );
      if (!offered?.includes(input.command)) {
        throw new WorkflowConfigurationError({
          message: offered
            ? `Command "${input.command}" is not offered by every templated step (offered: ${offered.join(', ') || 'none in common'}).`
            : `Command "${input.command}" was selected, but no step of this workflow is templated.`,
          code: 'UNSUPPORTED_COMMAND',
        });
      }
    }
    this.stepRunner.useCommandTemplates({
      commands: workflow.commands,
      choices: workflow.choices,
      command: input.command,
      choice: input.choice,
      profile: input.profile,
    });
  }

  private resolveRunner(input: RunWorkflowInput, workflow?: Workflow): string | undefined {
    return input.runner ?? workflow?.runner;
  }

  /**
   * Execute the workflow after signal handlers are installed.
   */
  async prepareAllocation(input: RunWorkflowInput): Promise<PoWorkflowAllocation | undefined> {
    // A recovery admits against the definition it will run: its saved one, or the file Help mode adopts.
    const saved = input.recovery?.definition ?? input.definition;
    const pinned = input.recovery === undefined && input.definition !== undefined;
    const path = resolve(this.runtime.cwd, input.workflowPath);
    const adopts =
      input.authorizeRegistration === undefined &&
      (input.recovery?.adoptDefinition === true || input.helpActive?.() === true);
    const workflow =
      saved && (pinned || !adopts || !(await this.pathExists(path)))
        ? structuredClone(saved)
        : await this.parser.parseWorkflowFile(path);
    // Before any claim or process cleanup, so a refused edit costs nothing.
    this.assertRecoveryEdit(input, workflow);
    return this.admitAllocationForWorkflow(input, workflow);
  }

  /**
   * What an edit a recovery picks up may change. The restart job must still be in the edited job order, and a run
   * with an active repair keeps its definition. With edit checks on, every job before the restart job must already
   * have been before it, so no new prerequisite is skipped. Edits from the restart job on are always allowed.
   */
  private assertRecoveryEdit(input: RunWorkflowInput, candidate: Workflow): void {
    const recovery = input.recovery;
    if (!recovery?.startJob) return;
    const restart = recovery.startJob;
    const changed =
      recovery.approvedRevision !== undefined &&
      workflowDefinitionRevision(this.parser.selectRunner(candidate, this.resolveRunner(input, candidate))) !==
        recovery.approvedRevision;
    if (changed && recovery.activeRepairId) {
      throw new WorkflowRecoveryError({
        message: RECOVERY_EDIT_ACTIVE_REPAIR_TEXT,
        code: 'RECOVERY_EDIT_ACTIVE_REPAIR',
      });
    }
    const target = recovery.originalJob ?? null;
    const order = this.parser.resolveJobOrder(candidate.jobs, target);
    const index = order.indexOf(restart);
    if (index < 0) {
      throw new WorkflowRecoveryError({
        message: formatMessage(RECOVERY_EDIT_MISSING_JOB_TEXT, { job: restart }),
        code: 'RECOVERY_EDIT_MISSING_JOB',
      });
    }
    const baseline = recovery.definition;
    if (!changed || baseline === undefined) return;
    const before = this.parser.resolveJobOrder(baseline.jobs, target);
    const savedPrefix = new Set(before.slice(0, Math.max(before.indexOf(restart), 0)));
    const added = order.slice(0, index).filter((job) => !savedPrefix.has(job));
    if (added.length === 0) return;
    const policy = recovery.editPolicy;
    if (policy?.checkEdits) {
      const unread =
        policy.source === 'unreadable'
          ? formatMessage(RECOVERY_EDIT_UNREADABLE_TEXT, { error: policy.error ?? '' })
          : '';
      throw new WorkflowRecoveryError({
        message: `${formatMessage(RECOVERY_EDIT_CHECKED_TEXT, { job: restart, jobs: added.join(', ') })}${unread}`,
        code: 'RECOVERY_EDIT_DISALLOWED',
      });
    }
    this.logger.info(formatMessage(RECOVERY_EDIT_UNCHECKED_TEXT, { job: restart, jobs: added.join(', ') }));
  }

  private async admitAllocationForWorkflow(
    input: RunWorkflowInput,
    workflow: Workflow,
  ): Promise<PoWorkflowAllocation | undefined> {
    const expected = input.allocation ?? input.admission?.allocation;
    const definition =
      expected?.requirements.definition ??
      workflowDefinitionRef(resolve(this.runtime.cwd, input.workflowPath), this.runtime.cwd, this.runtime.library);
    const target = input.recovery ? input.recovery.originalJob : input.job;
    const jobs = this.parser.resolveJobOrder(workflow.jobs, target ?? null);
    const requirements = workflowIdentityRequirements(workflow, definition, jobs);
    // Roleless local runs need no allocation reference, including paths outside this runtime cwd.
    if (!requirements.roles.length && input.assignments === undefined && expected === undefined) return undefined;
    if (requirements.roles.length) {
      if (input.profile !== undefined)
        throw new WorkflowConfigurationError({
          message: 'A launch profile cannot override explicit workflow role assignments.',
          code: 'PROFILE_ROLE_OVERRIDE',
        });
      if (input.recovery && expected === undefined)
        throw new WorkflowRecoveryError({
          message:
            'Legacy role-bound run has no explicit allocation. Use an approved revision-checked repair or launch fresh.',
          code: 'LEGACY_ALLOCATION_MISSING',
        });
      assertWorkflowAllocationExecution(
        { ...workflow, jobs: Object.fromEntries(jobs.map((job) => [job, workflow.jobs[job]!])) },
        { ...this.allocationExecution, command: input.command, runner: this.resolveRunner(input, workflow) },
      );
    }
    return admitWorkflowAllocation({
      requirements,
      assignments: input.assignments,
      expected,
      workspaceId: this.identityWorkspaceId,
      resolver: this.resolveIdentity,
    });
  }

  async #executeWorkflow(
    input: RunWorkflowInput,
    dryRun: boolean,
    continueOnError: boolean,
  ): Promise<RunWorkflowResult> {
    const workflowPath = resolve(this.runtime.cwd, input.workflowPath);
    // A recovery runs its saved definition; Help mode adopts the file instead, and that becomes the saved one.
    // A pinned launch definition is never replaced by this checkout's copy.
    let saved = input.recovery?.definition ?? input.definition;
    const pinned = input.recovery === undefined && input.definition !== undefined;
    // An owner's recovery adopts the file once, here at its start; Help mode adopts it at every reload.
    let adopting = input.recovery?.adoptDefinition === true;
    // A member grant covers one definition, even while Help mode is active.
    const adopts = (): boolean =>
      input.authorizeRegistration === undefined && (adopting || input.helpActive?.() === true);
    const readDefinition = async (path: string): Promise<Workflow> => {
      if (saved && (pinned || !adopts() || !(await this.pathExists(path)))) return structuredClone(saved);
      const parsed = await this.parser.parseWorkflowFile(path);
      if (saved) saved = structuredClone(parsed);
      return parsed;
    };
    const parsedWorkflow = await readDefinition(workflowPath);
    // Again at execution, before registration or `pre:`: the file may have changed since the preflight.
    this.assertRecoveryEdit(input, parsedWorkflow);
    const runner = this.resolveRunner(input, parsedWorkflow);
    let workflow = this.parser.selectRunner(parsedWorkflow, runner);
    // The last definition this run was allowed to execute. A recovery starts from the failed
    // generation's revision; a legacy record without one has nothing to compare and skips the check.
    let approvedRevision = input.recovery?.approvedRevision ?? workflowDefinitionRevision(workflow);
    const hydrate = input.recovery?.hydrate;
    // Handed to the parked job's first run only; a fix loop or a later job starts afresh.
    let pendingResume = hydrate;
    let parkedWait: WorkflowRunWait | undefined;
    /** An unchanged definition passes; a changed one is adopted by an owner's recovery or while Help mode is on. */
    const admitDefinition = (candidate: Workflow): boolean => {
      const revision = workflowDefinitionRevision(candidate);
      if (revision === approvedRevision) return true;
      if (!adopts()) return false;
      approvedRevision = revision;
      return true;
    };
    if (input.recovery && !admitDefinition(workflow)) {
      throw new WorkflowRecoveryError({
        message: WORKFLOW_DEFINITION_CHANGED_TEXT,
        code: 'WORKFLOW_DEFINITION_CHANGED',
      });
    }
    adopting = false;
    const selection = { job: input.recovery ? input.recovery.originalJob : input.job, runner, command: input.command };
    const { choiceName, warnings } = resolveWorkflowChoice({
      choices: workflow.choices,
      launchChoice: input.choice,
      location: 'launch.choice',
    });
    const localWarnings = collectSteps(collectReachableExecution(workflow, selection)).flatMap(({ step }) => {
      if (!Array.isArray(step.interactiveRun)) return [];
      const offered = step.interactiveRun;
      const selected = resolveStepCommand({
        offered,
        commands: workflow.commands,
        requestedCommand: input.command,
        requestedRunner: offered.some((ref) => ref.command === runner) ? runner : undefined,
        preferInProcess: this.runtime.workflowHost.platform === 'edge' || this.runtime.shell === undefined,
      });
      if ('error' in selected) return [];
      const { entry, declared } = selected;
      const resolved = resolveWorkflowChoice({
        entryChoice: entry.choice,
        stepChoice: step.choice,
        launchChoice: choiceName,
        choices: workflow.choices,
        location: entry.choice === undefined ? 'step.choice' : 'interactiveRun.choice',
      });
      const config = resolveEffectiveRunConfig({
        stepRunConfig: step.runConfig,
        entryRunConfig: entry.runConfig,
        choiceRunConfig: choiceSettings(resolved.choice, entry.command),
        implicitStepPreset: commandTemplateOf(declared).inProcess
          ? this.runtime.workflowHost.implicitStepPreset
          : undefined,
      });
      return [...resolved.warnings, ...config.warnings];
    });
    const selectionWarnings = summarizeSelectionWarnings([
      ...(warnings.length ? warnings : (input.recovery?.selectionWarnings ?? [])),
      ...localWarnings,
    ]);
    const warningFields = selectionWarnings?.length ? { selectionWarnings } : {};
    input = { ...input, choice: choiceName };
    this.useCommandSelection(workflow, input);
    // Before any effect: a host without a shell refuses what needs one, with a typed error.
    assertShellCapability(workflow, this.runtime, selection);
    const allocation = await this.admitAllocationForWorkflow(input, parsedWorkflow);
    const admitAllocation = async (record: WorkflowRunRecord) => {
      const savedDefinition = record.configuration?.workflow as Workflow | undefined;
      const bindings = {
        workflowPath: record.workflowPath,
        job: record.job,
        allocation: record.allocation,
        admission: record.admission,
        assignments: record.allocation?.assignments,
        runner: record.runner,
        command: record.command,
        profile: record.profile,
      };
      // Allocation pins the pre-runner definition. Older snapshots with a runner overlay still need the file.
      const expected = record.allocation ?? record.admission?.allocation;
      if (
        savedDefinition &&
        (!expected || workflowDefinitionRevision(savedDefinition) === expected.requirements.revision)
      )
        await this.admitAllocationForWorkflow(bindings, savedDefinition);
      else await this.prepareAllocation(bindings);
    };
    // Allocation-owned global phases have no profile; the launcher selection is never reused.
    const noProfile = allocation
      ? { profile: null, identity: { kind: 'none' as const }, allocation }
      : input.team !== undefined || workflow.team !== undefined
        ? { profile: null }
        : {};
    let registryRun: WorkflowRunHandle | null = null;
    const requireCodeMode = () =>
      input.recovery?.requireCodeMode ||
      workflow.tools !== undefined ||
      Object.values(collectReachableExecution(workflow, selection).jobs).some((job) => job.tools !== undefined);
    const configuration = () => ({
      ...(requireCodeMode() ? { requireCodeMode: true } : {}),
      workflow: structuredClone(workflow),
      revision: workflowDefinitionRevision(workflow),
    });
    let policyAuthorized = input.admission?.binding === undefined;
    let registrationAuthorized = input.authorizeRegistration === undefined || dryRun;
    // Declared out here because post cleanup runs in the `finally` below, and it
    // is a phase readers care about: it is where a dispatch run releases its lock.
    let progress: WorkflowProgressService | undefined;
    let result: RunWorkflowResult | null = null;
    let runError: unknown = null;
    let workflowDir = dirname(workflowPath);
    let failedJob: string | undefined;
    let failureReason: string | undefined;
    let persistedFixLoopCycle: number | undefined = input.recovery?.fixLoopCycle;
    let activeJob: string | undefined;
    let activeRepair: WorkflowRepairRecord | null = null;
    const dryRunPromptAssemblies: DryRunPromptAssembly[] = [];
    const inputs = new Map<string, string>();
    const secrets = input.secretFile ? await this.parser.loadSecrets(input.secretFile) : new Map<string, string>();
    const workflowEnv: Record<string, string> = {};
    let runEnvironmentBinding: WorkflowEnvironmentBinding | undefined = input.environmentBinding;
    let environmentInterrupted = false;
    let environmentInterruptReason: string | undefined;
    let unsubscribeEnvironment: (() => void) | undefined;
    const assertRunEnvironment = async (): Promise<void> => {
      if (environmentInterrupted) {
        throw new WorkflowInterruptedError({
          signal: TERMINATE_SIGNAL,
          cause: new Error(environmentInterruptReason ?? 'Session environment changed.'),
        });
      }
      if (runEnvironmentBinding === undefined) return;
      try {
        await assertWorkflowEnvironment(this.runtime, runEnvironmentBinding, {
          signal: this.runtime.workflowSignal,
        });
      } catch (error) {
        if (isWorkflowEnvironmentError(error)) {
          environmentInterrupted = true;
          environmentInterruptReason ??= error.message;
          this.triggerService.abortActivePrompt(TERMINATE_SIGNAL);
          this.stepRunner.stopActiveStep(TERMINATE_SIGNAL);
        }
        throw error;
      }
    };
    const persistExecutionCursor = async (patch: Partial<WorkflowExecutionCursor>): Promise<void> => {
      if (!registryRun) return;
      try {
        await this.registry.updateExecutionCursor(registryRun, patch);
      } catch (error) {
        this.logger.warn(
          `${YELLOW}${BOLD}Workflow cursor update skipped${RESET}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };
    const onStepStarted = async (
      stepName: string,
      index: number,
      _total: number,
      matrixIndex?: number,
      attempt?: number,
    ): Promise<void> => {
      await persistExecutionCursor({
        attempt,
        job: activeJob,
        matrixIndex,
        phase: activeJob ? 'step' : (workflowEnv[WORKFLOW_PHASE_ENV] ?? 'step'),
        resumeMode: 'continue-next',
        stepIndex: index,
        stepName,
      });
    };
    const onExecutionStateChange = async (state: 'paused' | 'resumed', stepName: string): Promise<void> => {
      await persistExecutionCursor({
        job: activeJob,
        phase: activeJob ? 'step' : (workflowEnv[WORKFLOW_PHASE_ENV] ?? 'step'),
        stepName,
      });
      await this.logger.event?.('info', `workflow.run.${state}`, {
        attributes: this.buildLifecycleAttributes(workflowEnv, {
          'workflow.step.name': stepName,
        }),
      });
    };

    try {
      // Resolve inputs with defaults
      const inputDefs = workflow.on?.[TRIGGER_WORKFLOW_DISPATCH]?.inputs || {};
      for (const [key, value] of Object.entries(applyWorkflowInputDefaults(inputDefs, input.inputs)))
        inputs.set(key, value);

      // Build workflow env
      if (workflow.env) {
        for (const [key, val] of Object.entries(workflow.env)) {
          workflowEnv[key] = String(val);
        }
      }
      if (input.env) {
        for (const [key, val] of Object.entries(input.env)) {
          workflowEnv[key] = val;
        }
      }
      if (runner) {
        workflowEnv.WORKFLOW_RUNNER = runner;
        workflowEnv.WORKFLOW_CLI_AGENT = runner;
      }
      if (input.command) workflowEnv.WORKFLOW_COMMAND = input.command;
      if (choiceName !== undefined) workflowEnv.WORKFLOW_CHOICE = choiceName;
      else delete workflowEnv.WORKFLOW_CHOICE;

      // Resolve the repo root from workflow path. A stored workflow is a row beside the repository, not a file in a
      // checkout, so its run works in the session's own directory.
      if (librarySourceOf(workflowPath, this.runtime.library)) workflowDir = this.runtime.cwd;
      let candidate = workflowDir;
      while (candidate !== '/') {
        if (await this.pathExists(resolve(candidate, GIT_DIRNAME))) {
          workflowDir = candidate;
          break;
        }
        candidate = dirname(candidate);
      }
      const workflowPathFromRoot = relative(workflowDir, workflowPath);
      const currentWorkflowPath = async () => {
        const workflowPathInCurrentDir = resolve(workflowDir, workflowPathFromRoot);
        return (await this.pathExists(workflowPathInCurrentDir)) ? workflowPathInCurrentDir : workflowPath;
      };

      const resolvedWorkspace = this.registry.resolveWorkspace(input.workspace, workflow.workspace);
      await this.registry.reconcileStaleRuns(resolvedWorkspace);

      // Capacity check: enforce max-workflows before creating a run
      const maxWorkflows = workflow['max-workflows'];
      // A parked run resuming is the same run, not another one.
      if (maxWorkflows && hydrate === undefined) {
        const running = await this.registry.countRunningWorkflows(resolvedWorkspace);
        if (running >= maxWorkflows) {
          throw new WorkflowCapacityError({ workspace: resolvedWorkspace, running, max: maxWorkflows });
        }
      }

      const workflowDescription = await this.readWorkflowDescription(workflowPath);
      const baseName = input.name || workflow.name || basename(workflowPath);
      // The readable words can repeat; a new unnamed run must not be mistaken for recovery.
      const workflowName = input.name
        ? baseName
        : `${baseName}-${this.parser.generateHumanReadableId()}-${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
      const workflowId = basename(workflowPath, extname(workflowPath));
      if (input.environmentBinding !== undefined || hydrate !== undefined) {
        await assertWorkflowEnvironment(this.runtime, input.environmentBinding, {
          requireBinding: hydrate !== undefined,
          signal: this.runtime.workflowSignal,
        });
        if (input.environmentBinding !== undefined) {
          const boundEnv = await resolveBoundWorkflowEnvironment(
            this.runtime,
            input.environmentBinding,
            this.runtime.workflowSignal,
          );
          for (const [key, value] of Object.entries(boundEnv)) {
            if (value !== undefined && this.runtime.baseEnvironment[key] !== value && !(key in workflowEnv)) {
              workflowEnv[key] = value;
            }
          }
        }
      } else if (this.runtime.environment?.isAvailable()) {
        const captured = await captureWorkflowEnvironment(this.runtime, this.runtime.workflowSignal);
        runEnvironmentBinding = captured.binding;
        for (const [key, value] of Object.entries(captured.environment)) {
          if (value !== undefined && this.runtime.baseEnvironment[key] !== value && !(key in workflowEnv)) {
            workflowEnv[key] = value;
          }
        }
      }
      if (runEnvironmentBinding !== undefined && this.runtime.environment) {
        let checking = false;
        unsubscribeEnvironment = this.runtime.environment.subscribe(() => {
          if (checking || environmentInterrupted) return;
          checking = true;
          void assertRunEnvironment()
            .catch((error: unknown) => {
              // Environment failures and the interrupt they cause are already recorded by assertRunEnvironment,
              // which signalled active work to stop. Anything else is unexpected, so report it.
              if (isWorkflowEnvironmentError(error) || error instanceof WorkflowInterruptedError) return;
              this.logger.warn(
                `Workflow environment check failed: ${error instanceof Error ? error.message : String(error)}`,
              );
            })
            .finally(() => {
              checking = false;
            });
        });
      }
      if (dryRun && input.recovery) {
        registryRun = await this.createRecoveryDryRunHandle(input, resolvedWorkspace);
      } else {
        const launch = {
          activeRepairId: input.recovery?.activeRepairId,
          admission: input.admission,
          configuration: configuration(),
          continueOnError: input.continueOnError,
          displayName: workflowName,
          dryRun,
          env: input.env,
          ...(runEnvironmentBinding === undefined ? {} : { environmentBinding: runEnvironmentBinding }),
          inputs: input.inputs,
          job: input.recovery ? input.recovery.originalJob : input.job,
          launcher: this.launcherMetadata ?? (await this.resolveLauncherMetadata()),
          prompt: input.prompt,
          recoveryClaimId: input.recovery?.claimId,
          recoveryPreviousRunId: input.recovery?.previousRunId,
          recoveries: input.recovery?.recoveries,
          runner,
          command: input.command,
          choice: choiceName,
          ...warningFields,
          profile: input.profile,
          ...(input.authorizeRegistration ? { team: input.team } : {}),
          allocation,
          runDirectory: workflow['run-directory'],
          secretFile: input.secretFile,
          workflowPath,
          workflowId,
          workflowName: workflow.name ?? workflowId,
          ...(workflowDescription === undefined ? {} : { workflowDescription }),
          workflowWorkspace: workflow.workspace,
          workspace: input.workspace,
        };
        const fingerprint =
          !dryRun && input.authorizeRegistration
            ? workflowLaunchFingerprint({ ...launch, workspace: resolvedWorkspace })
            : undefined;
        registryRun = await this.registry.createRun(launch);
        if (!dryRun && input.admission?.binding) {
          const admitted = await this.registry.authorizeExecution(registryRun, false, admitAllocation);
          Object.assign(workflowEnv, admitted.admission?.environment);
          policyAuthorized = true;
        }
        if (fingerprint !== undefined && input.authorizeRegistration) {
          await input.authorizeRegistration(registryRun.runId, fingerprint);
          registrationAuthorized = true;
        }
      }
      if (input.recovery?.activeRepairId && !dryRun) {
        activeRepair = await this.repairService.readRepair(registryRun.runDir, input.recovery.activeRepairId);
      }

      const runBinding: StepRunBinding = {
        registry: this.registry,
        handle: registryRun,
        ephemeral: dryRun && input.recovery !== undefined,
        admitAllocation,
        ...(runEnvironmentBinding === undefined ? {} : { environmentBinding: runEnvironmentBinding }),
      };
      workflowEnv.WORKFLOW_RUN_DIR = registryRun.runDir;
      workflowEnv.WORKFLOW_RUN_ID = registryRun.runId;
      workflowEnv.WORKFLOW_RUN_KEY = registryRun.runKey;
      workflowEnv.WORKFLOW_ID = workflowId;
      workflowEnv.WORKFLOW_NAME = workflow.name ?? workflowId;
      workflowEnv.WORKFLOW_WORKSPACE = registryRun.workspace;
      workflowEnv[WORKFLOW_PHASE_ENV] = 'trigger';
      await assertRunEnvironment();
      await this.runDirectoryService.materialize(registryRun.runDir, workflow['run-directory'], dryRun);
      if (!dryRun) {
        input.onRegistered?.({
          ...warningFields,
          runKey: registryRun.runKey,
          runId: registryRun.runId,
          workspace: registryRun.workspace,
          runDir: registryRun.runDir,
          displayName: registryRun.displayName,
          ...configuration(),
        });
      }
      await this.logger.event?.('info', 'workflow.run.started', {
        attributes: this.buildLifecycleAttributes(workflowEnv, {
          'workflow.display_name': registryRun.displayName,
          'workflow.runner': runner ?? 'default',
        }),
      });
      if (workflowEnv.CONTEXT_FILE) {
        workflowEnv.CONTEXT_FILE = registryRun.contextPath;
        workflowEnv.CHANGELOG_FILE = registryRun.changelogPath;
      }

      // Print header
      this.logger.info(`${BOLD}${'═'.repeat(60)}${RESET}`);
      this.logger.info(`   ${BOLD}run-workflow${RESET} - ${registryRun.displayName}`);
      this.logger.info(`${BOLD}${'═'.repeat(60)}${RESET}`);
      this.logger.info(`   File:      ${workflowPath}`);
      this.logger.info(`   Workspace: ${registryRun.workspace || DEFAULT_WORKSPACE}`);
      this.logger.info(`   Run Dir:   ${registryRun.runDir}`);
      if (workflow['run-directory']) {
        this.logger.info(`   Run Files: ${workflow['run-directory'].entries.length} declared entries`);
      }
      this.logger.info(`   CWD:       ${workflowDir}`);
      if (inputs.size > 0) {
        this.logger.info(`   Inputs:    ${[...inputs.entries()].map(([k, v]) => `${k}=${v}`).join(', ')}`);
      }
      if (secrets.size > 0) {
        this.logger.info(`   Secrets:   ${[...secrets.keys()].join(', ')}`);
      }
      if (input.job) {
        this.logger.info(`   Target:    ${input.job}`);
      }
      if (runner) {
        this.logger.info(`   Runner:    ${runner}`);
      }
      if (workflow.pre) {
        const svcCount = workflow.pre.services?.length || 0;
        const stepCount = workflow.pre.steps?.length || 0;
        this.logger.info(`   Pre:       ${svcCount} service(s), ${stepCount} setup step(s)`);
      }
      if (workflow.post) {
        const svcCount = workflow.post.services?.length || 0;
        const stepCount = workflow.post.steps?.length || 0;
        this.logger.info(`   Post:      ${svcCount} service(s), ${stepCount} cleanup step(s)`);
      }
      const triggerType =
        workflow.on && TRIGGER_USER_PROMPT in workflow.on
          ? TRIGGER_USER_PROMPT
          : workflow.on?.[TRIGGER_AGENT_DECISION]
            ? TRIGGER_AGENT_DECISION
            : TRIGGER_WORKFLOW_DISPATCH;
      this.logger.info(`   Trigger:   ${triggerType}`);
      this.logger.info(`   Mode:      ${dryRun ? 'dry-run' : 'execute'}`);
      this.logger.info(`${BOLD}${'═'.repeat(60)}${RESET}`);

      // Handle user_prompt trigger
      // A resumed run already passed its triggers.
      if (hydrate === undefined) await assertRunEnvironment();
      const promptOk =
        hydrate !== undefined ||
        (await this.triggerService.handleUserPrompt(workflow, input.prompt || null, workflowEnv, dryRun));
      if (!promptOk) {
        if (this.isInterrupted()) {
          result = this.createInterruptedResult();
          return { ...result, ...warningFields };
        }
        this.logger.error(`\n${RED}${BOLD}${WORKFLOW_ABORTED_PROMPT_TEXT}${RESET}`);
        result = { exitCode: WORKFLOW_FAILED_EXIT_CODE, output: this.outputLines.join('\n') };
        return { ...result, ...warningFields };
      }

      // Handle agent_decision trigger
      if (hydrate === undefined) await assertRunEnvironment();
      const decisionOk =
        hydrate !== undefined ||
        (await this.triggerService.handleAgentDecision(
          workflow,
          workflowEnv,
          inputs,
          secrets,
          {
            runner,
            dryRun,
            continueOnError,
            run: runBinding,
            workflowDir,
            onStepStarted,
            onExecutionStateChange,
            ...noProfile,
          },
          input.prompt || null,
        ));
      if (!decisionOk) {
        if (this.isInterrupted()) {
          result = this.createInterruptedResult();
          return { ...result, ...warningFields };
        }
        this.logger.info(`\n${YELLOW}${BOLD}${WORKFLOW_SKIPPED_TEXT}${RESET}`);
        result = { exitCode: WORKFLOW_SKIPPED_EXIT_CODE, output: this.outputLines.join('\n') };
        return { ...result, ...warningFields };
      }

      // The record keeps the prompt the triggers resolved; the context file is only rendered from it.
      const resolvedPrompt = workflowEnv.USER_PROMPT;
      if (!dryRun && resolvedPrompt !== undefined && resolvedPrompt !== input.prompt)
        await this.registry.recordPrompt(registryRun, resolvedPrompt);
      await this.exportContext(workflowEnv, registryRun, dryRun);
      // Records job transitions where another process can read them.
      //
      // Created before the pre block, not at the job loop: a dispatch workflow
      // spends its opening minutes in `pre:` claiming its job, and a progress
      // log that only starts at the first job leaves every reader staring at an
      // empty tree for exactly the stretch where it most wants to know what is
      // happening. Registered dry runs record too; they have a run directory like any other
      // run, and a log with steps but no job transitions folds into a job that
      // never finishes.
      progress = this.registry.progressFor(runBinding.ephemeral ? undefined : registryRun.runId);

      // Run pre-conditions
      if (!result && workflow.pre) {
        workflowEnv[WORKFLOW_PHASE_ENV] = 'pre';
        // A resumed run restarts its services but not its setup steps, which already ran.
        const preBlock = hydrate === undefined ? workflow.pre : { ...workflow.pre, steps: undefined };
        const preResult = await this.recordPhase(progress, PRE_PHASE_JOB, () =>
          this.runPreBlock(preBlock, workflowEnv, inputs, secrets, {
            runner,
            dryRun,
            continueOnError,
            progress,
            run: runBinding,
            workflowDir,
            onStepStarted,
            onExecutionStateChange,
            ...noProfile,
          }),
        );

        if (!preResult) {
          if (this.isInterrupted()) {
            result = this.createInterruptedResult();
          } else {
            this.logger.error(`\n${RED}${BOLD}${WORKFLOW_ABORTED_PRECONDITIONS_TEXT}${RESET}`);
            result = { exitCode: WORKFLOW_FAILED_EXIT_CODE, output: this.outputLines.join('\n') };
          }
        }
      }

      const admitIdentity = createJobIdentityAdmission({
        allocation,
        workspaceId: this.identityWorkspaceId,
        resolver: this.resolveIdentity,
      });
      const maxRetries = parsePositiveIntegerEnv(workflowEnv.MAX_RETRIES, DEFAULT_MAX_RETRIES);
      const maxFixCycles = parsePositiveIntegerEnv(workflowEnv.FIX_LOOP_MAX_CYCLES, DEFAULT_MAX_FIX_CYCLES);
      const fixLoopDisabled = envFlagEnabled(workflowEnv[WORKFLOW_FIX_LOOP_DISABLED_ENV]);

      // Run jobs with fix-loop support
      const jobOrderTarget = input.recovery ? input.recovery.originalJob || null : input.job || null;
      let jobOrder = this.parser.resolveJobOrder(workflow.jobs, jobOrderTarget);
      let loggedJobOrder = jobOrder.join(' -> ');
      this.logger.info(`\n   ${DIM}Job order: ${loggedJobOrder} (max retries: ${maxRetries})${RESET}`);

      const completedJobs = new Set<string>();
      const fixFile =
        !fixLoopDisabled && workflowEnv.WORKFLOW_RUN_DIR ? resolve(workflowEnv.WORKFLOW_RUN_DIR, FIX_FILENAME) : null;
      // Forward jumps only exist inside a repair, and repairs only exist while
      // the fix loop is on, so this file is inert under the same conditions.
      const proceedFile =
        !fixLoopDisabled && workflowEnv.WORKFLOW_RUN_DIR
          ? resolve(workflowEnv.WORKFLOW_RUN_DIR, PROCEED_FILENAME)
          : null;
      if (fixLoopDisabled) {
        this.logger.info(`   ${DIM}fix-loop disabled by ${WORKFLOW_FIX_LOOP_DISABLED_ENV}${RESET}`);
      }
      let fixCycle = input.recovery?.fixLoopCycle ?? 0;

      let jobIndex = 0;
      let pendingStartJob = input.recovery?.startJob;
      let lastCompletedJob: string | undefined;
      while (!result) {
        const refreshedDefinition = await readDefinition(await currentWorkflowPath());
        const refreshedWorkflow = this.parser.selectRunner(refreshedDefinition, runner);
        if (!admitDefinition(refreshedWorkflow)) {
          // Blame the job that would run next, so a recovery with Help on resumes there.
          const nextJob = lastCompletedJob ? jobOrder[jobOrder.indexOf(lastCompletedJob) + 1] : jobOrder[jobIndex];
          failedJob = pendingStartJob ?? nextJob ?? lastCompletedJob;
          failureReason = WORKFLOW_DEFINITION_CHANGED_TEXT;
          this.logger.error(`\n${RED}${BOLD}${WORKFLOW_DEFINITION_CHANGED_TEXT}${RESET}`);
          result = { exitCode: WORKFLOW_FAILED_EXIT_CODE, output: this.outputLines.join('\n') };
          continue;
        }
        if (allocation) await this.admitAllocationForWorkflow({ ...input, allocation }, refreshedDefinition);
        workflow = refreshedWorkflow;
        assertShellCapability(workflow, this.runtime, selection);
        this.useCommandSelection(workflow, input);
        if (!dryRun) await this.registry.updateConfiguration(registryRun, configuration());
        input.onConfigChanged?.({
          runKey: registryRun.runKey,
          runId: registryRun.runId,
          workspace: registryRun.workspace,
          runDir: registryRun.runDir,
          displayName: registryRun.displayName,
          ...configuration(),
        });
        jobOrder = this.parser.resolveJobOrder(workflow.jobs, jobOrderTarget);
        const currentJobOrder = jobOrder.join(' -> ');
        if (currentJobOrder !== loggedJobOrder) {
          loggedJobOrder = currentJobOrder;
          this.logger.info(`   ${DIM}Workflow file reloaded; job order: ${loggedJobOrder}${RESET}`);
        }

        if (activeRepair?.status === 'pending' && workflow.repair) {
          assertShellCapability({ ...workflow, jobs: { [REPAIR_TRIAGE_JOB_NAME]: workflow.repair } }, this.runtime, {
            runner,
            command: input.command,
          });
          activeJob = REPAIR_TRIAGE_JOB_NAME;
          workflowEnv[WORKFLOW_PHASE_ENV] = REPAIR_TRIAGE_JOB_NAME;
          this.setRepairEnvironment(workflowEnv, registryRun.runDir, activeRepair);
          const repairIssueContent = getOrThrow(
            await this.runtime.fs.readTextFile(
              resolve(registryRun.runDir, activeRepair.issueFile),
              this.runtime.ioContext,
            ),
          );

          let triageFailureReason: string | undefined;
          const repair = workflow.repair;
          // Recorded like pre and post: triage is not in the job order, and a
          // triage the progress log never saw start or finish reads as running.
          const triageOk = await this.recordPhase(progress, REPAIR_TRIAGE_JOB_NAME, () =>
            this.jobRunner.runJob(
              REPAIR_TRIAGE_JOB_NAME,
              repair,
              {
                onFailed: (reason) => {
                  triageFailureReason = reason;
                },
                inputs,
                secrets,
                workflowEnv,
                workflowSystemPrompt: workflow['system-prompt'],
                jobOrder,
                allJobs: {
                  ...workflow.jobs,
                  [REPAIR_TRIAGE_JOB_NAME]: repair,
                },
                repairTriage: true,
                admitIdentity,
                activeRepairIssue: repairIssueContent,
                runDirectory: workflow['run-directory'],
              },
              {
                runner,
                dryRun,
                continueOnError,
                run: runBinding,
                workflowDir,
                maxRetries,
                onStepStarted,
                onExecutionStateChange,
              },
            ),
          );

          if (this.isInterrupted()) {
            failedJob ??= REPAIR_TRIAGE_JOB_NAME;
            failureReason ??= `Workflow interrupted at job "${REPAIR_TRIAGE_JOB_NAME}"`;
            result = this.createInterruptedResult();
          } else if (!triageOk) {
            failedJob = REPAIR_TRIAGE_JOB_NAME;
            failureReason = triageFailureReason ?? `${WORKFLOW_FAILED_AT_JOB_PREFIX} "${REPAIR_TRIAGE_JOB_NAME}"`;
            this.logger.error(`\n${RED}${BOLD}${WORKFLOW_FAILED_AT_JOB_PREFIX} "${REPAIR_TRIAGE_JOB_NAME}"${RESET}`);
            await this.serviceManager.stopAll();
            result = { exitCode: WORKFLOW_FAILED_EXIT_CODE, output: this.outputLines.join('\n') };
          }

          if (result) {
            continue;
          }

          if (fixFile && (await this.pathExists(fixFile)) && !dryRun) {
            const triageFixContent = getOrThrow(await this.runtime.fs.readTextFile(fixFile, this.runtime.ioContext));
            const { terminal } = this.parseFixRestartFrom(triageFixContent, jobOrder, true);
            failedJob = REPAIR_TRIAGE_JOB_NAME;
            failureReason = terminal
              ? `Terminal fix requested after "${REPAIR_TRIAGE_JOB_NAME}" with status "${FIX_TERMINAL_TARGET}".`
              : `Repair triage wrote fix.md without terminal status "${FIX_TERMINAL_TARGET}".`;
            this.logger.error(`\n${RED}${BOLD}${failureReason}${RESET}`);
            await this.serviceManager.stopAll();
            result = { exitCode: WORKFLOW_FAILED_EXIT_CODE, output: this.outputLines.join('\n') };
            continue;
          }

          // Triage decides whether a repair runs at all; it is not inside the
          // repair scope, so it has nothing to jump forward past. Consume any
          // proceed.md it wrote so a scope job later does not inherit it.
          if (proceedFile && (await this.pathExists(proceedFile)) && !dryRun) {
            getOrThrow(await this.runtime.fs.remove(proceedFile, undefined, this.runtime.ioContext));
            this.logger.warn(`${YELLOW}Ignored ${PROCEED_FILENAME} written during repair triage.${RESET}`);
          }

          if (!dryRun) {
            activeRepair = await this.repairService.activateRepair(registryRun.runDir, activeRepair);
            await this.exportContext(workflowEnv, registryRun, dryRun);
            await this.logger.event?.('info', 'workflow.repair.triaged', {
              attributes: this.buildLifecycleAttributes(workflowEnv, {
                'workflow.repair.id': activeRepair.repairId,
                'workflow.repair.status': activeRepair.status,
              }),
            });
          }
          activeJob = undefined;
        }

        if (pendingStartJob) {
          jobIndex = jobOrder.indexOf(pendingStartJob);
          if (jobIndex < 0) {
            throw new WorkflowConfigurationError({
              message: `Start job not found in workflow order: ${pendingStartJob}`,
              code: 'START_JOB_NOT_FOUND',
            });
          }
          pendingStartJob = undefined;
          lastCompletedJob = undefined;
        } else if (lastCompletedJob) {
          const lastCompletedIndex = jobOrder.indexOf(lastCompletedJob);
          if (lastCompletedIndex >= 0) {
            jobIndex = lastCompletedIndex + 1;
          }
        }

        if (jobIndex >= jobOrder.length) {
          break;
        }

        const jobName = jobOrder[jobIndex];
        const job = workflow.jobs[jobName];
        activeJob = jobName;
        workflowEnv[WORKFLOW_PHASE_ENV] = 'job';
        await progress.jobStarted(jobName, jobIndex, jobOrder.length);
        await persistExecutionCursor({
          job: jobName,
          phase: 'job',
          stepIndex: undefined,
          stepName: undefined,
        });
        const jobUsesRepair = activeRepair?.scopeJobs.includes(jobName) ?? false;
        if (jobUsesRepair && activeRepair) {
          const repairWasPending = activeRepair.status === 'pending';
          if (!dryRun) {
            activeRepair = await this.repairService.activateRepair(registryRun.runDir, activeRepair);
            if (repairWasPending) await this.exportContext(workflowEnv, registryRun, dryRun);
          }
          this.setRepairEnvironment(workflowEnv, registryRun.runDir, activeRepair);
          if (!dryRun) {
            activeRepair = await this.repairService.startJob(
              registryRun.runDir,
              activeRepair,
              jobName,
              registryRun.runId,
            );
          }
        } else {
          this.clearRepairEnvironment(workflowEnv);
        }
        const repairIssueContent =
          jobUsesRepair && activeRepair
            ? getOrThrow(
                await this.runtime.fs.readTextFile(
                  resolve(registryRun.runDir, activeRepair.issueFile),
                  this.runtime.ioContext,
                ),
              )
            : undefined;

        let jobFailureReason: string | undefined;
        const ok = await this.jobRunner.runJob(
          jobName,
          job,
          {
            onFailed: (reason) => {
              jobFailureReason = reason;
            },
            inputs,
            secrets,
            workflowEnv,
            workflowSystemPrompt: workflow['system-prompt'],
            jobOrder,
            allJobs: workflow.jobs,
            activeRepairIssue: repairIssueContent,
            activeRepairVerificationJob: jobUsesRepair && activeRepair ? activeRepair.verificationJob : undefined,
            allowRepairTerminalStop: jobUsesRepair && !workflow.repair,
            fixLoop: { cycle: fixCycle, maxCycles: maxFixCycles },
            runDirectory: workflow['run-directory'],
            admitIdentity,
            ...(pendingResume?.job === jobName ? { resume: pendingResume } : {}),
            onPromptAssembled: dryRun
              ? (assembly) => {
                  dryRunPromptAssemblies.push(assembly);
                }
              : undefined,
          },
          {
            runner,
            dryRun,
            continueOnError,
            run: runBinding,
            workflowDir,
            maxRetries,
            onStepStarted,
            onExecutionStateChange,
          },
        );
        pendingResume = undefined;
        if (this.isInterrupted()) {
          if (jobUsesRepair && activeRepair && !dryRun) {
            activeRepair = await this.repairService.finishJob(registryRun.runDir, activeRepair, jobName, 'interrupted');
          }
          failedJob ??= jobName;
          failureReason ??= `Workflow interrupted at job "${jobName}"`;
          result = this.createInterruptedResult();
        }

        if (!result && !ok) {
          if (jobUsesRepair && activeRepair && !dryRun) {
            activeRepair = await this.repairService.finishJob(registryRun.runDir, activeRepair, jobName, 'failed');
          }
          failedJob = jobName;
          failureReason = jobFailureReason ?? `${WORKFLOW_FAILED_AT_JOB_PREFIX} "${jobName}"`;
          await progress.jobFinished(jobName, 'failed', failureReason);
          this.logger.error(`\n${RED}${BOLD}${WORKFLOW_FAILED_AT_JOB_PREFIX} "${jobName}"${RESET}`);
          await this.serviceManager.stopAll();
          result = { exitCode: WORKFLOW_FAILED_EXIT_CODE, output: this.outputLines.join('\n') };
        }

        if (result) {
          continue;
        }
        if (jobUsesRepair && activeRepair && !dryRun) {
          activeRepair = await this.repairService.finishJob(registryRun.runDir, activeRepair, jobName, 'completed');
        }
        completedJobs.add(jobName);
        await progress.jobFinished(jobName, 'completed');

        // Archive a transient fix.md as a durable, job-scoped repair before recycling.
        if (fixFile && (await this.pathExists(fixFile)) && !dryRun) {
          const fixContent = getOrThrow(await this.runtime.fs.readTextFile(fixFile, this.runtime.ioContext));
          const { restartFrom, invalidTarget, terminal, terminalRequested } = this.parseFixRestartFrom(
            fixContent,
            jobOrder,
            jobUsesRepair && !workflow.repair,
          );
          if (terminal) {
            failedJob = jobName;
            failureReason = `Terminal fix requested after "${jobName}" with status "${FIX_TERMINAL_TARGET}".`;
            this.logger.error(`\n${RED}${BOLD}${failureReason}${RESET}`);
            await this.serviceManager.stopAll();
            result = { exitCode: WORKFLOW_FAILED_EXIT_CODE, output: this.outputLines.join('\n') };
            continue;
          }
          if (terminalRequested) {
            this.logger.warn(
              `${YELLOW}Ignored unauthorized terminal stop after "${jobName}"; processing fix.md as a repair.${RESET}`,
            );
          }
          fixCycle++;
          persistedFixLoopCycle = fixCycle;
          const nextRepair = await this.repairService.createRepair({
            emittingJob: jobName,
            fixContent,
            fixCycle,
            invalidTarget,
            jobOrder,
            restartFrom,
            runDir: registryRun.runDir,
          });
          getOrThrow(await this.runtime.fs.remove(fixFile, undefined, this.runtime.ioContext));
          // A job that reports a new defect and asks to skip ahead is asking for
          // two contradictory things. The defect wins: skipping ahead would
          // leave it unaddressed.
          if (proceedFile && (await this.pathExists(proceedFile))) {
            getOrThrow(await this.runtime.fs.remove(proceedFile, undefined, this.runtime.ioContext));
            this.logger.warn(
              `${YELLOW}Ignored ${PROCEED_FILENAME} after "${jobName}": ${FIX_FILENAME} takes precedence.${RESET}`,
            );
          }

          this.logger.info(
            `\n${YELLOW}${BOLD}fix.md detected after "${jobName}" (cycle ${fixCycle}/${maxFixCycles})${RESET}`,
          );
          this.logger.info(`${DIM}Archived as ${nextRepair.issueFile} (repair ${nextRepair.repairId})${RESET}`);

          if (nextRepair.routingFallback) {
            this.logger.warn(
              `${YELLOW}fix.md routing used ${nextRepair.routingFallback.reason} fallback to "${nextRepair.restartFrom}"${RESET}`,
            );
          }

          await this.exportContext(workflowEnv, registryRun, dryRun);

          await this.logger.event?.(nextRepair.status === 'rejected' ? 'error' : 'info', 'workflow.repair.created', {
            attributes: this.buildLifecycleAttributes(workflowEnv, {
              'workflow.repair.id': nextRepair.repairId,
              'workflow.repair.requested_target': nextRepair.routingFallback?.requestedTarget ?? nextRepair.restartFrom,
              'workflow.repair.resolved_target': nextRepair.routingFallback?.resolvedTarget ?? nextRepair.restartFrom,
              'workflow.repair.restart_from': nextRepair.restartFrom,
              'workflow.repair.routing_fallback_reason': nextRepair.routingFallback?.reason ?? 'none',
              'workflow.repair.status': nextRepair.status,
              'workflow.repair.verifier': nextRepair.verificationJob,
            }),
          });

          if (nextRepair.status === 'rejected') {
            await this.registry.updateRepairState(registryRun, { fixLoopCycle: fixCycle });
            failedJob = jobName;
            const requestedTarget = nextRepair.routingFallback?.requestedTarget;
            failureReason =
              nextRepair.routingFallback?.reason === 'unknown' && requestedTarget
                ? `Repair ${nextRepair.repairId} restart target "${requestedTarget}" is not in the workflow job order.`
                : `Repair ${nextRepair.repairId} restart target "${nextRepair.restartFrom}" occurs after verifier "${jobName}".`;
            this.logger.error(`\n${RED}${BOLD}${failureReason}${RESET}`);
            result = { exitCode: WORKFLOW_FAILED_EXIT_CODE, output: this.outputLines.join('\n') };
            continue;
          }

          if (activeRepair) {
            const supersededRepair = await this.repairService.supersedeRepair(
              registryRun.runDir,
              activeRepair,
              nextRepair.repairId,
            );
            await this.exportContext(workflowEnv, registryRun, dryRun);
            await this.logger.event?.('info', 'workflow.repair.superseded', {
              attributes: this.buildLifecycleAttributes(workflowEnv, {
                'workflow.repair.id': supersededRepair.repairId,
                'workflow.repair.status': supersededRepair.status,
                'workflow.repair.superseded_by': nextRepair.repairId,
              }),
            });
          }

          activeRepair = nextRepair;
          await this.registry.updateRepairState(registryRun, {
            activeRepairId: activeRepair.repairId,
            fixLoopCycle: fixCycle,
          });

          if (fixCycle > maxFixCycles) {
            failedJob = jobName;
            failureReason = `Fix loop limit reached (${maxFixCycles} cycles). ${FIX_LOOP_BUDGET_SPENT_TEXT}`;
            this.logger.error(
              `\n${RED}${BOLD}Fix loop limit reached (${maxFixCycles} cycles). Aborting.${RESET} ${FIX_LOOP_BUDGET_SPENT_TEXT}`,
            );
            result = { exitCode: WORKFLOW_FAILED_EXIT_CODE, output: this.outputLines.join('\n') };
            continue;
          }

          pendingStartJob = activeRepair.restartFrom;
          lastCompletedJob = undefined;
          this.logger.info(`${YELLOW}Restarting from job "${pendingStartJob}"${RESET}\n`);
          continue;
        }

        // A repair replays its whole scope by default, which re-runs jobs whose
        // work the fix did not invalidate. A scope job that knows the fix is
        // complete can jump ahead — at most as far as the job that raised the
        // fix, so the verifier always gets to judge the result.
        if (proceedFile && (await this.pathExists(proceedFile)) && !dryRun) {
          const proceedContent = getOrThrow(await this.runtime.fs.readTextFile(proceedFile, this.runtime.ioContext));
          // Consumed whether or not it is honored: a request left on disk would
          // fire again after an unrelated job.
          getOrThrow(await this.runtime.fs.remove(proceedFile, undefined, this.runtime.ioContext));

          const { target, invalidTarget } = this.parseProceedTo(proceedContent, jobOrder);
          const verifierIndex = activeRepair ? jobOrder.indexOf(activeRepair.verificationJob) : -1;
          const targetIndex = target ? jobOrder.indexOf(target) : -1;
          const ignoredReason = this.proceedRejectionReason({
            activeRepair,
            invalidTarget,
            jobName,
            jobUsesRepair,
            target,
            targetIndex,
            currentIndex: jobIndex,
            verifierIndex,
          });

          if (ignoredReason) {
            this.logger.warn(
              `${YELLOW}Ignored ${PROCEED_FILENAME} after "${jobName}": ${ignoredReason}. Continuing in job order.${RESET}`,
            );
            await this.logger.event?.('warn', 'workflow.repair.proceed_ignored', {
              attributes: this.buildLifecycleAttributes(workflowEnv, {
                'workflow.repair.id': activeRepair?.repairId ?? 'none',
                'workflow.repair.proceed_from': jobName,
                'workflow.repair.proceed_reason': ignoredReason,
                'workflow.repair.proceed_requested_target': target ?? invalidTarget ?? 'none',
              }),
            });
          } else if (target && activeRepair) {
            const skippedJobs = jobOrder.slice(jobIndex + 1, targetIndex);
            if (skippedJobs.length > 0) {
              activeRepair = await this.repairService.skipJobs(registryRun.runDir, activeRepair, skippedJobs);
              for (const skippedJob of skippedJobs) {
                await progress.jobSkipped(skippedJob, `Skipped by ${PROCEED_FILENAME} from "${jobName}"`);
              }
            }
            if (!dryRun)
              await this.registry.recordProceed(registryRun, {
                repairId: activeRepair.repairId,
                from: jobName,
                to: target,
                skipped: skippedJobs,
              });
            await this.exportContext(workflowEnv, registryRun, dryRun);
            await this.logger.event?.('info', 'workflow.repair.proceeded', {
              attributes: this.buildLifecycleAttributes(workflowEnv, {
                'workflow.repair.id': activeRepair.repairId,
                'workflow.repair.proceed_from': jobName,
                'workflow.repair.proceed_skipped_count': skippedJobs.length,
                'workflow.repair.proceed_to': target,
              }),
            });
            this.logger.info(
              `${YELLOW}Proceeding to job "${target}" (skipped: ${skippedJobs.join(', ') || 'none'})${RESET}\n`,
            );
            pendingStartJob = target;
            lastCompletedJob = undefined;
            continue;
          }
        }

        if (jobUsesRepair && activeRepair?.verificationJob === jobName && !dryRun) {
          activeRepair = await this.repairService.resolveRepair(registryRun.runDir, activeRepair);
          await this.exportContext(workflowEnv, registryRun, dryRun);
          await this.registry.updateRepairState(registryRun, { activeRepairId: null });
          await this.logger.event?.('info', 'workflow.repair.resolved', {
            attributes: this.buildLifecycleAttributes(workflowEnv, {
              'workflow.repair.id': activeRepair.repairId,
              'workflow.repair.status': activeRepair.status,
              'workflow.repair.verifier': activeRepair.verificationJob,
            }),
          });
          this.clearRepairEnvironment(workflowEnv);
          activeRepair = null;
        }

        lastCompletedJob = jobName;
        jobIndex++;
        activeJob = undefined;
      }

      if (!result && this.isInterrupted()) {
        result = this.createInterruptedResult();
      }

      if (!result) {
        if (dryRun) {
          const artifactPath = await this.writeDryRunWorkflowArtifact(workflow, jobOrder, dryRunPromptAssemblies);
          this.logger.info(`\n   ${DIM}Assembled workflow: ${artifactPath}${RESET}`);
        }
        this.logger.info(`\n${BOLD}${'═'.repeat(60)}${RESET}`);
        this.logger.info(`   ${GREEN}${BOLD}${WORKFLOW_SUCCESS_TEXT}${RESET}`);
        this.logger.info(`   Jobs run: ${[...completedJobs].join(', ')}`);
        this.logger.info(`${BOLD}${'═'.repeat(60)}${RESET}\n`);

        result = { exitCode: 0, output: this.outputLines.join('\n') };
      }
    } catch (error) {
      runError = error;
      const activeRepairJob = activeRepair?.jobs.find((job) => job.jobName === activeJob);
      if (registryRun && activeRepair && activeJob && activeRepairJob?.status === 'running' && !dryRun) {
        await this.repairService.finishJob(
          registryRun.runDir,
          activeRepair,
          activeJob,
          error instanceof WorkflowInterruptedError || this.isInterrupted() ? 'interrupted' : 'failed',
        );
      }
      if (error instanceof WorkflowParkedError && error.wait !== undefined && registryRun && !dryRun) {
        parkedWait = { ...error.wait, parkedRunId: registryRun.runId, revision: approvedRevision };
        failureReason ??= error.message;
      }
      if (
        error instanceof WorkflowInterruptedError ||
        isWorkflowEnvironmentError(error) ||
        environmentInterrupted ||
        this.isInterrupted()
      ) {
        if (isWorkflowEnvironmentError(error)) {
          environmentInterrupted = true;
          environmentInterruptReason ??= error.message;
        }
        if (activeJob) {
          failedJob ??= activeJob;
          failureReason ??= environmentInterruptReason ?? `Workflow interrupted at job "${activeJob}"`;
        } else if (environmentInterruptReason !== undefined) {
          failureReason ??= environmentInterruptReason;
        }
        result = this.createInterruptedResult();
      } else {
        throw error;
      }
    } finally {
      unsubscribeEnvironment?.();
      unsubscribeEnvironment = undefined;
      if (registryRun && !(dryRun && input.recovery)) {
        await this.registry.markFinalizing(registryRun);
      }

      // A parked run has not ended: its cleanup runs once it does.
      if (
        workflow.post &&
        policyAuthorized &&
        registrationAuthorized &&
        parkedWait === undefined &&
        !environmentInterrupted
      ) {
        // The workflow-level interruption remains authoritative for the final
        // outcome, but cleanup steps are a new execution phase and must not
        // inherit the cancelled job's StepRunner state.
        this.stepRunner.resetInterruption();
        // Post cleanup runs in `finally`, so it must be told how the run settled.
        // run.json is not finalized until after this block, so env is the only source.
        const settled = this.resolveRunOutcome(result, runError);
        workflowEnv[WORKFLOW_PHASE_ENV] = 'post';
        workflowEnv[WORKFLOW_EXIT_CODE_ENV] = String(settled.exitCode);
        workflowEnv[WORKFLOW_OUTCOME_ENV] = settled.outcome;
        workflowEnv[WORKFLOW_FAILED_JOB_ENV] = failedJob ?? '';
        const postBlock = workflow.post;
        try {
          const postResult = await this.recordPhase(progress, POST_PHASE_JOB, () =>
            this.runPostBlock(postBlock, workflowEnv, inputs, secrets, {
              runner,
              dryRun,
              continueOnError,
              progress,
              workflowDir,
              runId: registryRun?.runId,
              ...noProfile,
            }),
          );

          if (!postResult) {
            this.logger.error(`\n${RED}${BOLD}${WORKFLOW_POST_FAILED_TEXT}${RESET}`);
            if (!result || result.exitCode === 0 || result.exitCode === WORKFLOW_SKIPPED_EXIT_CODE) {
              result = { exitCode: WORKFLOW_FAILED_EXIT_CODE, output: this.outputLines.join('\n') };
            }
          }
        } catch (postError) {
          runError ??= postError;
          this.logger.error(`\n${RED}${BOLD}${WORKFLOW_POST_FAILED_TEXT}${RESET}`);
          if (!result || result.exitCode === 0 || result.exitCode === WORKFLOW_SKIPPED_EXIT_CODE) {
            result = { exitCode: WORKFLOW_FAILED_EXIT_CODE, output: this.outputLines.join('\n') };
          }
        }
      }

      if (result) {
        result = {
          ...result,
          output: this.outputLines.join('\n'),
          ...(parkedWait === undefined ? {} : { waiting: true as const }),
        };
      }

      if (registryRun && !(dryRun && input.recovery)) {
        const finalizedRecord = await this.finalizeRegistryRun(registryRun, result, runError, {
          failedJob,
          failureReason,
          fixLoopCycle: persistedFixLoopCycle,
          wait: parkedWait,
        });
        workflowEnv[WORKFLOW_PHASE_ENV] = 'terminal';
        // A parked run waits for the person's answer; it has not failed.
        const failed = finalizedRecord.stage === ERROR_STAGE && parkedWait === undefined;
        await this.logger.event?.(failed ? 'error' : 'info', 'workflow.run.finished', {
          attributes: this.buildLifecycleAttributes(workflowEnv, {
            'workflow.duration_ms': Math.max(
              0,
              Date.parse(finalizedRecord.finishedAt ?? finalizedRecord.startedAt) -
                Date.parse(finalizedRecord.startedAt),
            ),
            'workflow.exit_code': finalizedRecord.exitCode ?? WORKFLOW_FAILED_EXIT_CODE,
            'workflow.outcome': finalizedRecord.outcome ?? OUTCOME_FAILED,
          }),
          exception: runError instanceof Error ? runError : undefined,
        });
      }
    }

    return {
      ...(result ?? { exitCode: WORKFLOW_FAILED_EXIT_CODE, output: this.outputLines.join('\n') }),
      ...warningFields,
    };
  }

  /**
   * Ephemeral paths let recovery dry runs assemble prompts against copied
   * evidence without moving or writing the terminal registry directory.
   */
  private async createRecoveryDryRunHandle(input: RunWorkflowInput, workspace: string): Promise<WorkflowRunHandle> {
    if (!input.recovery) {
      throw new WorkflowRecoveryError({
        message: 'Recovery dry-run state is missing.',
        code: 'RECOVERY_DRY_RUN_MISSING',
      });
    }
    const runDir = getOrThrow(await this.runtime.fs.createTempDir(DRY_RUN_ARTIFACT_PREFIX, this.runtime.ioContext));
    return {
      changelogPath: resolve(runDir, 'changelog.md'),
      contextPath: resolve(runDir, 'context.md'),
      displayName: input.name ?? input.recovery.runKey,
      runDir,
      runId: `dry-run-${input.recovery.runKey}`,
      runKey: input.recovery.runKey,
      workspace,
    };
  }

  private async writeDryRunWorkflowArtifact(
    workflow: Workflow,
    jobOrder: string[],
    promptAssemblies: DryRunPromptAssembly[],
  ): Promise<string> {
    const promptsByJob = new Map<string, DryRunPromptAssembly[]>();
    for (const assembly of promptAssemblies) {
      const existing = promptsByJob.get(assembly.jobName) ?? [];
      existing.push(assembly);
      promptsByJob.set(assembly.jobName, existing);
    }

    const jobs = Object.fromEntries(
      Object.entries(workflow.jobs).map(([jobName, job]) => {
        const assemblies = promptsByJob.get(jobName);
        if (!assemblies?.length) {
          return [jobName, job];
        }

        return [
          jobName,
          {
            ...job,
            'system-prompt': assemblies[0].prompt,
            'x-dry-run-prompt-variants': assemblies.map(({ matrix, prompt }) => ({ matrix, prompt })),
          },
        ];
      }),
    );
    const artifact = {
      ...workflow,
      'x-dry-run': {
        'selected-job-order': jobOrder,
      },
      jobs,
    };
    const artifactDir = getOrThrow(
      await this.runtime.fs.createTempDir(DRY_RUN_ARTIFACT_PREFIX, this.runtime.ioContext),
    );
    const artifactPath = resolve(artifactDir, DRY_RUN_ARTIFACT_FILENAME);
    getOrThrow(
      await this.runtime.fs.writeFile(
        artifactPath,
        serializeYaml(artifact, { aliasDuplicateObjects: false, lineWidth: 0 }),
        this.runtime.ioContext,
      ),
    );
    await this.runtime.workflowHost.setMode(artifactPath, 0o600);
    return artifactPath;
  }

  /**
   * Resolve the effective exit code and outcome for a settled run.
   * Shared by the post block env and registry finalization so they cannot drift.
   */
  private resolveRunOutcome(
    result: RunWorkflowResult | null,
    runError: unknown,
  ): { exitCode: number; outcome: WorkflowOutcome } {
    const interrupted = result?.exitCode === INTERRUPTED_EXIT_CODE || runError instanceof WorkflowInterruptedError;
    const exitCode = result?.exitCode ?? (interrupted ? INTERRUPTED_EXIT_CODE : WORKFLOW_FAILED_EXIT_CODE);
    const outcome =
      exitCode === 0
        ? OUTCOME_SUCCESS
        : exitCode === WORKFLOW_SKIPPED_EXIT_CODE
          ? OUTCOME_SKIPPED
          : interrupted || this.isInterrupted()
            ? OUTCOME_INTERRUPTED
            : OUTCOME_FAILED;
    return { exitCode, outcome };
  }

  /**
   * Persist the terminal stage for a workflow run after execution completes.
   */
  private async finalizeRegistryRun(
    registryRun: WorkflowRunHandle,
    result: RunWorkflowResult | null,
    runError: unknown,
    recoveryMetadata: {
      failedJob?: string;
      failureReason?: string;
      fixLoopCycle?: number;
      wait?: WorkflowRunWait;
    } = {},
  ): Promise<WorkflowRunRecord> {
    const { exitCode, outcome } = this.resolveRunOutcome(result, runError);
    const stage = exitCode === 0 || exitCode === WORKFLOW_SKIPPED_EXIT_CODE ? COMPLETED_STAGE : ERROR_STAGE;
    // A failed run says why when it knows, such as the outputs a job did not
    // write; its last output line only names the job.
    const errorMessage =
      runError instanceof Error
        ? runError.message
        : exitCode === WORKFLOW_FAILED_EXIT_CODE
          ? (recoveryMetadata.failureReason ?? this.lastMeaningfulOutputLine())
          : undefined;

    const finalizedRun = await this.registry.finalizeRun(registryRun, {
      errorMessage,
      exitCode,
      ...recoveryMetadata,
      outcome,
      stage,
    });

    return await this.registry.readRunRecordById(finalizedRun.runId);
  }

  private buildLifecycleAttributes(
    workflowEnv: Record<string, string>,
    attributes: Record<string, string | number | boolean> = {},
  ): Record<string, string | number | boolean> {
    return {
      'workflow.id': workflowEnv.WORKFLOW_ID ?? '',
      'workflow.name': workflowEnv.WORKFLOW_NAME ?? '',
      'workflow.workspace': workflowEnv.WORKFLOW_WORKSPACE ?? DEFAULT_WORKSPACE,
      'workflow.run.id': workflowEnv.WORKFLOW_RUN_ID ?? '',
      'workflow.run.key': workflowEnv.WORKFLOW_RUN_KEY ?? '',
      'workflow.phase': workflowEnv[WORKFLOW_PHASE_ENV] ?? WORKFLOW_PHASE,
      ...attributes,
    };
  }

  /**
   * Render the read-only context export from the run record and its repair records. Nothing reads it back: the
   * record keeps the prompt and proceed notes, and each repair keeps its own record.
   */
  private async exportContext(
    workflowEnv: Record<string, string>,
    registryRun: WorkflowRunHandle,
    dryRun: boolean,
  ): Promise<void> {
    const contextPath = workflowEnv.CONTEXT_FILE;
    if (!contextPath) return;
    const record = dryRun ? undefined : await this.registry.readRunRecordById(registryRun.runId);
    const content = renderWorkflowContext({
      prompt: record?.prompt ?? workflowEnv.USER_PROMPT,
      proceeds: record?.proceeds ?? [],
      repairs: await this.repairService.listRepairs(registryRun.runDir),
    });
    if (!content) return;
    getOrThrow(await this.runtime.fs.createDir(dirname(contextPath), { recursive: true }, this.runtime.ioContext));
    getOrThrow(await this.runtime.fs.writeFile(contextPath, content, this.runtime.ioContext));
  }

  /**
   * Why a proceed.md request cannot be honored, or undefined when it can.
   *
   * Every rejection is advisory: the run falls back to plain job order, which is
   * always a correct way to finish a repair. Failing the run over a bad forward
   * jump would turn an optimization into a hazard.
   */
  private proceedRejectionReason(request: {
    activeRepair: WorkflowRepairRecord | null;
    currentIndex: number;
    invalidTarget?: string;
    jobName: string;
    jobUsesRepair: boolean;
    target?: string;
    targetIndex: number;
    verifierIndex: number;
  }): string | undefined {
    if (!request.jobUsesRepair || !request.activeRepair) {
      return 'no repair is active for this job';
    }
    if (request.jobName === request.activeRepair.verificationJob) {
      return 'the verifying job has no forward targets';
    }
    if (request.invalidTarget) {
      return `"${request.invalidTarget}" is not in the workflow job order`;
    }
    if (!request.target) {
      return `no "${PROCEED_TO_KEY}" frontmatter field`;
    }
    if (request.targetIndex <= request.currentIndex) {
      return `"${request.target}" does not come after "${request.jobName}"`;
    }
    if (request.targetIndex > request.verifierIndex) {
      return `"${request.target}" comes after the verifying job "${request.activeRepair.verificationJob}"`;
    }
    return undefined;
  }

  private setRepairEnvironment(
    workflowEnv: Record<string, string>,
    runDir: string,
    repair: WorkflowRepairRecord,
  ): void {
    const repairDir = resolve(runDir, 'issues', repair.repairId);
    workflowEnv[WORKFLOW_ACTIVE_REPAIR_ID_ENV] = repair.repairId;
    workflowEnv[WORKFLOW_ACTIVE_REPAIR_DIR_ENV] = repairDir;
    workflowEnv[WORKFLOW_ACTIVE_REPAIR_FILE_ENV] = resolve(repairDir, 'repair.json');
    workflowEnv[WORKFLOW_ACTIVE_ISSUE_FILE_ENV] = resolve(runDir, repair.issueFile);
  }

  private clearRepairEnvironment(workflowEnv: Record<string, string>): void {
    delete workflowEnv[WORKFLOW_ACTIVE_REPAIR_ID_ENV];
    delete workflowEnv[WORKFLOW_ACTIVE_REPAIR_DIR_ENV];
    delete workflowEnv[WORKFLOW_ACTIVE_REPAIR_FILE_ENV];
    delete workflowEnv[WORKFLOW_ACTIVE_ISSUE_FILE_ENV];
  }

  private async resolveLauncherMetadata(): Promise<WorkflowLauncherMetadata | undefined> {
    // RMUX hosting keeps the legacy native discriminator and socket contract,
    // so the run records its detached host pid rather than an internal RMUX target.
    if (this.runtime.baseEnvironment[WORKFLOW_LAUNCHER_TYPE_ENV] === NATIVE_LAUNCHER_TYPE) {
      return { pid: this.runtime.workflowHost.processId, type: NATIVE_LAUNCHER_TYPE };
    }
    if (this.runtime.baseEnvironment[WORKFLOW_LAUNCHER_TYPE_ENV] === 'tmux') {
      const paneId = this.runtime.baseEnvironment[TMUX_PANE_ENV];
      const identity = paneId ? await this.readTmuxIdentity(paneId) : undefined;
      const sessionName = identity?.sessionName ?? this.runtime.baseEnvironment[WORKFLOW_TMUX_SESSION_NAME_ENV];
      if (!sessionName) return undefined;
      return {
        originPaneId: this.runtime.baseEnvironment[WORKFLOW_LAUNCHER_ORIGIN_PANE_ID_ENV],
        originSessionId: this.runtime.baseEnvironment[WORKFLOW_LAUNCHER_ORIGIN_SESSION_ID_ENV],
        originSurfaceId: this.runtime.baseEnvironment[WORKFLOW_LAUNCHER_ORIGIN_SURFACE_ID_ENV],
        originWorkspaceId: this.runtime.baseEnvironment[WORKFLOW_LAUNCHER_ORIGIN_WORKSPACE_ID_ENV],
        paneId: identity?.paneId ?? paneId,
        sessionId: identity?.sessionId,
        sessionName,
        type: 'tmux',
        windowId: identity?.windowId,
      };
    }

    const workspaceId = this.runtime.baseEnvironment[CMUX_WORKSPACE_ID_ENV];
    if (!workspaceId) return undefined;
    return {
      originSurfaceId: this.runtime.baseEnvironment[WORKFLOW_LAUNCHER_ORIGIN_SURFACE_ID_ENV],
      originWorkspaceId: this.runtime.baseEnvironment[WORKFLOW_LAUNCHER_ORIGIN_WORKSPACE_ID_ENV],
      surfaceId: this.runtime.baseEnvironment[CMUX_SURFACE_ID_ENV],
      type: 'cmux',
      workspaceId,
    };
  }

  private async readTmuxIdentity(
    paneId: string,
  ): Promise<{ paneId: string; sessionId: string; sessionName: string; windowId: string } | undefined> {
    try {
      const output = (
        await workflowShellOutput(
          this.runtime,
          `tmux display-message -p -t ${escapeShellArg(paneId)} ${escapeShellArg('#{session_id}\t#{session_name}\t#{window_id}\t#{pane_id}')}`,
        )
      ).trim();
      const [sessionId, sessionName, windowId, resolvedPaneId] = output.split('\t');
      if (!sessionId || !sessionName || !windowId || !resolvedPaneId) return undefined;
      return { paneId: resolvedPaneId, sessionId, sessionName, windowId };
    } catch (error) {
      this.logger.warn(`Unable to resolve tmux identity for ${paneId}: ${String(error)}`);
      return undefined;
    }
  }

  /**
   * Return the last non-empty log line for failed run metadata.
   */
  private lastMeaningfulOutputLine(): string | undefined {
    return [...this.outputLines].reverse().find((line) => line.trim().length > 0);
  }

  /**
   * Run pre-services and setup steps before job execution begins.
   */
  /**
   * Run a phase block, recording its start and however it settles.
   *
   * Wraps rather than annotating each exit: between them the two blocks return
   * from six places and can also throw, and a phase that starts without ever
   * finishing reads as permanently running to everything downstream.
   */
  private async recordPhase(
    progress: WorkflowProgressService | undefined,
    name: string,
    run: () => Promise<boolean>,
  ): Promise<boolean> {
    // `record` rather than `jobStarted`: a phase has no position in the job
    // order, and passing 0-of-1 would render a counter that means nothing.
    await progress?.record({ type: 'job', status: 'running', job: name });
    try {
      const ok = await run();
      await progress?.jobFinished(name, ok ? 'completed' : 'failed');
      return ok;
    } catch (error) {
      await progress?.jobFinished(name, 'failed', error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  private async runPreBlock(
    pre: import('../../schemas/workflowEngine').PreBlock,
    baseEnv: Record<string, string>,
    inputs: Map<string, string>,
    secrets: Map<string, string>,
    options: {
      runner?: string;
      dryRun: boolean;
      continueOnError: boolean;
      progress?: WorkflowProgressService;
      run?: StepRunBinding;
      workflowDir: string;
      onStepStarted?: (stepName: string, index: number, total: number) => Promise<void> | void;
      onExecutionStateChange?: (state: 'paused' | 'resumed', stepName: string) => Promise<void> | void;
      profile?: null;
    },
  ): Promise<boolean> {
    this.logger.info(`\n  ${BLUE}${BOLD}pre${RESET} ${BOLD}Pre-conditions${RESET}`);
    this.logger.info(`  ${'─'.repeat(50)}`);

    // Ensure context dir exists
    if (baseEnv.CONTEXT_FILE) {
      const contextDir = dirname(resolve(options.workflowDir, baseEnv.CONTEXT_FILE));
      getOrThrow(await this.runtime.fs.createDir(contextDir, { recursive: true }, this.runtime.ioContext));
    }

    // Start background services
    if (pre.services && pre.services.length > 0) {
      this.logger.info(`\n    ${BLUE}${BOLD}services${RESET}`);

      if (
        !(await runWorkflowBoundary(
          this.resolveInvocation(),
          'workflow.start_services',
          this.startPhaseServicesEffect(pre.services, baseEnv, options, 'pre'),
        ))
      )
        return false;
    }

    // Run setup steps
    if (pre.steps && pre.steps.length > 0) {
      this.logger.info(`\n    ${BLUE}${BOLD}setup${RESET}`);

      const stepContext = {
        inputs,
        matrix: {} as import('../../schemas/workflowEngine').MatrixEntry,
        secrets,
        env: baseEnv,
      };

      for (const [index, step] of pre.steps.entries()) {
        const stepName = step.name ?? `step ${index + 1}`;
        await options.onStepStarted?.(stepName, index, pre.steps.length);
        await options.progress?.stepStarted(PRE_PHASE_JOB, stepName, index, pre.steps.length);
        let failure: string | undefined;
        const stepOptions = {
          ...options,
          onExecutionStateChange: async (state: 'paused' | 'resumed', pausedStepName: string) => {
            await options.onExecutionStateChange?.(state, pausedStepName);
            await options.progress?.stepFinished(PRE_PHASE_JOB, pausedStepName, state);
          },
          onFailure: (reason: string) => {
            failure = reason;
          },
          onExecutionStarted: (ref: StepExecutionRef) =>
            options.progress?.stepExecutionStarted(PRE_PHASE_JOB, stepName, ref),
        };
        const ok = await this.stepRunner.runStep(step, stepContext, stepOptions);
        await options.progress?.stepFinished(
          PRE_PHASE_JOB,
          stepName,
          ok ? 'completed' : 'failed',
          ok ? undefined : failure,
        );
        if (!ok) {
          this.logger.error(`\n  ${RED}Pre-condition step failed${RESET}`);
          await this.serviceManager.stopAll();
          return false;
        }
      }
    }

    this.logger.info(`\n  ${GREEN}Pre-conditions ready${RESET}`);
    return true;
  }

  /**
   * Run post-cleanup services and steps after the main workflow path settles.
   */
  private async runPostBlock(
    post: import('../../schemas/workflowEngine').PreBlock,
    baseEnv: Record<string, string>,
    inputs: Map<string, string>,
    secrets: Map<string, string>,
    options: {
      runner?: string;
      dryRun: boolean;
      continueOnError: boolean;
      progress?: WorkflowProgressService;
      runId?: string;
      workflowDir: string;
      profile?: null;
    },
  ): Promise<boolean> {
    this.logger.info(`\n  ${BLUE}${BOLD}post${RESET} ${BOLD}Cleanup${RESET}`);
    this.logger.info(`  ${'─'.repeat(50)}`);

    await this.serviceManager.stopAll();

    try {
      if (post.services && post.services.length > 0) {
        this.logger.info(`\n    ${BLUE}${BOLD}services${RESET}`);

        if (
          !(await runWorkflowBoundary(
            this.resolveInvocation(),
            'workflow.start_services',
            this.startPhaseServicesEffect(post.services, baseEnv, options, 'post'),
          ))
        )
          return false;
      }

      if (post.steps && post.steps.length > 0) {
        this.logger.info(`\n    ${BLUE}${BOLD}cleanup${RESET}`);

        const stepContext = {
          inputs,
          matrix: {} as import('../../schemas/workflowEngine').MatrixEntry,
          secrets,
          env: baseEnv,
        };

        for (const [index, step] of post.steps.entries()) {
          const stepName = step.name ?? `step ${index + 1}`;
          await options.progress?.stepStarted(POST_PHASE_JOB, stepName, index, post.steps.length);
          let failure: string | undefined;
          const ok = await this.stepRunner.runStep(step, stepContext, {
            ...options,
            onFailure: (reason: string) => {
              failure = reason;
            },
            onExecutionStarted: (ref: StepExecutionRef) =>
              options.progress?.stepExecutionStarted(POST_PHASE_JOB, stepName, ref),
          });
          await options.progress?.stepFinished(
            POST_PHASE_JOB,
            stepName,
            ok ? 'completed' : 'failed',
            ok ? undefined : failure,
          );
          if (!ok) {
            this.logger.error(`\n  ${RED}Post-cleanup step failed${RESET}`);
            return false;
          }
        }
      }

      this.logger.info(`\n  ${GREEN}Cleanup complete${RESET}`);
      return true;
    } finally {
      await this.serviceManager.stopAll();
    }
  }

  /** Capture trimmed nonblank raw YAML `description` (<= 512 chars) alongside fingerprinted configuration. */
  private async readWorkflowDescription(workflowPath: string): Promise<string | undefined> {
    try {
      const read = await this.runtime.fs.readTextFile(workflowPath, this.runtime.ioContext);
      if (!read.ok) return undefined;
      const parsed = parseYaml(read.value) as { description?: unknown } | null;
      if (typeof parsed?.description !== 'string') return undefined;
      const trimmed = parsed.description.trim();
      return trimmed === '' ? undefined : trimmed.slice(0, 512);
    } catch {
      // Parser errors can contain raw workflow inputs. Only report the missing metadata.
      this.logger.warn('Could not read the optional workflow description.');
      return undefined;
    }
  }
}

/**
 * Build a runner safe to embed in a process whose stdout belongs to something
 * else: the Pi extension, where stdout is the TUI's screen and stdin its
 * keyboard, or the stdio MCP server, where stdout is the JSON-RPC stream.
 *
 * Silencing the console costs nothing. Every line still reaches `outputLines`,
 * which is what `RunWorkflowResult.output` returns, so the caller sees the same
 * text it always did; it just arrives as a value instead of as a side effect on
 * a shared terminal.
 *
 * A host that keeps its own record of the run passes `logger`, and gets every
 * line as it is written, including why a step failed. Its telemetry events
 * still reach the engine's own telemetry unless the host logger records them.
 */
function buildEmbeddedRunWorkflowLayer(
  dependencies: RunWorkflowDependencies,
  logger: Logger,
): Layer.Layer<RunWorkflow, never, never> {
  const { invocation } = dependencies;
  const options: Omit<
    RunWorkflowDependencies,
    | 'runtime'
    | 'parser'
    | 'serviceManager'
    | 'stepRunner'
    | 'jobRunner'
    | 'triggerService'
    | 'registry'
    | 'repairService'
    | 'runDirectoryService'
  > = {
    invocation,
    codeModeActive: dependencies.codeModeActive,
    ownsTerminal: false,
    launcherMetadata: dependencies.launcherMetadata ?? {
      pid: dependencies.runtime.workflowHost.processId,
      type: 'native',
    },
    stepExecutor: dependencies.stepExecutor,
    resolveSecrets: dependencies.resolveSecrets,
    resolveIdentity: dependencies.resolveIdentity,
    identityWorkspaceId: dependencies.identityWorkspaceId,
  };
  const runtimeLayer = Layer.succeed(WorkflowRuntimeEnv, dependencies.runtime);
  const parserLayer = dependencies.parser ? Layer.succeed(WorkflowParser, dependencies.parser) : WorkflowParserLive;
  const registryLayer = dependencies.registry
    ? Layer.succeed(WorkflowRegistry, dependencies.registry)
    : WorkflowRegistryLayer.pipe(Layer.provide(WorkflowRegistryCoordinatorLayer));
  const contentLayer = Layer.effect(
    WorkflowContent,
    Effect.gen(function* () {
      const runtime = yield* WorkflowRuntimeEnv;
      const registry = yield* WorkflowRegistry;
      return new WorkflowContentService(runtime, registry.writeCoordinator);
    }),
  );
  const runDirectoryLayer = dependencies.runDirectoryService
    ? Layer.succeed(RunDirectoryTag, dependencies.runDirectoryService)
    : RunDirectoryLayer.pipe(Layer.provide(contentLayer));
  const repairLayer = dependencies.repairService
    ? Layer.succeed(WorkflowRepair, dependencies.repairService)
    : WorkflowRepairLive;
  const serviceManagerLayer = dependencies.serviceManager
    ? Layer.succeed(BackgroundServices, dependencies.serviceManager)
    : BackgroundServicesLayer(logger, invocation);
  const stepRunnerLayer = dependencies.stepRunner
    ? Layer.succeed(StepRunner, dependencies.stepRunner)
    : Layer.unwrap(
        Effect.gen(function* () {
          const parser = yield* WorkflowParser;
          const runDirectoryService = yield* RunDirectoryTag;
          return StepRunnerLayer(
            parser,
            logger,
            runDirectoryService,
            false,
            dependencies.stepExecutor,
            dependencies.resolveSecrets,
            invocation,
          );
        }),
      );
  const jobRunnerLayer = dependencies.jobRunner
    ? Layer.succeed(JobRunner, dependencies.jobRunner)
    : JobRunnerLayer(logger, invocation);
  const triggerRunnerLayer = dependencies.triggerService
    ? Layer.succeed(TriggerRunner, dependencies.triggerService)
    : TriggerRunnerLayer(logger, invocation);

  const baseLayers = Layer.mergeAll(parserLayer, registryLayer, repairLayer, serviceManagerLayer);
  const directoryLayers = runDirectoryLayer.pipe(Layer.provideMerge(baseLayers));
  const stepLayers = stepRunnerLayer.pipe(Layer.provideMerge(directoryLayers));
  const runnersLayers = Layer.mergeAll(jobRunnerLayer, triggerRunnerLayer).pipe(Layer.provideMerge(stepLayers));
  return RunWorkflowLayer(logger, options).pipe(Layer.provide(runnersLayers.pipe(Layer.provideMerge(runtimeLayer))));
}

export function createEmbeddedRunWorkflowService(
  dependencies: RunWorkflowDependencies,
  logger?: Logger,
): RunWorkflowService {
  const silent = createWorkflowLogger({
    debug: () => {},
    info: () => {},
    error: () => {},
    warn: () => {},
  });
  const host: Logger = logger
    ? {
        ...logger,
        ...(logger.debug ? {} : { debug: silent.debug }),
        ...(logger.event ? {} : silent.event ? { event: silent.event } : {}),
        ...(logger.flush ? {} : silent.flush ? { flush: silent.flush } : {}),
      }
    : silent;
  const service = new RunWorkflowService(host, {
    ...dependencies,
    [DEFER_RUN_WORKFLOW_GRAPH]: true,
    launcherMetadata: dependencies.launcherMetadata ?? {
      pid: dependencies.runtime.workflowHost.processId,
      type: 'native',
    },
    ownsTerminal: false,
  } as RunWorkflowDependencies);
  let activeRun: RunWorkflowService | undefined;
  let pendingInterrupt: { signal: WorkflowSignal; context: WorkflowInterruptContext } | undefined;
  const runLogger = (service as unknown as { logger: Logger }).logger;
  const baseInterrupt = service.interrupt.bind(service);
  service.interrupt = (signal: WorkflowSignal, context: WorkflowInterruptContext) => {
    if (activeRun) {
      activeRun.interrupt(signal, context);
      return;
    }
    pendingInterrupt = { signal, context };
    if (dependencies.serviceManager || dependencies.stepRunner || dependencies.triggerService) {
      baseInterrupt(signal, context);
    }
  };
  const outputSink = service as unknown as { outputLines: string[] };
  service.runEffect = (input: RunWorkflowInput) =>
    Effect.scoped(
      Effect.gen(function* () {
        outputSink.outputLines.length = 0;
        const context = yield* Layer.build(buildEmbeddedRunWorkflowLayer(dependencies, runLogger));
        const built = Context.get(context, RunWorkflow);
        activeRun = built;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (activeRun === built) activeRun = undefined;
          }),
        );
        if (pendingInterrupt) {
          const { signal, context: interruptContext } = pendingInterrupt;
          pendingInterrupt = undefined;
          built.interrupt(signal, interruptContext);
        }
        const result = yield* built.runEffect(input);
        return { ...result, output: outputSink.outputLines.join('\n') };
      }),
    );
  const invocation = dependencies.invocation ?? dependencies.runtime.invocation ?? createUnmountedWorkflowInvocation();
  service.prepareAllocation = (input: RunWorkflowInput) =>
    runWorkflowBoundary(
      invocation,
      'workflow.prepare_allocation',
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(buildEmbeddedRunWorkflowLayer(dependencies, runLogger));
          const built = Context.get(context, RunWorkflow);
          return yield* workflowPromise(() => built.prepareAllocation(input));
        }),
      ),
    );
  return service;
}

export const RunWorkflowLayer = (
  logger?: Logger,
  options?: Omit<
    RunWorkflowDependencies,
    | 'runtime'
    | 'parser'
    | 'serviceManager'
    | 'stepRunner'
    | 'jobRunner'
    | 'triggerService'
    | 'registry'
    | 'repairService'
    | 'runDirectoryService'
  >,
) =>
  Layer.effect(
    RunWorkflow,
    Effect.gen(function* () {
      return new RunWorkflowService(logger, {
        ...options,
        runtime: yield* WorkflowRuntimeEnv,
        parser: yield* WorkflowParser,
        serviceManager: yield* BackgroundServices,
        stepRunner: yield* StepRunner,
        jobRunner: yield* JobRunner,
        triggerService: yield* TriggerRunner,
        registry: yield* WorkflowRegistry,
        repairService: yield* WorkflowRepair,
        runDirectoryService: yield* RunDirectoryTag,
      });
    }),
  );
