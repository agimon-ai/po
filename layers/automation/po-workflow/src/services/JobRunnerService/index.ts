/**
 * JobRunnerService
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

import { getOrThrow, pathExists } from '@agimon-ai/po-core/platform';
import { Cause, Effect, Exit, Layer } from 'effect';

import { WorkflowAuthorizationError } from '../../dataTypes/WorkflowAuthorizationError';
import {
  type WorkflowBoundaryFailure,
  workflowBoundaryCause,
  workflowBoundaryFailure,
} from '../../dataTypes/workflowBoundaryFailure';
import { WorkflowInterruptedError, WorkflowParkedError } from '../../dataTypes/workflowInterruptedErrors';
import type {
  Job,
  MatrixEntry,
  RunDirectory,
  Step,
  StepExecutionRef,
  WorkflowProgressEvent,
  WorkflowRunWait,
} from '../../schemas/workflowEngine';
import { RunDirectoryService } from '../RunDirectoryService';
import type { RunDirectoryWrite, StepArtifactSnapshot } from '../RunDirectoryService/types';
import {
  managedLeadInstructions,
  stepDecisionInstructions,
  WORKFLOW_DECISION_INSTRUCTIONS_ENV,
  WORKFLOW_RESTART_TARGETS_ENV,
  writeFixRequest,
} from '../StepDecisionService';
import type { StepRunnerService } from '../StepRunnerService';
import type { WorkflowContentRun } from '../workflowContent/type';
import type {
  JobIdentityAdmission,
  Logger,
  StepDecisionReport,
  StepRunBinding,
  StepRunOptions,
} from '../workflowEngine/type';
import { dirname, resolve } from '../workflowHost/path';
import { runWorkflowBoundary, type WorkflowInvocation } from '../workflowInvocation';
import {
  JobRunner,
  RunDirectory as RunDirectoryTag,
  StepRunner,
  WorkflowParser,
  WorkflowRuntimeEnv,
} from '../workflowLayers';
import type { WorkflowParserService } from '../WorkflowParserService';
import { summarizeWorkflowProgress, WorkflowProgressService } from '../WorkflowProgressService';
import { createUnmountedWorkflowInvocation, workflowPromise } from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import { runWorkflowSpan } from '../workflowTelemetry';

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const RED = '\x1b[31m';
const MAGENTA = '\x1b[35m';
const WORKFLOW_JOB_ID_ENV_KEY = 'WORKFLOW_JOB_ID';
const WORKFLOW_JOB_NAME_ENV_KEY = 'WORKFLOW_JOB_NAME';
const PROCESS_REGISTRY_TAG_ENV_KEY = 'PROCESS_REGISTRY_TAG';
const WORKFLOW_FIX_LOOP_DISABLED_ENV_KEY = 'WORKFLOW_FIX_LOOP_DISABLED';
const WORKFLOW_ACTIVE_REPAIR_PROMPT_ENV_KEY = 'WORKFLOW_ACTIVE_REPAIR_PROMPT';

type FixDecision = Extract<StepDecisionReport, { decision: 'fix' }>;

/** Each finished step's verdict, read back only when a parked job attempt resumes. */
const STEP_VERDICTS_FILE = 'steps.ndjson';

interface StepVerdict {
  epoch: string;
  job: string;
  matrixIndex: number;
  attempt: number;
  slot: string;
  step: string;
  ok: boolean;
  decisions?: StepDecisionReport[];
  failure?: string;
}

/** One run of a job: verdicts are kept under `epoch`, and a resumed job replays those of its parked attempt. */
interface JobJournal {
  readonly epoch: string;
  readonly job: string;
  readonly runDir?: string;
  readonly replay?: ReadonlyMap<string, StepVerdict>;
  readonly resume?: WorkflowRunWait;
}

/** Where a step sits in its job's attempt. */
interface VerdictSlot {
  readonly journal: JobJournal;
  readonly matrixIndex: number;
  readonly attempt: number;
  readonly slot: string;
}

function verdictKey(matrixIndex: number, attempt: number, slot: string): string {
  return `${matrixIndex}/${attempt}/${slot}`;
}
/** Every step a job runs, with parallel groups opened up. */
function jobSteps(job: Job): Step[] {
  return [...(job.preJob?.steps ?? []), ...(job.steps ?? []), ...(job.postJob?.steps ?? [])].flatMap(
    (step) => step.parallel ?? [step],
  );
}

/**
 * Whether a job's agents still end through fix.md: any job without templated
 * steps, and any with customRun or command-map steps beside them. Only a job
 * whose agents all run templated commands is told to use the native workflow
 * outcome tools alone.
 */
function usesFixFileContract(job: Job): boolean {
  const steps = jobSteps(job);
  const templated = steps.some((step) => Array.isArray(step.interactiveRun));
  const legacyAgent = steps.some(
    (step) =>
      step.customRun !== undefined || (step.interactiveRun !== undefined && !Array.isArray(step.interactiveRun)),
  );
  return !templated || legacyAgent;
}

function envFlagEnabled(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    String(value ?? '')
      .trim()
      .toLowerCase(),
  );
}

/**
 * The agent step that ends a sequence: the last step, or the last agent step
 * of a parallel group that ends it. A sequence that ends with a script has
 * none, since that script may still write what the job produces.
 */
function finalAgentStep(steps: readonly Step[]): Step | undefined {
  const last = steps.at(-1);
  if (last === undefined) return undefined;
  return ((last.parallel as Step[] | undefined) ?? [last])
    .filter((step) => step.interactiveRun !== undefined || step.customRun !== undefined)
    .at(-1);
}

/** What one attempt of a job writes: its outputs to hold, and a record after each step. */
interface AttemptWrites {
  /** Every entry the job produces. */
  produced: string[];
  /** The outputs this job has yet to write, as they stood when the attempt began. */
  outputs: StepArtifactSnapshot[];
  stepFinished(stepName: string): Promise<void>;
}

/**
 * Whether this job is the last to have written an entry: its latest record by a
 * job is this job's, from any attempt or earlier run of the job, so no other job
 * changed it since. A retry, or a job that skips work it already did, keeps its
 * own output; a file another job wrote after it must be written again. An edit
 * made outside any step, such as a person's fix between runs, is not another
 * job's output and leaves the job the last writer.
 */
function lastWrittenBy(records: readonly RunDirectoryWrite[], path: string, jobName: string): boolean {
  return records.filter((record) => record.path === path && record.job !== undefined).at(-1)?.job === jobName;
}

/**
 * The step of this job that a stopped process left unfinished: the progress log
 * says it started and nothing says it ended, so its writes were never recorded.
 */
function unfinishedStep(events: WorkflowProgressEvent[], jobName: string): string | undefined {
  return summarizeWorkflowProgress(events)
    .find((job) => job.name === jobName)
    ?.steps.filter((step) => step.status !== 'completed' && step.status !== 'failed')
    .at(-1)?.name;
}

/**
 * The outputs this job is not the last to have written, each with the job and
 * step that wrote it last, as a reason a reader can act on.
 */
function describeUnwritten(
  records: readonly RunDirectoryWrite[],
  jobName: string,
  paths: readonly string[],
): string | undefined {
  const unwritten = paths.flatMap((path) => {
    if (lastWrittenBy(records, path, jobName)) return [];
    const last = records.filter((record) => record.path === path && record.job !== undefined).at(-1);
    const by = last ? `last written by job "${last.job}", step "${last.step}"` : 'not written by any step';
    return [`${path} (${by})`];
  });
  return unwritten.length === 0
    ? undefined
    : `job "${jobName}" did not write what it produces: ${unwritten.join(', ')}`;
}

type JobRunnerError =
  | WorkflowAuthorizationError
  | WorkflowParkedError
  | WorkflowInterruptedError
  | WorkflowBoundaryFailure;

export class JobRunnerService {
  constructor(
    private runtime: WorkflowRuntimeContext,
    private parser: WorkflowParserService,
    private stepRunner: StepRunnerService,
    private logger: Logger,
    private runDirectoryService = new RunDirectoryService(runtime),
    private invocation?: WorkflowInvocation,
  ) {}

  private resolveInvocation(): WorkflowInvocation {
    return this.invocation ?? this.runtime.invocation ?? createUnmountedWorkflowInvocation();
  }

  async runJob(
    jobName: string,
    job: Job,
    context: {
      inputs: Map<string, string>;
      secrets: Map<string, string>;
      workflowEnv: Record<string, string>;
      workflowSystemPrompt?: string;
      jobOrder: string[];
      allJobs: Record<string, Job>;
      repairTriage?: boolean;
      /** Trusted invocation path; child verdicts use the injected ledger, never repair files. */
      managedChild?: boolean;
      activeRepairIssue?: string;
      /** Job that raised the active repair, when this job is inside its scope. */
      activeRepairVerificationJob?: string;
      allowRepairTerminalStop?: boolean;
      /** Fix cycles already raised in this run, and how many the run allows. */
      fixLoop?: { cycle: number; maxCycles: number };
      runDirectory?: RunDirectory;
      /** The run-directory entries a managed child is `produced-by`, held to a write during its attempt. */
      childOutputs?: RunDirectory['entries'];
      /** Why the job failed, when a step decided so; the run reports it instead of a generic reason. */
      onFailed?: (reason: string) => void;
      onPromptAssembled?: (assembly: { jobName: string; matrix: MatrixEntry; prompt: string }) => void;
      /** Admits each execution before its first step; a role-bound job without one runs nothing. */
      admitIdentity?: JobIdentityAdmission;
      /** Resume the job attempt this run parked in: finished steps replay and the waiting ones reopen. */
      resume?: WorkflowRunWait;
    },
    options: {
      runner?: string;
      dryRun: boolean;
      continueOnError: boolean;
      run?: StepRunBinding;
      workflowDir: string;
      /** A step failed; `reason` is its cause, kept by a managed child's invocation. */
      onFailure?: (reason: string) => void;
      maxRetries: number;
      onStepStarted?: (
        stepName: string,
        index: number,
        total: number,
        matrixIndex?: number,
        attempt?: number,
      ) => Promise<void> | void;
      onExecutionStateChange?: (state: 'paused' | 'resumed', stepName: string) => Promise<void> | void;
    },
  ): Promise<boolean> {
    return runWorkflowSpan(
      this.logger,
      'workflow.job',
      {
        'workflow.run.id': context.workflowEnv.WORKFLOW_RUN_ID ?? '',
        'workflow.job.name': jobName,
      },
      () => runWorkflowBoundary(this.resolveInvocation(), 'job_run', this.runJobEffect(jobName, job, context, options)),
    );
  }

  private runJobEffect(
    jobName: string,
    job: Job,
    context: Parameters<JobRunnerService['runJob']>[2],
    options: Parameters<JobRunnerService['runJob']>[3],
  ): Effect.Effect<boolean, JobRunnerError> {
    const parser = this.parser;
    const admitIdentity = this.admitIdentity.bind(this);
    const openJournal = this.openJournal.bind(this);
    const parkedAt = this.parkedAt.bind(this);
    const childWritesEffect = this.childWritesEffect.bind(this);
    const attemptWrites = this.attemptWrites.bind(this);
    const runStepSequenceEffect = this.runStepSequenceEffect.bind(this);
    const buildLifecycleAttributes = this.buildLifecycleAttributes.bind(this);
    return Effect.gen({ self: this }, function* () {
      const matrixCombos = parser.expandMatrix(job);
      const managedCompletion = context.managedChild === true || (job.children?.length ?? 0) > 0;
      const maxRetries = managedCompletion ? 1 : options.maxRetries;
      const journal = yield* workflowPromise(() =>
        openJournal(jobName, context.resume, options.dryRun ? undefined : context.workflowEnv.WORKFLOW_RUN_DIR),
      );

      for (const [matrixIndex, matrix] of matrixCombos.entries()) {
        const jobExecutionId = crypto.randomUUID();
        const matrixLabel =
          Object.keys(matrix).length > 0
            ? ` ${DIM}(${Object.entries(matrix)
                .map(([k, v]) => `${k}=${v}`)
                .join(', ')})${RESET}`
            : '';

        this.logger.info(`\n  ${MAGENTA}${BOLD}job${RESET} ${BOLD}${jobName}${RESET}${matrixLabel}`);
        this.logger.info(`  ${'─'.repeat(50)}`);

        // Merge env: workflow env -> job env
        const jobEnv: Record<string, string> = {
          ...context.workflowEnv,
          [WORKFLOW_JOB_ID_ENV_KEY]: jobExecutionId,
          [WORKFLOW_JOB_NAME_ENV_KEY]: jobName,
          [PROCESS_REGISTRY_TAG_ENV_KEY]: jobExecutionId,
        };
        if (job.env) {
          for (const [key, val] of Object.entries(job.env)) {
            jobEnv[key] = parser.interpolate(String(val), {
              inputs: context.inputs,
              matrix,
              secrets: context.secrets,
              env: jobEnv,
            });
          }
        }
        // Run identity belongs to the engine, not job-level overrides.
        for (const key of [
          'WORKFLOW_RUN_ID',
          'WORKFLOW_RUN_KEY',
          'WORKFLOW_RUN_DIR',
          'WORKFLOW_WORKSPACE',
          'WORKFLOW_PHASE',
        ]) {
          if (context.workflowEnv[key] !== undefined) jobEnv[key] = context.workflowEnv[key];
          else delete jobEnv[key];
        }
        jobEnv[WORKFLOW_JOB_ID_ENV_KEY] = jobExecutionId;
        jobEnv[WORKFLOW_JOB_NAME_ENV_KEY] = jobName;
        jobEnv[PROCESS_REGISTRY_TAG_ENV_KEY] = jobExecutionId;
        for (const key of [
          'WORKFLOW_ACTIVE_REPAIR_ID',
          'WORKFLOW_ACTIVE_REPAIR_DIR',
          'WORKFLOW_ACTIVE_REPAIR_FILE',
          'WORKFLOW_ACTIVE_ISSUE_FILE',
        ]) {
          if (context.workflowEnv[key]) {
            jobEnv[key] = context.workflowEnv[key];
          } else {
            delete jobEnv[key];
          }
        }
        if (!context.repairTriage) {
          delete jobEnv[WORKFLOW_ACTIVE_REPAIR_PROMPT_ENV_KEY];
        }
        const needs = typeof job.needs === 'string' ? [job.needs] : (job.needs ?? []);
        const requiredPredecessors = needs.filter(
          (name) => Object.keys(context.allJobs[name]?.['acceptance-criteria'] ?? {}).length > 0,
        );
        if (!options.dryRun && requiredPredecessors.length > 0) {
          const acceptExit = yield* Effect.exit(
            workflowPromise(() => this.stepRunner.validateJobAcceptance(jobName, jobEnv, requiredPredecessors)),
          );
          if (Exit.isFailure(acceptExit)) {
            const error = workflowBoundaryCause(Cause.squash(acceptExit.cause));
            const reason = error instanceof Error ? error.message : String(error);
            context.onFailed?.(reason);
            this.logger.error(reason);
            return false;
          }
        }
        this.logger.info(`    ${DIM}jobid${RESET} ${jobExecutionId}`);
        const fixLoopDisabled = managedCompletion || envFlagEnabled(jobEnv[WORKFLOW_FIX_LOOP_DISABLED_ENV_KEY]);
        const fixFileContract = usesFixFileContract(job);
        const currentJobIndex = context.jobOrder.indexOf(jobName);
        const reachedJobs = currentJobIndex >= 0 ? context.jobOrder.slice(0, currentJobIndex + 1) : [jobName];
        if (jobEnv.WORKFLOW_RUN_DIR && !managedCompletion) {
          // Steps record their outcome through the native workflow tools; these tell them
          // which jobs a fix may restart from, and what to tell their agents.
          const restartTargets = fixLoopDisabled || context.repairTriage ? [] : reachedJobs;
          jobEnv[WORKFLOW_RESTART_TARGETS_ENV] = restartTargets.join(',');
          jobEnv[WORKFLOW_DECISION_INSTRUCTIONS_ENV] = stepDecisionInstructions(jobName, restartTargets);
        } else if (jobEnv.WORKFLOW_RUN_DIR && context.managedChild !== true) {
          // A managed lead completes through its guard and never requests a fix, but may fail.
          jobEnv[WORKFLOW_RESTART_TARGETS_ENV] = '';
          jobEnv[WORKFLOW_DECISION_INSTRUCTIONS_ENV] = managedLeadInstructions(jobName);
        } else {
          delete jobEnv[WORKFLOW_RESTART_TARGETS_ENV];
          delete jobEnv[WORKFLOW_DECISION_INSTRUCTIONS_ENV];
        }
        let runDirectoryGuidance: string | undefined;
        if (jobEnv.WORKFLOW_RUN_DIR) {
          const inspection = yield* workflowPromise(() =>
            this.runDirectoryService.inspect(jobEnv.WORKFLOW_RUN_DIR, context.runDirectory, {
              jobName,
              jobOrder: context.jobOrder,
              planned: options.dryRun,
            }),
          );
          runDirectoryGuidance = this.runDirectoryService.formatInspection(inspection);
        }
        // Which step wrote each declared entry is recorded as each step
        // finishes, so a job that must write an entry is held to its own write,
        // not to one an earlier job made.
        const declaredEntries = context.runDirectory?.entries ?? [];
        const writesRun =
          options.dryRun || declaredEntries.length === 0 || !options.run || !jobEnv.WORKFLOW_RUN_DIR
            ? undefined
            : { runId: options.run.handle.runId, runDir: jobEnv.WORKFLOW_RUN_DIR };
        // What an unfinished step wrote before its process stopped is that step's
        // write, not nobody's, so a recovered job keeps the outputs it already wrote.
        const unfinished = writesRun
          ? unfinishedStep(
              (yield* workflowPromise(() => options.run!.registry.readProgress(writesRun.runId))) ?? [],
              jobName,
            )
          : undefined;
        if (writesRun && unfinished) {
          yield* workflowPromise(() =>
            this.runDirectoryService.recordWrites(writesRun, declaredEntries, {
              job: jobName,
              step: unfinished,
            }),
          );
        }
        const jobStartedAt = Date.now();
        yield* workflowPromise(async () =>
          this.logger.event?.('info', 'workflow.job.started', {
            attributes: buildLifecycleAttributes(jobEnv, {
              'workflow.job.attempt_limit': maxRetries,
            }),
          }),
        );

        // Inject system-prompt as env var (runner default + workflow-level + job-level)
        const promptParts: string[] = [];

        // Runner-level default prompt (fix.md convention + workflow structure)
        if (jobEnv.WORKFLOW_RUN_DIR && !fixLoopDisabled) {
          if (!context.repairTriage && fixFileContract) {
            const jobList = reachedJobs
              .map((name) => {
                const description = context.allJobs[name]?.description ?? 'No description provided.';
                return `  - Job key: ${name}\n    Description: ${description}`;
              })
              .join('\n');

            promptParts.push(
              `You are currently running job "${jobName}". Valid repair targets reached so far, including previous jobs and the current job:\n${jobList}\n\nWhen you have completed your task, you MUST either:\n1. If you find bugs, missing features, or issues that need fixes from a previous job, write to ${jobEnv.WORKFLOW_RUN_DIR}/fix.md with a YAML frontmatter restart-from field specifying which job key listed above should handle the fix, followed by a detailed description. Future jobs that are not listed above are not valid restart targets. Example:\n---\nrestart-from: ${jobName}\n---\nDescription of what needs to be fixed...\n\nThe workflow runner will restart from the specified job. Only create fix.md for issues that require code changes, and fix minor issues yourself.\n2. Otherwise, stop. Do not continue with unrelated work.`,
            );
            const budget = context.fixLoop
              ? ` This run has raised ${context.fixLoop.cycle} of ${context.fixLoop.maxCycles} allowed fix cycles.`
              : '';
            promptParts.push(
              `fix.md is the only way you can fail this job. Ending your session always counts as success, so a failure written only to a report, a review, or chat is recorded as success.${budget} If this job's result is not acceptable, you MUST write ${jobEnv.WORKFLOW_RUN_DIR}/fix.md, even when you believe the fix budget is exhausted. Do not decide that yourself: the runner counts fix cycles and fails the run with a nonzero exit once the budget is spent. If a failure has no earlier job to repair, use restart-from: ${jobName}.`,
            );
          }

          if (
            jobEnv.WORKFLOW_ACTIVE_REPAIR_ID &&
            jobEnv.WORKFLOW_ACTIVE_REPAIR_FILE &&
            jobEnv.WORKFLOW_ACTIVE_ISSUE_FILE
          ) {
            promptParts.push(
              context.repairTriage
                ? `You are triaging pending repair ${jobEnv.WORKFLOW_ACTIVE_REPAIR_ID}. Read the complete repair request from ${jobEnv.WORKFLOW_ACTIVE_ISSUE_FILE} and job tracking from ${jobEnv.WORKFLOW_ACTIVE_REPAIR_FILE}. Use only this repair. Do not scan historical issue folders, and do not edit or delete issue.md or the runner-owned repair.json.`
                : `This job is part of active repair ${jobEnv.WORKFLOW_ACTIVE_REPAIR_ID}. Read the complete repair request from ${jobEnv.WORKFLOW_ACTIVE_ISSUE_FILE} and job tracking from ${jobEnv.WORKFLOW_ACTIVE_REPAIR_FILE} before working. Use only this active repair. Do not scan historical issue folders, and do not edit or delete issue.md or the runner-owned repair.json.`,
            );
            if (context.activeRepairIssue) {
              promptParts.push(`Active repair request:\n\n${context.activeRepairIssue}`);
            }
            if (!context.repairTriage && context.activeRepairVerificationJob) {
              const verifierIndex = context.jobOrder.indexOf(context.activeRepairVerificationJob);
              const currentIndex = context.jobOrder.indexOf(jobName);
              const forwardTargets =
                currentIndex >= 0 && verifierIndex > currentIndex
                  ? context.jobOrder.slice(currentIndex + 1, verifierIndex + 1)
                  : [];
              if (forwardTargets.length > 0) {
                const targetList = forwardTargets
                  .map((name) => {
                    const description = context.allJobs[name]?.description ?? 'No description provided.';
                    return `  - Job key: ${name}\n    Description: ${description}`;
                  })
                  .join('\n');
                promptParts.push(
                  `This repair replays every job from here to "${context.activeRepairVerificationJob}", the job that raised it. If the fix is fully complete and some of those jobs have no work left to do for it, you may skip ahead by writing ${jobEnv.WORKFLOW_RUN_DIR}/proceed.md with this YAML frontmatter:\n---\nproceed-to: ${context.activeRepairVerificationJob}\n---\nThen explain why the skipped jobs are unnecessary. Valid forward targets:\n${targetList}\n\nUse proceed-to: ${context.activeRepairVerificationJob} to go straight back to the job that raised the fix. Skipped jobs will not run, so their outputs will not be refreshed; skip a job only when you are certain this fix does not change what it would produce. If you are unsure, do not write proceed.md and the workflow continues job by job. If you instead found a new issue, write fix.md — it always takes precedence over proceed.md.`,
                );
              }
            }
            if ((context.repairTriage || context.allowRepairTerminalStop) && fixFileContract) {
              promptParts.push(
                `If this repair cannot proceed because of a proven external blocker, write ${jobEnv.WORKFLOW_RUN_DIR}/fix.md with this YAML frontmatter:\n---\nstatus: stop\n---\nThen explain the blocker and the evidence. Use status: stop only for a confirmed blocker that cannot be fixed within this workflow run.`,
              );
            }
            if (context.repairTriage && jobEnv.WORKFLOW_ACTIVE_REPAIR_PROMPT) {
              promptParts.push(jobEnv.WORKFLOW_ACTIVE_REPAIR_PROMPT);
            }
          }
        }

        if (context.workflowSystemPrompt) {
          promptParts.push(
            parser.interpolate(context.workflowSystemPrompt, {
              inputs: context.inputs,
              matrix,
              secrets: context.secrets,
              env: jobEnv,
            }),
          );
        }
        if (runDirectoryGuidance) {
          promptParts.push(runDirectoryGuidance);
        }
        if (job['system-prompt']) {
          promptParts.push(
            parser.interpolate(job['system-prompt'], {
              inputs: context.inputs,
              matrix,
              secrets: context.secrets,
              env: jobEnv,
            }),
          );
        }
        if (promptParts.length > 0) {
          const prompt = promptParts.join('\n\n');
          jobEnv.JOB_SYSTEM_PROMPT = prompt;
          context.onPromptAssembled?.({ jobName, matrix, prompt });
          this.logger.info(
            `    ${DIM}prompt${RESET} ${prompt.split('\n')[0].slice(0, 80)}${prompt.includes('\n') ? '...' : ''}`,
          );
        }

        // Point steps at the read-only context export rendered from the run record
        const contextPath = job.context
          ? parser.interpolate(job.context, {
              inputs: context.inputs,
              matrix,
              secrets: context.secrets,
              env: jobEnv,
            })
          : jobEnv.CONTEXT_FILE;

        if (contextPath) {
          const resolvedPath = resolve(this.runtime.cwd, options.workflowDir, contextPath);
          if (yield* workflowPromise(() => pathExists(this.runtime.fs, resolvedPath, this.runtime.ioContext))) {
            jobEnv.WORKFLOW_CONTEXT = resolvedPath;
            jobEnv.WORKFLOW_CONTEXT_FILE = resolvedPath;
            this.logger.info(`    ${DIM}ctx  ${RESET} ${contextPath}`);
          } else if (!options.dryRun) {
            this.logger.warn(`    ${YELLOW}warn${RESET}  context file not found: ${contextPath}`);
          }
        }

        // Load or initialize changelog file
        if (jobEnv.CHANGELOG_FILE) {
          const changelogPath = resolve(this.runtime.cwd, options.workflowDir, jobEnv.CHANGELOG_FILE);
          const changelogDir = dirname(changelogPath);
          if (!(yield* workflowPromise(() => pathExists(this.runtime.fs, changelogDir, this.runtime.ioContext)))) {
            getOrThrow(
              yield* workflowPromise(() =>
                this.runtime.fs.createDir(changelogDir, { recursive: true }, this.runtime.ioContext),
              ),
            );
          }
          if (!(yield* workflowPromise(() => pathExists(this.runtime.fs, changelogPath, this.runtime.ioContext)))) {
            getOrThrow(
              yield* workflowPromise(() =>
                this.runtime.fs.writeFile(changelogPath, '# Changelog\n', this.runtime.ioContext),
              ),
            );
          }
          jobEnv.WORKFLOW_CHANGELOG = changelogPath;
          this.logger.info(`    ${DIM}log  ${RESET} changelog at ${jobEnv.CHANGELOG_FILE}`);
        }

        const stepContext = {
          inputs: context.inputs,
          matrix,
          secrets: context.secrets,
          env: jobEnv,
        };

        let jobPassed = false;
        const preJobSteps = job.preJob?.steps ?? [];
        const mainSteps = job.steps ?? [];
        const postJobSteps = job.postJob?.steps ?? [];

        let decidedFailure: string | undefined;
        let unwrittenOutputs: string | undefined;
        let fixRequested = false;
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
          unwrittenOutputs = undefined;
          if (attempt > 1) {
            this.logger.info(
              `\n  ${YELLOW}retry${RESET} ${BOLD}${jobName}${RESET}${matrixLabel} (attempt ${attempt}/${maxRetries})`,
            );
            this.logger.info(`  ${'─'.repeat(50)}`);
          }

          // A change made outside a step since the last one finished is nobody's write.
          const baseline = writesRun
            ? yield* workflowPromise(() => this.runDirectoryService.recordWrites(writesRun, declaredEntries))
            : undefined;
          const writes =
            writesRun && baseline
              ? attemptWrites(writesRun, jobName, jobEnv, baseline, declaredEntries)
              : context.childOutputs?.length && jobEnv.WORKFLOW_RUN_DIR
                ? yield* childWritesEffect(jobName, jobEnv.WORKFLOW_RUN_DIR, context.childOutputs)
                : undefined;

          // Admission comes before every attempt's first step, so a binding
          // revoked since the last attempt stops the job instead of re-routing it.
          let attemptOptions: StepRunOptions = options;
          const admitExit = yield* Effect.exit(
            workflowPromise(() => admitIdentity(jobName, job, matrixIndex, context.admitIdentity)),
          );
          if (Exit.isFailure(admitExit)) {
            const error = workflowBoundaryCause(Cause.squash(admitExit.cause));
            decidedFailure = `Job "${jobName}" was not admitted: ${error instanceof Error ? error.message : String(error)}`;
            break;
          }
          if (admitExit.value !== undefined) attemptOptions = { ...options, ...admitExit.value };

          const decisions: StepDecisionReport[] = [];
          let allStepsPassed = true;
          const seqExit = yield* Effect.exit(
            Effect.gen({ self: this }, function* () {
              if (preJobSteps.length > 0) {
                allStepsPassed = yield* runStepSequenceEffect(
                  preJobSteps,
                  'preJob',
                  stepContext,
                  attemptOptions,
                  matrixIndex,
                  attempt,
                  decisions,
                  journal,
                  writes && { ...writes, outputs: [] },
                );
              }

              if (allStepsPassed && decisions.length === 0) {
                allStepsPassed = yield* runStepSequenceEffect(
                  mainSteps,
                  'steps',
                  stepContext,
                  attemptOptions,
                  matrixIndex,
                  attempt,
                  decisions,
                  journal,
                  writes,
                );
              }

              if (postJobSteps.length > 0) {
                const postJobPassed = yield* runStepSequenceEffect(
                  postJobSteps,
                  'postJob',
                  stepContext,
                  attemptOptions,
                  matrixIndex,
                  attempt,
                  decisions,
                  journal,
                  writes && { ...writes, outputs: [] },
                );
                allStepsPassed = allStepsPassed && postJobPassed;
              }
            }),
          );
          if (Exit.isFailure(seqExit)) {
            if (Cause.hasInterruptsOnly(seqExit.cause)) {
              return yield* Effect.failCause(seqExit.cause);
            }
            const error = workflowBoundaryCause(Cause.squash(seqExit.cause));
            const parked = parkedAt(error, journal, matrixIndex, attempt);
            return yield* parked instanceof WorkflowParkedError || parked instanceof WorkflowInterruptedError
              ? Effect.fail(parked)
              : Effect.fail(workflowBoundaryFailure(parked));
          }

          // The job must be the last to have written every output it produces.
          if (allStepsPassed && decisions.length === 0 && writes) {
            if (writesRun) {
              unwrittenOutputs = describeUnwritten(
                yield* workflowPromise(() => this.runDirectoryService.readWrites(writesRun.runId)),
                jobName,
                writes.produced,
              );
            } else if (jobEnv.WORKFLOW_RUN_DIR) {
              // A managed child has no write records: its outputs must have changed since the attempt began.
              const missing = yield* workflowPromise(() =>
                this.runDirectoryService.findStepArtifactWarnings(jobEnv.WORKFLOW_RUN_DIR, writes.outputs),
              );
              if (missing.length > 0)
                unwrittenOutputs = `job "${jobName}" did not write: ${missing.map((item) => `${item.path} (${item.status})`).join(', ')}`;
            }
            if (unwrittenOutputs) {
              const failureReason = unwrittenOutputs;
              allStepsPassed = false;
              this.logger.error(`    ${RED}error${RESET} ${failureReason}`);
              yield* workflowPromise(async () =>
                this.logger.event?.('error', 'workflow.job.outputs_unwritten', {
                  attributes: buildLifecycleAttributes(jobEnv, {
                    'workflow.job.attempt': attempt,
                    'workflow.job.failure_reason': failureReason,
                  }),
                }),
              );
            }
          }

          // A step that decided the job cannot finish ends the run: retrying
          // would only repeat the blocker it reported.
          const failure = decisions.find((decision) => decision.decision === 'fail');
          if (failure) {
            decidedFailure = `Step "${failure.step}" failed: ${failure.reason}`;
            break;
          }

          // Fix requests, from agents and failing restart-from checks alike,
          // become one repair: the job passes and the run loops back once.
          const fixes = decisions.filter((decision): decision is FixDecision => decision.decision === 'fix');
          if (fixes.length > 0) {
            if (!jobEnv.WORKFLOW_RUN_DIR || fixLoopDisabled || options.dryRun) {
              decidedFailure = `Step "${fixes[0]?.step}" requested a fix, but this run cannot loop back: ${fixes[0]?.reason}`;
              break;
            }
            const restartFrom = yield* workflowPromise(() =>
              writeFixRequest(this.runtime, jobEnv.WORKFLOW_RUN_DIR, context.jobOrder, jobName, fixes),
            );
            this.logger.warn(
              `  ${YELLOW}Job "${jobName}" requested ${fixes.length} fix${fixes.length === 1 ? '' : 'es'}; restarting from "${restartFrom}"${RESET}`,
            );
            jobPassed = true;
            fixRequested = true;
            break;
          }

          if (allStepsPassed && !options.dryRun && Object.keys(job['acceptance-criteria'] ?? {}).length > 0) {
            const acceptExit = yield* Effect.exit(
              workflowPromise(() => this.stepRunner.validateJobAcceptance(jobName, jobEnv, [jobName])),
            );
            if (Exit.isFailure(acceptExit)) {
              const error = workflowBoundaryCause(Cause.squash(acceptExit.cause));
              decidedFailure = error instanceof Error ? error.message : String(error);
              allStepsPassed = false;
            }
          }
          if (allStepsPassed) {
            jobPassed = true;
            break;
          }

          if (attempt < maxRetries) {
            this.logger.warn(`  ${YELLOW}Job "${jobName}" failed, retrying...${RESET}`);
          }
        }

        if (decidedFailure) {
          context.onFailed?.(decidedFailure);
          this.logger.error(`\n  ${RED}${decidedFailure}${RESET}`);
        }

        if (!jobPassed) {
          // The last attempt failed on what it did not write: that is why the job failed.
          if (!decidedFailure && unwrittenOutputs) context.onFailed?.(unwrittenOutputs);
          this.logger.error(`\n  ${RED}Job "${jobName}" failed after ${maxRetries} attempts${RESET}`);
          yield* workflowPromise(async () =>
            this.logger.event?.('error', 'workflow.job.finished', {
              attributes: buildLifecycleAttributes(jobEnv, {
                'workflow.job.duration_ms': Date.now() - jobStartedAt,
                'workflow.job.outcome': 'failed',
              }),
            }),
          );
          if (decidedFailure || job.strategy?.['fail-fast'] !== false) {
            return false;
          }
        } else {
          this.logger.info(`  ${GREEN}Job "${jobName}" completed${RESET}${matrixLabel}`);
          yield* workflowPromise(async () =>
            this.logger.event?.('info', 'workflow.job.finished', {
              attributes: buildLifecycleAttributes(jobEnv, {
                'workflow.job.duration_ms': Date.now() - jobStartedAt,
                'workflow.job.outcome': fixRequested ? 'fix' : 'success',
              }),
            }),
          );
          // The loop back reruns this job, so its remaining matrix entries would
          // only run against the state the fix is about to change.
          if (fixRequested) return true;
        }
      }

      return true;
    });
  }

  /** The profile this execution runs as, or undefined where no admission applies. */
  private async admitIdentity(
    jobName: string,
    job: Job,
    matrixIndex: number,
    admit: JobIdentityAdmission | undefined,
  ): Promise<Awaited<ReturnType<JobIdentityAdmission>>> {
    const roles = job.identity?.roles;
    if (admit === undefined) {
      if (roles)
        throw new WorkflowAuthorizationError({
          code: 'WORKFLOW_IDENTITY_PROVIDER_MISSING',
          message: `this host binds no identity provider for roles ${roles.join(', ')}.`,
          context: { job: jobName, matrixIndex, roles },
        });
      return undefined;
    }
    return await admit({ job: jobName, matrixIndex, roles });
  }

  /** The verdicts this job keeps; a resumed job reads back those recorded under its parked epoch. */
  private async openJournal(
    job: string,
    resume: WorkflowRunWait | undefined,
    runDir: string | undefined,
  ): Promise<JobJournal> {
    const epoch = resume?.epoch ?? crypto.randomUUID();
    if (resume === undefined || runDir === undefined) return { epoch, job, runDir, resume };
    const replay = new Map<string, StepVerdict>();
    const path = resolve(runDir, STEP_VERDICTS_FILE);
    if (await pathExists(this.runtime.fs, path, this.runtime.ioContext)) {
      for (const line of getOrThrow(await this.runtime.fs.readTextFile(path, this.runtime.ioContext)).split('\n')) {
        let verdict: StepVerdict | null;
        try {
          verdict = JSON.parse(line) as StepVerdict | null;
        } catch {
          // A torn line loses only its own verdict; that step runs again.
          continue;
        }
        if (verdict?.epoch === epoch && verdict.job === job)
          replay.set(verdictKey(verdict.matrixIndex, verdict.attempt, verdict.slot), verdict);
      }
    }
    return { epoch, job, runDir, resume, replay };
  }

  /** Keep a finished step's verdict for a resume. A lost one only means the step runs again. */
  private async recordVerdict(journal: JobJournal, verdict: StepVerdict): Promise<void> {
    if (journal.runDir === undefined) return;
    try {
      getOrThrow(
        await this.runtime.fs.appendFile(
          resolve(journal.runDir, STEP_VERDICTS_FILE),
          `${JSON.stringify(verdict)}\n`,
          this.runtime.ioContext,
        ),
      );
    } catch (error) {
      this.logger.warn(
        `    ${YELLOW}warn${RESET}  step verdict not kept for "${verdict.step}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** A park from inside an attempt, with where the job resumes it; any other error unchanged. */
  private parkedAt(error: unknown, journal: JobJournal, matrixIndex: number, attempt: number): unknown {
    if (!(error instanceof WorkflowParkedError) || error.wait !== undefined) return error;
    const entries = error.steps.flatMap(({ slot, ...step }) => (slot === undefined ? [] : [{ ...step, slot }]));
    if (entries.length === 0) return error;
    return new WorkflowParkedError({
      steps: error.steps,
      wait: {
        epoch: journal.epoch,
        job: journal.job,
        jobAttempt: attempt,
        matrixIndex,
        entries,
      },
    });
  }
  /** A managed child keeps no write records, so its outputs are held to a change since the attempt began. */
  private childWritesEffect(
    jobName: string,
    runDir: string,
    entries: RunDirectory['entries'],
  ): Effect.Effect<AttemptWrites, WorkflowBoundaryFailure> {
    return Effect.gen({ self: this }, function* () {
      const outputs = yield* Effect.forEach(
        entries,
        (entry) =>
          workflowPromise(async () => {
            const state = await this.runDirectoryService.entryState(runDir, entry.path, entry.kind);
            return {
              path: entry.path,
              kind: entry.kind,
              description: entry.description,
              job: jobName,
              fingerprint: state.sha,
              mtimeMs: state.mtimeMs,
            };
          }),
        { concurrency: 16 },
      );
      return { produced: entries.map((entry) => entry.path), outputs, stepFinished: async () => undefined };
    });
  }

  /**
   * An attempt's outputs, taken from the records at its start, and the record
   * each finished step adds. The step that ends the job is reminded only of
   * outputs another job, or no step, wrote last.
   */
  private attemptWrites(
    run: WorkflowContentRun,
    jobName: string,
    env: Record<string, string>,
    baseline: readonly RunDirectoryWrite[],
    entries: RunDirectory['entries'],
  ): AttemptWrites {
    const latest = new Map(baseline.map((record) => [record.path, record]));
    const jobId = env[WORKFLOW_JOB_ID_ENV_KEY];
    const produced = entries.filter((entry) => entry['produced-by']?.includes(jobName));
    return {
      produced: produced.map((entry) => entry.path),
      outputs: produced
        .filter((entry) => !lastWrittenBy(baseline, entry.path, jobName))
        .map((entry) => ({
          path: entry.path,
          kind: entry.kind,
          description: entry.description,
          job: jobName,
          fingerprint: latest.get(entry.path)?.sha,
          mtimeMs: latest.get(entry.path)?.mtimeMs,
        })),
      stepFinished: async (step) => {
        await this.runDirectoryService.recordWrites(run, entries, {
          job: jobName,
          step,
          ...(jobId ? { jobId } : {}),
        });
      },
    };
  }

  /**
   * Run steps in order, recording each transition.
   *
   * The recorder writes to the bound run's store events; the job name comes from
   * the environment, where it already is for telemetry. A step sequence without
   * a bound run records nothing.
   */
  private runStepSequenceEffect(
    steps: Job['steps'],
    sequence: 'preJob' | 'steps' | 'postJob',
    context: Parameters<StepRunnerService['runStep']>[1],
    options: Parameters<StepRunnerService['runStep']>[2],
    matrixIndex: number,
    attempt: number,
    decisions: StepDecisionReport[],
    journal: JobJournal,
    writes?: AttemptWrites,
  ): Effect.Effect<boolean, WorkflowParkedError | WorkflowInterruptedError | WorkflowBoundaryFailure> {
    const runTrackedStep = this.runTrackedStep.bind(this);
    const runParallelGroupEffect = this.runParallelGroupEffect.bind(this);
    return Effect.gen({ self: this }, function* () {
      const env = context.env ?? {};
      // An agent step that ends the job is reminded of the job's outputs before it
      // stops; a job that ends with a script is only checked once it ends.
      const jobOutputs = writes?.outputs ?? [];
      const outputOwner = jobOutputs.length > 0 ? finalAgentStep(steps) : undefined;
      const stepOptions: StepRunOptions = { ...options, matrixIndex };
      const optionsFor = (step: Step): StepRunOptions =>
        step === outputOwner ? { ...stepOptions, jobOutputs } : stepOptions;
      const progress =
        options.run && !options.run.ephemeral
          ? options.run.registry.progressFor(options.run.handle.runId)
          : new WorkflowProgressService(undefined);
      const jobName = env[WORKFLOW_JOB_NAME_ENV_KEY] ?? '';
      const onDecision = (decision: StepDecisionReport) => {
        decisions.push(decision);
      };

      for (const [index, step] of steps.entries()) {
        // Unnamed steps are common, so fall back to a stable positional label
        // rather than recording an empty name a reader cannot match up.
        const stepName = step.name ?? `step ${index + 1}`;
        const started = () => options.onStepStarted?.(stepName, index, steps.length, matrixIndex, attempt);
        const at: VerdictSlot = { journal, matrixIndex, attempt, slot: `${sequence}/${index}` };
        const ok = step.parallel
          ? yield* runParallelGroupEffect(
              step.parallel,
              stepName,
              started,
              context,
              optionsFor,
              onDecision,
              progress,
              jobName,
              at,
              writes?.stepFinished.bind(writes),
            )
          : yield* workflowPromise(() =>
              runTrackedStep(
                step,
                stepName,
                context,
                optionsFor(step),
                onDecision,
                progress,
                jobName,
                {
                  index,
                  total: steps.length,
                  started,
                  finished: writes?.stepFinished.bind(writes),
                },
                at,
              ),
            );
        if (!ok) {
          return false;
        }
        // A decided step ends the sequence: a fix reruns these steps after the
        // loop back, and a failure ends the run.
        if (decisions.length > 0) {
          return true;
        }
      }

      return true;
    });
  }

  /**
   * Run one step, recording its transitions in the run progress log and its verdict in the journal. A step that
   * finished before its run parked replays that verdict instead of running; the parked step reopens its session.
   */
  private async runTrackedStep(
    step: Step,
    stepName: string,
    context: Parameters<StepRunnerService['runStep']>[1],
    options: StepRunOptions,
    onDecision: (decision: StepDecisionReport) => void,
    progress: WorkflowProgressService,
    jobName: string,
    position: {
      index: number;
      total: number;
      group?: string;
      started?: () => Promise<void> | void;
      /** Records what the step wrote, once it ended either way. */
      finished?: (stepName: string) => Promise<void>;
    },
    { journal, matrixIndex, attempt, slot }: VerdictSlot,
    runner: StepRunnerService = this.stepRunner,
  ): Promise<boolean> {
    const replayed = journal.replay?.get(verdictKey(matrixIndex, attempt, slot));
    if (replayed !== undefined) {
      for (const decision of replayed.decisions ?? []) onDecision(decision);
      if (!replayed.ok) options.onFailure?.(replayed.failure ?? 'The step failed.');
      return replayed.ok;
    }
    const resume = journal.resume;
    const hydrate =
      resume?.matrixIndex === matrixIndex && resume.jobAttempt === attempt
        ? resume.entries.find((entry) => entry.slot === slot)
        : undefined;
    await progress.stepStarted(jobName, stepName, position.index, position.total, position.group);
    await position.started?.();
    let failure: string | undefined;
    const stepDecisions: StepDecisionReport[] = [];
    const stepOptions: StepRunOptions = {
      ...options,
      ...(hydrate === undefined ? {} : { hydrate }),
      onDecision: (decision: StepDecisionReport) => {
        stepDecisions.push(decision);
        onDecision(decision);
      },
      onFailure: (reason: string) => {
        failure = reason;
        options.onFailure?.(reason);
      },
      onExecutionStateChange: async (state: 'paused' | 'resumed', pausedStepName: string) => {
        await options.onExecutionStateChange?.(state, pausedStepName);
        await progress.stepFinished(jobName, pausedStepName, state);
      },
      onExecutionStarted: async (ref: StepExecutionRef) => {
        await options.onExecutionStarted?.(ref);
        await progress.stepExecutionStarted(jobName, stepName, ref);
      },
    };
    let ok: boolean;
    try {
      ok = await runner.runStep(step, context, stepOptions);
    } catch (error) {
      if (error instanceof WorkflowParkedError)
        throw new WorkflowParkedError({ steps: error.steps.map((parked) => ({ ...parked, slot })) });
      throw error;
    }
    await position.finished?.(stepName);
    await progress.stepFinished(jobName, stepName, ok ? 'completed' : 'failed', ok ? undefined : failure);
    await this.recordVerdict(journal, {
      epoch: journal.epoch,
      job: journal.job,
      matrixIndex,
      attempt,
      slot,
      step: stepName,
      ok,
      ...(stepDecisions.length === 0 ? {} : { decisions: stepDecisions }),
      ...(failure === undefined ? {} : { failure }),
    });
    return ok;
  }

  /**
   * Run a parallel group: every step at once, each on a runner of its own.
   *
   * No step is cancelled when another fails, so every fix request of the
   * group is collected and one loop back fixes them all. An interruption is
   * rethrown once every step has settled; it wins over steps that parked, which
   * park together once nothing else in the group runs.
   */
  private runParallelGroupEffect(
    steps: Step[],
    groupName: string,
    started: () => Promise<void> | void,
    context: Parameters<StepRunnerService['runStep']>[1],
    optionsFor: (step: Step) => StepRunOptions,
    onDecision: (decision: StepDecisionReport) => void,
    progress: WorkflowProgressService,
    jobName: string,
    group: VerdictSlot,
    finished?: (stepName: string) => Promise<void>,
  ): Effect.Effect<boolean, WorkflowParkedError | WorkflowInterruptedError | WorkflowBoundaryFailure> {
    // The execution cursor names the group; the progress log names each step.
    const runTrackedStep = this.runTrackedStep.bind(this);
    return Effect.gen({ self: this }, function* () {
      yield* workflowPromise(async () => started());
      const results = yield* Effect.forEach(
        steps,
        (step, index) => {
          const stepName = step.name ?? `${groupName} ${index + 1}`;
          // Never release a runner while its host operation is still settling.
          return Effect.exit(
            Effect.scoped(
              Effect.gen({ self: this }, function* () {
                const runner = yield* this.stepRunner.forkScoped(stepName);
                return yield* Effect.uninterruptible(
                  workflowPromise(() =>
                    runTrackedStep(
                      { ...step, name: stepName },
                      stepName,
                      context,
                      optionsFor(step),
                      onDecision,
                      progress,
                      jobName,
                      { index, total: steps.length, group: groupName, finished },
                      { ...group, slot: `${group.slot}/${index}` },
                      runner,
                    ),
                  ),
                );
              }),
            ),
          );
        },
        { concurrency: 'unbounded' },
      );
      for (const result of results) {
        if (Exit.isSuccess(result)) continue;
        if (Cause.hasInterruptsOnly(result.cause)) {
          return yield* Effect.failCause(result.cause);
        }
        const reason = workflowBoundaryCause(Cause.squash(result.cause));
        if (!(reason instanceof WorkflowParkedError)) {
          return yield* reason instanceof WorkflowInterruptedError
            ? Effect.fail(reason)
            : Effect.fail(workflowBoundaryFailure(reason));
        }
      }
      const parked = results.flatMap((result) => {
        if (Exit.isSuccess(result)) return [];
        const reason = workflowBoundaryCause(Cause.squash(result.cause));
        return reason instanceof WorkflowParkedError ? [reason] : [];
      });
      if (parked.length > 0) {
        return yield* new WorkflowParkedError({ steps: parked.flatMap((reason) => reason.steps) });
      }
      return results.every((result) => Exit.isSuccess(result) && result.value);
    });
  }

  private buildLifecycleAttributes(
    env: Record<string, string>,
    attributes: Record<string, string | number | boolean>,
  ): Record<string, string | number | boolean> {
    return {
      'workflow.id': env.WORKFLOW_ID ?? '',
      'workflow.name': env.WORKFLOW_NAME ?? '',
      'workflow.workspace': env.WORKFLOW_WORKSPACE ?? '',
      'workflow.run.id': env.WORKFLOW_RUN_ID ?? '',
      'workflow.run.key': env.WORKFLOW_RUN_KEY ?? '',
      'workflow.phase': env.WORKFLOW_PHASE ?? 'job',
      'workflow.job.id': env[WORKFLOW_JOB_ID_ENV_KEY] ?? '',
      'workflow.job.name': env[WORKFLOW_JOB_NAME_ENV_KEY] ?? '',
      ...(env.WORKFLOW_ACTIVE_REPAIR_ID ? { 'workflow.repair.id': env.WORKFLOW_ACTIVE_REPAIR_ID } : {}),
      ...attributes,
    };
  }
}

export const JobRunnerLayer = (logger: Logger, invocation?: WorkflowInvocation) =>
  Layer.effect(
    JobRunner,
    Effect.gen(function* () {
      return new JobRunnerService(
        yield* WorkflowRuntimeEnv,
        yield* WorkflowParser,
        yield* StepRunner,
        logger,
        yield* RunDirectoryTag,
        invocation,
      );
    }),
  );
