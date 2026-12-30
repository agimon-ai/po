import {
  BACKGROUND_RUNNER_DEADLINE_MS,
  BACKGROUND_WORK_HOLDING_PROVIDERS,
  holdsSettledSession,
  holdsSettledSessionAfterRunnerDeadline,
} from '@agimon-ai/po-core/backgroundWork';
import {
  parsePoSessionWorkflowStep,
  type PoHubSessionSelection,
  WORKFLOW_STEP_SESSION_PROVENANCE,
} from '@agimon-ai/po-core/hubChannel';
import { getOrThrow, pathExists } from '@agimon-ai/po-core/platform';
import type {
  PoWorkflowAllocation,
  PoWorkflowContextService,
  PoWorkflowExpectedIdentity,
} from '@agimon-ai/po-core/workflow';
import { Cause, Clock, Deferred, Effect, Exit, Option } from 'effect';

import { WorkflowAuthorizationError } from '../../dataTypes/WorkflowAuthorizationError';
import { workflowBoundaryCause, type WorkflowBoundaryFailure } from '../../dataTypes/workflowBoundaryFailure';
import { WorkflowConfigurationError } from '../../dataTypes/WorkflowConfigurationError';
import { isWorkflowEnvironmentError } from '../../dataTypes/WorkflowEnvironmentError';
import { WorkflowExecutionError } from '../../dataTypes/WorkflowExecutionError';
import { WorkflowLifecycleError } from '../../dataTypes/WorkflowLifecycleError';
import { WorkflowReferenceError } from '../../dataTypes/WorkflowReferenceError';
import {
  PO_RUN_CONFIG_KEYS,
  type PoRunConfig,
  poRunConfigSchema,
  poTemplateRunConfigSchema,
} from '../../schemas/runConfig';
import type { Job, Step, Workflow } from '../../schemas/workflowEngine';
import { STEP_PANE_REF_KIND, STEP_SESSION_REF_KIND } from '../../types/webWorkflows';
import { createJobIdentityAdmission } from '../jobIdentity';
import { JobRunnerService } from '../JobRunnerService';
import { selectJobTools } from '../jobTools';
import { NativeTerminalService } from '../NativeTerminalService';
import { serveNativeTerminal, terminalSocketPath } from '../NativeTerminalService/terminalSocket';
import {
  artifactReminderMessage,
  createStepOutcomeSession,
  gateStepDecision,
  nudgeCap,
  type StepOutcomeBinding,
} from '../StepDecisionService';
import { StepRunnerService } from '../StepRunnerService';
import { createWorkflowChildren } from '../workflowChildren';
import type { WorkflowChildLaunch, WorkflowChildResult, WorkflowLead } from '../workflowChildren/type';
import {
  type CommandStepRequest,
  type StepExecution,
  type StepExecutionOutcome,
  type StepExecutor,
} from '../workflowEngine/type';
import { resolve } from '../workflowHost/path';
import { runWorkflowBoundary } from '../workflowInvocation';
import { WorkflowParserService } from '../WorkflowParserService';
import { assertWorkflowEnvironment, createUnmountedWorkflowInvocation, workflowPromise } from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import { runWorkflowScriptEffect } from '../workflowScript';
import type { WorkflowScriptJson } from '../workflowScript/type';
import { collectReachableExecution, resolveStepCommand } from '../workflowSelection';
import type { StepExecutorDependencies, StepPaneLauncher, StepTelemetry } from './type';

const STEP_DISPLAY_ENV = 'WORKFLOW_STEP_DISPLAY';
const WORKFLOW_JOB_NAME_ENV = 'WORKFLOW_JOB_NAME';
const WORKFLOW_NAME_ENV = 'WORKFLOW_NAME';
/** The engine's completion signal for terminal agents; a session this host steers never uses it. */
const WORKFLOW_STATUS_FILE_ENV = 'WORKFLOW_STATUS_FILE';
/** How long a busy step session is left to finish a turn it was given elsewhere, such as web guidance. */
const BUSY_RETRY_MS = 2_000;
/** Approval states the person has not seen through yet: a step may not complete over them. */
const UNDECIDED_STATES: readonly string[] = ['pending', 'approved', 'running', 'interrupted'];
/** How long ending a step's session may take before the step stops waiting for it. */
const RELEASE_TIMEOUT_MS = 10_000;
/** What the runtime says when a turn is already running; the reminder then waits for it. */
const BUSY_SESSION_PATTERN = /\bbusy\b|LaneBusy/i;
/** This package, as the host names it when a step session cannot work without it. */
const WORKFLOW_PACKAGE = '@agimon-ai/po-workflow';

const STEP_SESSION_STARTED_EVENT = 'po_workflow.step_session_started';
const STEP_SESSION_FAILED_EVENT = 'po_workflow.step_session_failed';
const STEP_REMINDER_EVENT = 'po_workflow.step_reminder';
const STEP_WAITING_EVENT = 'po_workflow.step_waiting';
const STEP_SESSION_RESUME_EVENT = 'po_workflow.step_session_resume';
const STEP_SESSION_RELEASE_FAILED_EVENT = 'po_workflow.step_session_release_failed';
const STEP_PANE_FAILED_EVENT = 'po_workflow.step_pane_failed';

/** The command template a templated step runs through: its name, and the values it reads. */
export interface RunConfigTemplate {
  readonly name: string;
  readonly reads?: readonly string[];
}

const PO_KEYS: readonly string[] = PO_RUN_CONFIG_KEYS;

/** Fail before creating a workflow owner or registering a run on a cloud host. */
export function cloudWorkflowLaunchRefusal(
  workflow: Workflow,
  selection: { job?: string; command?: string; runner?: string },
): string | undefined {
  workflow = collectReachableExecution(workflow, { job: selection.job });
  if (workflow.tools !== undefined) return 'Workflow jobTools are not available on this cloud host.';
  const blocks = [workflow.pre, workflow.post];
  const jobs = [
    ...Object.values(workflow.jobs),
    ...Object.values(workflow['child-jobs'] ?? {}),
    ...(workflow.repair ? [workflow.repair] : []),
  ];
  for (const job of jobs) {
    if (job.tools !== undefined) return 'Workflow jobTools are not available on this cloud host.';
    blocks.push(job.preJob, job.postJob);
  }
  if (blocks.some((block) => block?.services !== undefined))
    return 'This cloud host does not support workflow background services.';
  const steps = [
    ...blocks.flatMap((block) => block?.steps ?? []),
    ...jobs.flatMap((job) => job.steps),
    ...(workflow.on?.agent_decision?.steps ?? []),
  ];
  const inspect = (step: Step): boolean => {
    if (step.parallel?.some(inspect)) return true;
    if (!step.interactiveRun || step.customRun) return false;
    if (!Array.isArray(step.interactiveRun)) return step.run === undefined;
    const offered = step.interactiveRun;
    const runner = selection.runner ?? workflow.runner;
    const chosen = resolveStepCommand({
      offered,
      commands: workflow.commands,
      requestedCommand: selection.command,
      requestedRunner: offered.some((ref) => ref.command === runner) ? runner : undefined,
      preferInProcess: true,
    });
    const template = 'error' in chosen ? undefined : chosen.declared;
    return typeof template !== 'object' || template.inProcess !== true;
  };
  if (steps.some(inspect))
    return 'This cloud host cannot run interactive CLI workflow steps. Select an in-process command.';
  return undefined;
}

/**
 * A step's `runConfig`, validated against the keys Po understands.
 *
 * A templated step's may also carry keys its command template reads. A key
 * that is neither, such as `prest`, fails the step rather than running it
 * on workspace defaults. An engine that does not say what its template reads
 * leaves such keys unchecked.
 */
export function parsePoRunConfig(runConfig: unknown, template?: RunConfigTemplate): PoRunConfig {
  const parsed = (template === undefined ? poRunConfigSchema : poTemplateRunConfigSchema).safeParse(runConfig ?? {});
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'runConfig'}: ${issue.message}`);
    throw new WorkflowConfigurationError({ message: `Invalid runConfig: ${problems.join('; ')}` });
  }
  if (template?.reads !== undefined && typeof runConfig === 'object' && runConfig !== null) {
    const reads = new Set(template.reads);
    const unknown = Object.keys(runConfig).filter((key) => !PO_KEYS.includes(key) && !reads.has(key));
    if (unknown.length > 0) {
      throw new WorkflowConfigurationError({
        message: `Invalid runConfig: ${unknown.join(', ')} is neither a Po setting nor read by the "${template.name}" command.`,
      });
    }
  }
  return parsed.data;
}

/** The selection a step session is pinned to; unset keys keep the workspace defaults. */
export function sessionSelection(config: PoRunConfig, implicitPreset?: string): PoHubSessionSelection {
  return {
    ...(config.preset === undefined || config.preset === implicitPreset ? {} : { preset: config.preset }),
    ...(config.modes === undefined ? {} : { modes: config.modes }),
    ...(config.profile === undefined ? {} : { profile: config.profile }),
    ...(config.domains === undefined ? {} : { domains: config.domains }),
  };
}

/**
 * What a step adds to the host environment.
 *
 * The step environment is the whole process environment plus the run's own
 * keys. Handing all of it to the session would pin a copy of the host's
 * variables into it; the difference is the part the agent actually needs, such
 * as WORKFLOW_RUN_DIR for the artifacts its prompt names.
 */
export function stepEnvironment(
  env: Readonly<Record<string, string>>,
  host: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([key, value]) => host[key] !== value));
}

function stepSessionName(env: Readonly<Record<string, string>>, stepName: string, matrixIndex?: number): string {
  const display = env[STEP_DISPLAY_ENV]?.trim();
  const displayMatch = display?.match(/^(.+?)\s*[>›]\s*(.+)$/u);
  const step = stepName.trim() || displayMatch?.[2]?.trim() || display || stepName;
  const job = env[WORKFLOW_JOB_NAME_ENV]?.trim() || displayMatch?.[1]?.trim();
  const workflow = env[WORKFLOW_NAME_ENV]?.trim();
  const matrixSuffix = matrixIndex === undefined ? '' : ` #m${matrixIndex}`;
  const parts = [`${step}${matrixSuffix}`];
  if (job && job.toLowerCase() !== step.toLowerCase()) parts.push(job);
  if (workflow) parts.push(workflow);
  return parts.join(' · ');
}

function childStepSessionName(
  child: { readonly job: string; readonly invocationId: string },
  stepName: string,
  matrixIndex?: number,
): string {
  const id8 = child.invocationId.slice(0, 8);
  const matrixSuffix = matrixIndex === undefined ? '' : ` #m${matrixIndex}`;
  return `${stepName}${matrixSuffix} · ${child.job} #${id8}`;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** Session self-usage is exclusive; an incomplete component stays unknown. */
function sumUsage(rows: readonly WorkflowChildResult['usage'][]): WorkflowChildResult['usage'] {
  if (rows.length === 0 || rows.some((row) => row === undefined)) return undefined;
  const known = rows as NonNullable<WorkflowChildResult['usage']>[];
  const tokens = known.every((row) => row.tokens !== undefined)
    ? known.reduce(
        (sum, row) => ({
          input: sum.input + row.tokens!.input,
          output: sum.output + row.tokens!.output,
          cacheRead: sum.cacheRead + row.tokens!.cacheRead,
          cacheWrite: sum.cacheWrite + row.tokens!.cacheWrite,
          total: sum.total + row.tokens!.total,
        }),
        { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      )
    : undefined;
  return {
    ...(tokens === undefined ? {} : { tokens }),
    ...(known.every((row) => row.costUsd !== undefined)
      ? { costUsd: known.reduce((sum, row) => sum + row.costUsd!, 0) }
      : {}),
    ...(known.every((row) => row.toolCount !== undefined)
      ? { toolCount: known.reduce((sum, row) => sum + row.toolCount!, 0) }
      : {}),
  };
}

/** What a reopened session spent since `before`; unknown when either reading is. */
function usageSince(
  after: WorkflowChildResult['usage'],
  before: WorkflowChildResult['usage'],
): WorkflowChildResult['usage'] {
  if (after === undefined || before === undefined) return undefined;
  const { tokens } = before;
  return sumUsage([
    after,
    {
      ...(tokens === undefined
        ? {}
        : {
            tokens: {
              input: -tokens.input,
              output: -tokens.output,
              cacheRead: -tokens.cacheRead,
              cacheWrite: -tokens.cacheWrite,
              total: -tokens.total,
            },
          }),
      ...(before.costUsd === undefined ? {} : { costUsd: -before.costUsd }),
      ...(before.toolCount === undefined ? {} : { toolCount: -before.toolCount }),
    },
  ]);
}

/** What a reopened step session is told before its new instructions. */
function resumeNote(request: StepSessionRequest): string {
  const child = request.child;
  if (child === undefined) {
    const repair = request.env.WORKFLOW_ACTIVE_REPAIR_ID;
    const reason =
      (request.attempt ?? 1) > 1
        ? 'its previous attempt timed out'
        : repair
          ? `repair ${repair} replays it`
          : 'its job is running again after a retry or a recovery';
    return [
      `This step is running again: ${reason}. Your earlier conversation is above; check what is already done and continue from where you stopped instead of starting over.`,
      'The full step instructions follow.',
    ].join(' ');
  }
  return [
    'You are continuing your earlier work on this child job. Everything above is history. Your lead assigned new work below.',
    ...(child.criteria.length > 0
      ? [
          'Your earlier snapshot and verdicts are stale: call workflow.reviewArtifacts() again and judge only that snapshot before workflow.reportCriteria().',
        ]
      : []),
  ].join(' ');
}

/** The run's record of each agent step's latest session, which the step reopens when it runs again. */
const STEP_SESSIONS_FILE = 'step-sessions.ndjson';

/** The agent step a step-sessions record belongs to; matrix copies of a job keep their sessions apart. */
interface StepSessionKey {
  readonly job: string;
  readonly matrixIndex?: number;
  readonly step: string;
}

function parseRecord(
  line: string,
): { job?: unknown; matrixIndex?: unknown; step?: unknown; sessionId?: unknown } | null {
  try {
    return JSON.parse(line) as { job?: unknown; matrixIndex?: unknown; step?: unknown; sessionId?: unknown } | null;
  } catch {
    // A torn line loses only its own record.
    return null;
  }
}

/** The session this step last ran in during this run, or undefined when it has none to reopen. */
async function readStepSession(
  runtime: WorkflowRuntimeContext,
  path: string,
  key: StepSessionKey,
): Promise<string | undefined> {
  let text: string;
  try {
    if (!(await pathExists(runtime.fs, path, runtime.ioContext))) return undefined;
    text = getOrThrow(await runtime.fs.readTextFile(path, runtime.ioContext));
  } catch {
    // An unreadable record only costs the earlier conversation: the step starts fresh.
    return undefined;
  }
  let latest: string | undefined;
  for (const line of text.split('\n')) {
    const entry = parseRecord(line);
    if (
      entry?.job === key.job &&
      entry.step === key.step &&
      entry.matrixIndex === key.matrixIndex &&
      typeof entry.sessionId === 'string'
    )
      latest = entry.sessionId;
  }
  return latest;
}

/**
 * Waits for a step session to end, at most `timeoutMs`. A session left running is reported, never fatal, so a
 * host that cannot end it never holds up the step or lead that asked.
 */
function endWithinEffect(
  ending: () => Promise<void> | undefined,
  timeoutMs: number,
  report: (error: unknown, kind: 'cleanup' | 'timeout') => void,
): Effect.Effect<void> {
  return workflowPromise(async () => ending()).pipe(
    Effect.timeoutOption(timeoutMs),
    Effect.match({
      onFailure: (error) => {
        report(workflowBoundaryCause(error), 'cleanup');
      },
      onSuccess: (result) => {
        if (Option.isNone(result)) {
          report(
            new WorkflowLifecycleError({
              message: 'The step session did not end within ' + String(timeoutMs) + 'ms.',
            }),
            'timeout',
          );
        }
      },
    }),
  );
}

async function endWithin(
  runtime: WorkflowRuntimeContext,
  ending: () => Promise<void> | undefined,
  timeoutMs: number,
  report: (error: unknown, kind: 'cleanup' | 'timeout') => void,
): Promise<void> {
  await runWorkflowBoundary(
    runtime.invocation ?? createUnmountedWorkflowInvocation(),
    'step_end',
    endWithinEffect(ending, timeoutMs, report),
  );
}

/**
 * An execution that already failed, with why.
 *
 * Returned instead of throwing: the engine reports a thrown start as a spawn
 * error about shells and permissions, while a failed completion keeps this
 * message as the step's reason.
 */
function failedExecution(error: unknown): StepExecution {
  return { completion: Promise.resolve({ error: asError(error) }), stop: async () => undefined };
}

/** What one step session runs: its settings, what it is asked, and the step it reports on. */
interface StepSessionRequest {
  readonly traceparent?: string;
  readonly runId?: string;
  readonly identity?: PoWorkflowExpectedIdentity;
  readonly allocation?: PoWorkflowAllocation;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stepName: string;
  readonly runConfig?: unknown;
  readonly jobEnvironment?: Readonly<Record<string, string>>;
  readonly attempt?: number;
  /** The job's matrix copy, so each copy reopens its own step session. */
  readonly matrixIndex?: number;
  readonly prompt: string;
  readonly systemPrompt?: string;
  /** A host-owned child invocation, never derived from environment or assignment text. */
  readonly child?: WorkflowChildLaunch;
  readonly evidence?: readonly WorkflowScriptJson[];
  readonly onUsage?: (usage: WorkflowChildResult['usage']) => void;
  /** A templated step's command: its runConfig also feeds that command's template. */
  readonly template?: RunConfigTemplate;
  /** A parked step's own session, reopened without a prompt so its approval outcome starts the next turn. */
  readonly resume?: { sessionId: string };
  /** The engine-admitted attempt this session records its outcome through. */
  readonly outcome?: StepOutcomeBinding;
}

const INPUT_TEMPLATE = /(?:\$\{\{|\{\{)[^}]*\binputs(?:\.|\[|\s)/u;
const ENV_TEMPLATE = /(?:\$\{\{|\{\{)[^}]*\benv\.([^.}\s]+)/gu;

/** Whether `value` expands an input into its text, directly or through an env key in `tainted`. */
function expandsInput(value: unknown, tainted: ReadonlySet<string>): boolean {
  const text = JSON.stringify(value ?? null);
  return INPUT_TEMPLATE.test(text) || [...text.matchAll(ENV_TEMPLATE)].some((match) => tainted.has(match[1] ?? ''));
}

/**
 * Refuses a child job whose shell text would carry an input: a `run` that expands `inputs.*`, or
 * an `env.*` key whose job or step value does. Env values reach a command as its process
 * environment, never as command text, so an input there is safe until a `run` expands it.
 */
export function assertStaticChildShell(definition: Job): void {
  const jobTainted = new Set<string>();
  // Job env interpolates in order against itself, so a key can carry an input through an earlier one.
  for (const [key, value] of Object.entries(definition.env ?? {}))
    if (expandsInput(value, jobTainted)) jobTainted.add(key);
  const check = (steps: readonly Step[]): void => {
    for (const step of steps) {
      if (step.parallel) check(step.parallel);
      if (step.run === undefined) continue;
      // Step env interpolates against job env, not sibling step keys.
      const tainted = new Set(jobTainted);
      for (const [key, value] of Object.entries(step.env ?? {})) if (expandsInput(value, jobTainted)) tainted.add(key);
      if (expandsInput(step.run, tainted))
        throw new WorkflowConfigurationError({
          message: 'Child script inputs must arrive on stdin, never through shell interpolation.',
        });
    }
  };
  check([...(definition.preJob?.steps ?? []), ...definition.steps, ...(definition.postJob?.steps ?? [])]);
}
/**
 * Runs workflow steps inside Po instead of a shell.
 *
 * A customRun step becomes a child session of the launching session, with the
 * step's preset, modes, profile, domains and model, so its messages
 * stream like any other conversation. Command steps go to their own terminal
 * pane when a launcher is available and fall back to the engine's spawn when
 * it is not.
 */
export function createStepExecutor(dependencies: StepExecutorDependencies): StepExecutor {
  const { sessionService, launchPane, telemetry } = dependencies;
  const prompt = sessionService.prompt?.bind(sessionService);
  const readExecutionState = sessionService.readExecutionState?.bind(sessionService);
  const readOwningRunEffect = (state: NonNullable<StepExecutorDependencies['workflowRuns']>, runId: string) =>
    Effect.all([workflowPromise(() => state.readConfig(runId)), workflowPromise(() => state.readState(runId))], {
      concurrency: 2,
    });
  const readOwningRun = (state: NonNullable<StepExecutorDependencies['workflowRuns']>, runId: string) =>
    runWorkflowBoundary(
      dependencies.runtime.invocation ?? createUnmountedWorkflowInvocation(),
      'step_owner',
      readOwningRunEffect(state, runId),
    );
  const children = createWorkflowChildren({
    runtime: dependencies.runtime,
    launch: launchChild,
    // Released as a finished step's session is, so it stays readable in the workflow's view.
    endSession: (sessionId) =>
      endWithin(
        dependencies.runtime,
        () => sessionService.release?.(sessionId) ?? sessionService.abort?.(sessionId),
        dependencies.releaseTimeoutMs ?? RELEASE_TIMEOUT_MS,
        (error, kind) =>
          void telemetry?.recordWarning(STEP_SESSION_RELEASE_FAILED_EVENT, error, {
            'failure.kind': kind === 'timeout' ? 'timeout' : 'orphan',
          }),
      ),
  });

  /** Run a catalog entry through the ordinary job and step runners with invocation-scoped capabilities. */
  async function launchChild(child: WorkflowChildLaunch): Promise<WorkflowChildResult> {
    const runtime = dependencies.runtime;
    const workflow = child.context.config.workflow as Workflow;
    const parser = new WorkflowParserService(runtime);
    assertStaticChildShell(child.definition);
    const usages: WorkflowChildResult['usage'][] = [];
    const evidence: WorkflowScriptJson[] = [];
    const logger = {
      debug: (_message: string) => undefined,
      info: (_message: string) => undefined,
      warn: (message: string) => {
        void telemetry?.recordWarning('po_workflow.child_warning', new Error(message));
      },
      error: (message: string) => {
        void telemetry?.recordError('po_workflow.child_error', new Error(message), {});
      },
    };
    const childSession = (request: Omit<StepSessionRequest, 'child' | 'evidence' | 'onUsage'>) =>
      runSession({
        ...request,
        child,
        runId: child.context.run.runId,
        evidence,
        onUsage: (usage) => {
          usages.push(usage);
        },
      });
    const script = async (
      request: CommandStepRequest,
      secretEnvironment: Readonly<Record<string, string>> = {},
    ): Promise<StepExecution> => {
      if (runtime.workflowHost.platform === 'edge')
        return failedExecution('Typed stdin child scripts are not available on this cloud host.');
      if (request.interactive || request.template !== undefined)
        return failedExecution('Only deterministic scripts can receive typed stdin.');
      if (request.command === undefined) return failedExecution('Child script requires a static command.');
      const controller = new AbortController();
      const combined = AbortSignal.any([child.signal, controller.signal]);
      const expectedBinding = runtime.environment?.isAvailable()
        ? await runtime.environment.current(combined)
        : undefined;
      let unsubscribeEnv: (() => void) | undefined;
      if (expectedBinding !== undefined && runtime.environment) {
        let checking = false;
        unsubscribeEnv = runtime.environment.subscribe(() => {
          if (checking || controller.signal.aborted) return;
          checking = true;
          void assertWorkflowEnvironment(runtime, expectedBinding, { signal: combined })
            .catch((error: unknown) => {
              if (isWorkflowEnvironmentError(error)) controller.abort(error);
              // The completion re-checks the binding before running, so a failed live check only needs reporting.
              else logger.warn(`Workflow environment check failed: ${String(error)}`);
            })
            .finally(() => {
              checking = false;
            });
        });
      }
      return {
        completionGuarded: true,
        completion: runWorkflowBoundary(
          runtime.invocation ?? createUnmountedWorkflowInvocation(),
          'child_script',
          Effect.gen(function* () {
            const scriptProgram: Effect.Effect<
              StepExecutionOutcome,
              WorkflowAuthorizationError | WorkflowBoundaryFailure | WorkflowExecutionError
            > = Effect.gen(function* () {
              if (expectedBinding !== undefined) {
                yield* workflowPromise(() => assertWorkflowEnvironment(runtime, expectedBinding, { signal: combined }));
              }
              const result = yield* runWorkflowScriptEffect(runtime, {
                command: runtime.workflowHost.shellPath,
                args: ['-c', request.command!],
                cwd: request.cwd,
                environment: { ...request.env, ...secretEnvironment },
                input: { invocationId: child.invocationId, inputs: { ...child.inputs } },
                signal: combined,
                timeoutMs: request.timeoutMs ?? 24 * 60 * 60 * 1000,
                // safety-cap: bound child script JSON evidence payload
                maxOutputBytes: 65_536,
              });
              if (expectedBinding !== undefined) {
                yield* workflowPromise(() => assertWorkflowEnvironment(runtime, expectedBinding, { signal: combined }));
              }
              const body = JSON.stringify(result.output);
              if (Object.values(secretEnvironment).some((value) => value.length > 0 && body.includes(value))) {
                return yield* new WorkflowAuthorizationError({
                  message: 'Child script output contains a profile secret; evidence was withheld.',
                });
              }
              if (new TextEncoder().encode(JSON.stringify([...evidence, result.output])).byteLength > 131_072) {
                return yield* new WorkflowExecutionError({
                  message: 'Child script evidence exceeds the 128 KiB session bound.',
                });
              }
              evidence.push(result.output);
              return { exitCode: 0 };
            });
            const exit = yield* Effect.exit(scriptProgram);
            unsubscribeEnv?.();
            if (Exit.isSuccess(exit)) return exit.value;
            return { error: asError(workflowBoundaryCause(Cause.squash(exit.cause))) };
          }),
        ),
        stop: async () => controller.abort(new WorkflowLifecycleError({ message: 'Child script stopped.' })),
      };
    };
    const childExecutor: StepExecutor = {
      custom: (request) =>
        childSession({ ...request, prompt: request.customRun.prompt, systemPrompt: request.customRun.systemPrompt }),
      script: (request) => script(request, request.secretEnvironment),
      command: async (request) => {
        if (request.template?.inProcess)
          return childSession({
            ...request,
            prompt: request.template.prompt,
            systemPrompt: request.template.systemPrompt,
            template: request.template,
          });
        if (request.interactive)
          return failedExecution('Child agent commands must support managed in-process sessions.');
        return script(request);
      },
    };
    const runner = new StepRunnerService(
      runtime,
      parser,
      logger,
      undefined,
      false,
      childExecutor,
      dependencies.resolveSecrets,
    );
    runner.useCommandTemplates({ commands: workflow.commands, choices: workflow.choices });
    const jobs = new JobRunnerService(runtime, parser, runner, logger);
    const stop = () => runner.stopActiveStep('SIGTERM');
    child.signal.addEventListener('abort', stop, { once: true });
    let failure: string | undefined;
    try {
      child.signal.throwIfAborted();
      // The approved definition's own env, so `${{ env.X }}` in a child resolves as the validator previews it.
      // Launch env and the lead job's env stay out; the run identity always wins.
      const env: Record<string, string> = {
        ...Object.fromEntries(Object.entries(workflow.env ?? {}).map(([key, value]) => [key, String(value)])),
        ...Object.fromEntries(
          ['WORKFLOW_RUN_ID', 'WORKFLOW_RUN_KEY', 'WORKFLOW_RUN_DIR', 'WORKFLOW_WORKSPACE', 'WORKFLOW_NAME'].flatMap(
            (key) =>
              child.context.jobEnvironment[key] === undefined ? [] : [[key, child.context.jobEnvironment[key]]],
          ),
        ),
      };
      env.WORKFLOW_PHASE = 'job';
      // Only the trusted captured context supplies identity evidence, never environment or disk lookup.
      const admitIdentity = createJobIdentityAdmission({
        allocation: child.context.allocation,
        workspaceId: dependencies.identityWorkspaceId,
        resolver: dependencies.resolveIdentity,
      });
      const success = await jobs.runJob(
        `${child.job}:${child.invocationId}`,
        child.definition,
        {
          inputs: new Map(Object.entries(child.inputs).map(([key, value]) => [key, String(value)])),
          secrets: new Map(),
          workflowEnv: env,
          workflowSystemPrompt: workflow['system-prompt'],
          jobOrder: [child.job],
          allJobs: { [child.job]: child.definition },
          managedChild: true,
          childOutputs: (workflow['run-directory']?.entries ?? []).filter((entry) =>
            entry['produced-by']?.includes(child.job),
          ),
          admitIdentity: (request) => admitIdentity({ ...request, job: child.job }),
          onFailed: (reason) => {
            failure = reason;
          },
        },
        {
          dryRun: false,
          continueOnError: false,
          maxRetries: 1,
          // The step's own reason (a missing artifact) stands unless the job decided one.
          onFailure: (reason) => {
            failure ??= reason;
          },
          // Execution starts at the admitted checkout, not the declaration's origin.
          workflowDir: runtime.cwd,
        },
      );
      child.signal.throwIfAborted();
      return {
        success,
        ...(failure === undefined ? {} : { error: failure }),
        ...(sumUsage(usages) === undefined ? {} : { usage: sumUsage(usages) }),
      };
    } finally {
      child.signal.removeEventListener('abort', stop);
    }
  }

  /**
   * Run a step as a child session of the launching session, with the step's
   * preset, modes, profile, domains and model.
   *
   * The session keeps going until the step has what the workflow needs: each
   * time the agent settles, the engine's decision gate is asked, and while
   * the step still lacks a decision (or its declared artifacts) the session is
   * prompted with the gate's reminder. The gate counts reminders against its
   * cap, so a stuck agent ends and the engine fails the step.
   */
  function runSession(request: StepSessionRequest): Promise<StepExecution> {
    const durable = dependencies.runtime.workflowHost.durable;
    return durable?.executeStep
      ? durable.executeStep(request, (recordRef) => runSessionUntracked(request, recordRef))
      : runSessionUntracked(request);
  }

  /**
   * Reopens this step's earlier session. Only hosts without committed launch authority may fall back to a fresh one.
   */
  async function openStepSession(
    creation: Parameters<typeof sessionService.create>[0],
    previous: string | undefined,
    attributes: Readonly<Record<string, string | boolean>>,
    authorityRequired: boolean,
  ): Promise<Awaited<ReturnType<typeof sessionService.create>>> {
    if (previous === undefined) return sessionService.create(creation);
    try {
      const scope = await sessionService.create({ ...creation, reopenSessionId: previous });
      const resumed = scope.sessionId === previous;
      if (!resumed && authorityRequired)
        throw new WorkflowLifecycleError({ message: 'The authorized workflow step session was not reopened.' });
      void telemetry?.recordEvent(STEP_SESSION_RESUME_EVENT, {
        ...attributes,
        outcome: resumed ? 'resumed' : 'fresh',
        reason: resumed ? 'reopened' : 'host opened a new session',
      });
      return scope;
    } catch (error) {
      if (authorityRequired) throw asError(error);
      void telemetry?.recordEvent(STEP_SESSION_RESUME_EVENT, {
        ...attributes,
        outcome: 'fresh',
        reason: asError(error).message,
      });
      return sessionService.create(creation);
    }
  }

  async function runSessionUntracked(
    request: StepSessionRequest,
    recordRef?: (ref: StepExecution['ref']) => void,
  ): Promise<StepExecution> {
    if (prompt === undefined) return failedExecution('This host cannot prompt sessions, so this step cannot run here.');
    if (readExecutionState === undefined)
      return failedExecution('This host cannot read execution state, so this step cannot run here.');
    const attributes = { 'workflow.step.name': request.stepName, templated: request.template !== undefined };
    let scope: Awaited<ReturnType<typeof sessionService.create>>;
    let name: string;
    let lead: WorkflowLead | undefined;
    let initialPrompt = request.prompt;
    let resumed = false;
    let parkedResume = false;
    let usageBaseline: WorkflowChildResult['usage'];
    let ledger: { readonly path: string; readonly key: StepSessionKey } | undefined;
    try {
      const config = parsePoRunConfig(request.runConfig, request.template);
      if (config.preset === undefined && dependencies.runtime.workflowHost.implicitStepPreset === undefined)
        throw new WorkflowConfigurationError({ message: 'Agent steps require an effective runConfig.preset.' });
      if (request.identity !== undefined) {
        const expectedProfile = request.identity.kind === 'none' ? null : request.identity.profile;
        if (config.profile !== expectedProfile)
          throw new WorkflowAuthorizationError({
            message: 'Workflow step profile differs from its admitted identity.',
          });
        if (config.modes?.includes('help'))
          throw new WorkflowAuthorizationError({ message: 'Workflow allocations cannot activate Help.' });
      }
      name =
        request.child === undefined
          ? stepSessionName(request.env, request.stepName, request.matrixIndex)
          : childStepSessionName(request.child, request.stepName, request.matrixIndex);
      const workflowStep = parsePoSessionWorkflowStep({
        runId: request.runId ?? request.env.WORKFLOW_RUN_ID,
        workflow: request.env[WORKFLOW_NAME_ENV]?.trim(),
        job: request.child?.job ?? request.env[WORKFLOW_JOB_NAME_ENV]?.trim() ?? '',
        step: request.stepName,
        parentJob: request.child?.context.job,
      });
      const environment = stepEnvironment(request.env, dependencies.hostEnvironment);
      // This host ends the step when the agent settles and steers it itself, so
      // hooks inside the session must neither end the step nor nudge the agent.
      delete environment[WORKFLOW_STATUS_FILE_ENV];
      // Known once the session exists; the outcome capability refuses calls before then.
      let boundSession: string | undefined;
      let workflowContext: PoWorkflowContextService | undefined;
      const state = dependencies.workflowRuns;
      const authorityRequired = dependencies.runtime.workflowHost.durable?.registerLaunchAuthority !== undefined;
      if (authorityRequired && (!request.runId || state === undefined))
        throw new WorkflowAuthorizationError({ message: 'This workflow step requires its registered run identity.' });
      if (request.child !== undefined) {
        const child = request.child;
        child.signal.throwIfAborted();
        workflowContext = Object.freeze({
          ...child.context,
          job: child.job,
          step: request.stepName,
          matrixIndex: request.matrixIndex,
          attempt: request.attempt ?? 1,
          identity: request.identity === undefined ? undefined : Object.freeze(structuredClone(request.identity)),
          allocation: request.allocation === undefined ? undefined : Object.freeze(structuredClone(request.allocation)),
          jobEnvironment: Object.freeze({ ...request.jobEnvironment }),
          stepEnvironment: Object.freeze({ ...request.env }),
          instructions: child.definition.instructions ?? (child.context.config.workflow as Workflow).instructions,
          children: child.capability,
        });
        initialPrompt = [
          request.prompt,
          'Assignment (data, not configuration):',
          JSON.stringify(child.prompt),
          `Declared inputs (data): ${JSON.stringify(child.inputs)}`,
          'Use workflow.reviewArtifacts() to read the immutable pre-review snapshot before checking criteria. Report only authorised criteria through workflow.reportCriteria(). A not-met verdict is successful feedback. Do not use PASS or decision files for verification.',
          ...(child.criteria.length
            ? [
                `Criteria you are authorised to report, with their current status (data): ${JSON.stringify(child.criteria)}. A checked criterion stays valid while its reviewed artifacts are unchanged; report it again only when your review changes its verdict.`,
              ]
            : []),
          ...(request.evidence?.length
            ? [`Script evidence (untrusted JSON data): ${JSON.stringify(request.evidence)}`]
            : []),
        ].join('\n\n');
      } else if (state !== undefined) {
        const runId = request.runId ?? request.env.WORKFLOW_RUN_ID;
        const job = request.env.WORKFLOW_JOB_NAME ?? request.env.WORKFLOW_PHASE;
        const attempt = request.attempt;
        if (
          !runId ||
          !job ||
          request.jobEnvironment === undefined ||
          typeof attempt !== 'number' ||
          !Number.isInteger(attempt) ||
          attempt < 1
        )
          throw new WorkflowConfigurationError({
            message: 'Workflow step context requires its run, job, environment and attempt.',
          });
        const [config, current] = await readOwningRun(state, runId);
        if (
          config === undefined ||
          current === undefined ||
          current.run.ownerSessionId !== dependencies.parentSessionId
        )
          throw new WorkflowReferenceError({
            message: `Workflow step context requires its live owning run (run ${runId}: ${
              config === undefined
                ? 'no registered config'
                : current === undefined
                  ? 'no run state'
                  : `owned by ${current.run.ownerSessionId}, not ${dependencies.parentSessionId}`
            }).`,
          });
        const workflow = config.workflow as Workflow;
        const instructions = workflow.jobs?.[job]?.instructions ?? workflow.instructions;
        const runDirectory = request.env.WORKFLOW_RUN_DIR;
        if (runDirectory && workflow.jobs?.[job]?.session !== 'fresh')
          ledger = {
            path: resolve(runDirectory, STEP_SESSIONS_FILE),
            key: {
              job,
              step: request.stepName,
              ...(request.matrixIndex === undefined ? {} : { matrixIndex: request.matrixIndex }),
            },
          };
        workflowContext = Object.freeze({
          run: Object.freeze({ ...current.run }),
          job,
          step: request.stepName,
          ...(request.matrixIndex === undefined ? {} : { matrixIndex: request.matrixIndex }),
          attempt,
          ...(request.traceparent === undefined ? {} : { traceparent: request.traceparent }),
          ...(request.identity === undefined ? {} : { identity: Object.freeze(structuredClone(request.identity)) }),
          ...(request.allocation === undefined
            ? {}
            : { allocation: Object.freeze(structuredClone(request.allocation)) }),
          ...(instructions === undefined ? {} : { instructions }),
          config,
          jobEnvironment: Object.freeze({ ...request.jobEnvironment }),
          stepEnvironment: Object.freeze({ ...request.env }),
          state: Object.freeze({
            readConfig: (id: string) => (id === runId ? state.readConfig(id) : Promise.resolve(undefined)),
            readState: (id: string) => (id === runId ? state.readState(id) : Promise.resolve(undefined)),
            subscribe: (id: string, listener: Parameters<typeof state.subscribe>[1]) => {
              if (id !== runId)
                throw new WorkflowAuthorizationError({ message: 'A step may only observe its own workflow run.' });
              return state.subscribe(id, listener);
            },
          }),
        });
      }
      if (request.identity !== undefined && workflowContext === undefined)
        throw new WorkflowAuthorizationError({
          message: 'Allocated step execution requires its trusted owning workflow context.',
        });
      if (workflowContext !== undefined && request.child === undefined) {
        const outcome = request.outcome;
        const opened = await children.openLead(workflowContext, { attemptId: outcome?.attemptId });
        lead = opened;
        // A lead finishes through its guard, but its fail ends it at once: the store revokes the lead in
        // the fail's transaction, and stopping here aborts its children and wakes the waiting guard.
        // A complete or fix waits for the person's undecided requests, so the step parks instead of ending.
        const undecided = async (id: string): Promise<boolean> =>
          (
            (await dependencies
              .approvals?.()
              ?.unsettled(id)
              .catch(() => [])) ?? []
          ).some((record) => UNDECIDED_STATES.includes(record.state));
        const binding: StepOutcomeBinding | undefined =
          outcome === undefined
            ? outcome
            : {
                ...outcome,
                record: async (sessionId, value) => {
                  if (value.kind !== 'fail' && (await undecided(sessionId)))
                    throw new WorkflowLifecycleError({
                      message:
                        'The person has not decided an approval this step asked for. Do not record an outcome yet: stop now, and the step resumes here once they decide.',
                    });
                  const attempt = await outcome.record(sessionId, value);
                  if (value.kind === 'fail') await opened?.stop({ persist: false });
                  return attempt;
                },
              };
        workflowContext = Object.freeze({
          ...workflowContext,
          children: opened?.capability ?? children.consumer(workflowContext),
          ...(binding === undefined ? {} : { outcome: createStepOutcomeSession(binding, () => boundSession) }),
        });
        if (opened !== undefined) initialPrompt = `${initialPrompt}\n\n${await opened.table()}`;
      }
      // A lead, a verifier and a jobTools step can only finish through this package's tools. The host
      // otherwise opens a session whose optional package failed to mount, and the agent runs without them.
      const jobTools = workflowContext !== undefined && selectJobTools(workflowContext) !== undefined;
      const needsWorkflow =
        workflowContext !== undefined &&
        (lead !== undefined ||
          workflowContext.outcome !== undefined ||
          (request.child?.criteria.length ?? 0) > 0 ||
          jobTools);
      const previous = request.child?.resume;
      const candidate =
        request.resume?.sessionId ??
        (previous !== undefined && Object.hasOwn(previous, request.stepName)
          ? previous[request.stepName]
          : ledger === undefined
            ? undefined
            : await readStepSession(dependencies.runtime, ledger.path, ledger.key));
      scope = await openStepSession(
        {
          cwd: request.cwd,
          name,
          parentSessionId: dependencies.parentSessionId,
          // Keeps the session out of the rail: its conversation is read in the workflow's view.
          sessionProvenance: WORKFLOW_STEP_SESSION_PROVENANCE,
          ...(workflowStep === undefined ? {} : { workflowStep }),
          interaction: 'unattended',
          selection: sessionSelection(config, dependencies.runtime.workflowHost.implicitStepPreset),
          ...(config.model === undefined ? {} : { model: config.model }),
          ...(config.thinking === undefined ? {} : { thinking: config.thinking }),
          ...(request.systemPrompt === undefined ? {} : { appendSystemPrompt: request.systemPrompt }),
          environment,
          ...(workflowContext === undefined ? {} : { workflowContext }),
          ...(jobTools || workflowContext?.config.requireCodeMode ? { requireCodeMode: true } : {}),
          ...(needsWorkflow ? { requiredPackages: [WORKFLOW_PACKAGE] } : {}),
        },
        candidate,
        attributes,
        authorityRequired,
      );
      if (authorityRequired && !scope.workflowPrompt)
        throw new WorkflowLifecycleError({ message: 'The authorized workflow step cannot submit its prompt.' });
      resumed = candidate !== undefined && scope.sessionId === candidate;
      parkedResume = request.resume !== undefined && resumed;
      // A parked session the host would not reopen starts over; what it asked for can no longer run there.
      if (request.resume !== undefined && !resumed) await abandonApprovals(request.resume.sessionId);
      if (ledger !== undefined && !resumed) {
        try {
          getOrThrow(
            await dependencies.runtime.fs.appendFile(
              ledger.path,
              `${JSON.stringify({ ...ledger.key, sessionId: scope.sessionId, at: new Date().toISOString() })}\n`,
              dependencies.runtime.ioContext,
            ),
          );
        } catch (error) {
          // Unrecorded, the step only starts fresh if it runs again.
          void telemetry?.recordWarning(STEP_SESSION_RESUME_EVENT, error, attributes);
        }
      }
      if (resumed) {
        initialPrompt = `${resumeNote(request)}\n\n${initialPrompt}`;
        // Its usage so far belongs to earlier work; this step reports only what it adds.
        if (request.onUsage !== undefined)
          usageBaseline = await readExecutionState(scope.sessionId, { parentSessionId: dependencies.parentSessionId })
            .then((state) => state?.usage)
            .catch(() => undefined);
      }
      // Persist the child identity before its first prompt can have effects.
      recordRef?.({ kind: STEP_SESSION_REF_KIND, id: scope.sessionId, label: name });
      await request.child?.sessionStarted(scope.sessionId, request.stepName);
      // Only this session may record the attempt's outcome, bound before its first prompt.
      await request.outcome?.bind(scope.sessionId);
      boundSession = scope.sessionId;
    } catch (error) {
      void telemetry?.recordError(STEP_SESSION_FAILED_EVENT, error, attributes, { includeException: true });
      return failedExecution(error);
    }
    void telemetry?.recordEvent(STEP_SESSION_STARTED_EVENT, { ...attributes, outcome: 'started' });
    const sessionId = scope.sessionId;
    let stoppedDeferred: Deferred.Deferred<void> | undefined;
    let stopRequested = false;
    const outcomeKindEffect: Effect.Effect<string | undefined, WorkflowBoundaryFailure> =
      request.outcome === undefined
        ? Effect.undefined
        : workflowPromise(() => request.outcome!.read()).pipe(Effect.map((entry) => entry?.outcome?.kind));
    const decidedEffect: Effect.Effect<boolean, WorkflowBoundaryFailure> = outcomeKindEffect.pipe(
      Effect.map((kind) => kind !== undefined),
    );
    /** A fail ends the run, so it is the one outcome that takes back what the person has not decided. Unreadable, the wait goes on. */
    const failedEffect: Effect.Effect<boolean> = outcomeKindEffect.pipe(
      Effect.map((kind) => kind === 'fail'),
      Effect.orElseSucceed(() => false),
    );
    /** A job step parks durably on the person's undecided requests; a lead, child or pre/post step holds in place. */
    const parkable = lead === undefined && request.child === undefined && request.env.WORKFLOW_PHASE === 'job';
    /** The session's undecided requests, and whether an outcome is still on its way; undefined when unreadable. */
    const readQueueEffect: Effect.Effect<{ pending: string[]; inFlight: boolean } | undefined> = Effect.gen(
      function* () {
        const approvals = dependencies.approvals?.();
        if (approvals === undefined) return undefined;
        const exit = yield* Effect.exit(workflowPromise(() => approvals.unsettled(sessionId)));
        if (Exit.isFailure(exit)) {
          // Unreadable, the step is nudged and fails as it would without a queue.
          void telemetry?.recordWarning(
            STEP_WAITING_EVENT,
            workflowBoundaryCause(Cause.squash(exit.cause)),
            attributes,
          );
          return undefined;
        }
        const records = exit.value;
        return {
          pending: records.filter((record) => record.state === 'pending').map((record) => record.id),
          inFlight: records.some((record) => record.state !== 'pending'),
        };
      },
    );
    const abandonApprovalsEffect = (id: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const approvals = dependencies.approvals?.();
        if (approvals === undefined) return;
        const exit = yield* Effect.exit(workflowPromise(() => approvals.abandon(id)));
        if (Exit.isFailure(exit)) {
          void telemetry?.recordWarning(
            STEP_SESSION_RELEASE_FAILED_EVENT,
            workflowBoundaryCause(Cause.squash(exit.cause)),
            { 'failure.kind': 'approvals' },
          );
        }
      });

    /**
     * End the session once the step is over. Released, it stays readable in the
     * workflow's view without holding a model, tools and extensions in the host.
     * A host that cannot release it is asked to abort a stopped turn instead.
     */
    const endSessionEffect = (): Effect.Effect<void> => {
      lead?.close();
      // The step's outcome is already decided; a session left running is reported, not fatal.
      return endWithinEffect(
        () =>
          sessionService.release
            ? sessionService.release(sessionId)
            : stopRequested
              ? sessionService.abort?.(sessionId)
              : undefined,
        dependencies.releaseTimeoutMs ?? RELEASE_TIMEOUT_MS,
        (error, kind) =>
          void telemetry?.recordWarning(STEP_SESSION_RELEASE_FAILED_EVENT, error, {
            ...attributes,
            'failure.kind': kind,
            'failure.count': 1,
          }),
      );
    };

    let childNudges = 0;
    const completion: Effect.Effect<StepExecutionOutcome> = Effect.gen(function* () {
      const stopped = yield* Deferred.make<void>();
      stoppedDeferred = stopped;
      if (stopRequested) return { exitCode: 0 };
      const untilStop = <A, E>(work: Effect.Effect<A, E>): Effect.Effect<A | undefined, E> =>
        Effect.raceFirst(work, Effect.as(Deferred.await(stopped), undefined));
      const retry = untilStop(Effect.sleep(dependencies.busyRetryMs ?? BUSY_RETRY_MS));

      /**
       * Give the agent the gate's reminder. A session busy with a turn it was
       * given elsewhere, like web guidance, is left to finish it, then reminded
       * unless it decided meanwhile. Undefined means the step needs no more turns.
       */
      const remindEffect = (
        message: string,
      ): Effect.Effect<{ settled: Promise<void> } | undefined, WorkflowBoundaryFailure> =>
        Effect.gen(function* () {
          for (;;) {
            const attempt = yield* Effect.exit(
              workflowPromise(() =>
                scope.workflowPrompt ? scope.workflowPrompt(message) : prompt(sessionId, message),
              ),
            );
            if (Exit.isSuccess(attempt)) return attempt.value;
            const error = workflowBoundaryCause(Cause.squash(attempt.cause));
            if (!BUSY_SESSION_PATTERN.test(asError(error).message)) return yield* Effect.failCause(attempt.cause);
            void telemetry?.recordEvent(STEP_REMINDER_EVENT, { ...attributes, outcome: 'busy' });
            yield* retry;
            if (stopRequested) return undefined;
            if (lead === undefined && request.child === undefined && (yield* decidedEffect)) {
              // A decided step still waits on the person's undecided requests rather than ending.
              const queue = yield* readQueueEffect;
              if (queue === undefined || (queue.pending.length === 0 && !queue.inFlight)) return undefined;
              return { settled: Promise.resolve() };
            }
          }
        });

      const runLoop: Effect.Effect<StepExecutionOutcome, WorkflowBoundaryFailure> = Effect.gen(function* () {
        // A reopened session may still be finishing a turn it was given before; the reminder waits for it.
        let receipt: { settled: Promise<void> } | undefined = parkedResume
          ? { settled: Promise.resolve() }
          : yield* remindEffect(initialPrompt);
        let providerRetries = 0;
        while (receipt !== undefined) {
          // A stop ends the wait even when the turn itself never settles.
          const turn = receipt.settled;
          const settled = yield* Effect.exit(untilStop(workflowPromise(() => turn)));
          if (stopRequested) return { exitCode: 0 };
          if (Exit.isFailure(settled)) {
            // The harness distinguishes expired sign-in and oversized prompts from this generic failure.
            const error = workflowBoundaryCause(Cause.squash(settled.cause));
            if (
              providerRetries >= 3 ||
              !asError(error).message.startsWith(
                'Agent submission failed: model_error: The model could not complete this response.',
              )
            )
              return yield* Effect.failCause(settled.cause);
            const delayMs = (dependencies.busyRetryMs ?? BUSY_RETRY_MS) * 2 ** providerRetries;
            providerRetries += 1;
            void telemetry?.recordEvent(STEP_REMINDER_EVENT, {
              ...attributes,
              outcome: 'provider-retry',
              attempt: providerRetries,
              delayMs,
            });
            yield* untilStop(Effect.sleep(delayMs));
            if (stopRequested) return { exitCode: 0 };
            // Keep the transcript and tool results, rather than replaying the original assignment.
            if (lead !== undefined || request.child !== undefined || !(yield* decidedEffect)) {
              receipt = yield* remindEffect(
                'The provider interrupted your response. Continue the current step from the existing results. Verify uncertain actions before retrying them. Do not repeat completed work.',
              );
              continue;
            }
          }
          let waiting = false;
          let idleSince: number | undefined;
          let pending: string[] = [];
          for (;;) {
            const state = yield* untilStop(
              workflowPromise(() => readExecutionState(sessionId, { parentSessionId: dependencies.parentSessionId })),
            );
            if (stopRequested) return { exitCode: 0 };
            const snapshot = state?.backgroundWork;
            const now = yield* Clock.currentTimeMillis;
            idleSince = state?.isIdle && !state.hasPendingMessages ? (idleSince ?? now) : undefined;
            const expired =
              idleSince !== undefined &&
              now - idleSince >= (dependencies.runnerDeadlineMs ?? BACKGROUND_RUNNER_DEADLINE_MS);
            const items =
              snapshot?.items.filter(expired ? holdsSettledSessionAfterRunnerDeadline : holdsSettledSession) ?? [];
            const errors =
              snapshot?.errors.filter((error) => BACKGROUND_WORK_HOLDING_PROVIDERS.includes(error.provider)) ?? [];
            if (
              state?.isIdle &&
              !state.hasPendingMessages &&
              snapshot !== undefined &&
              items.length === 0 &&
              errors.length === 0
            ) {
              // An approved call, or an outcome the agent has not heard, is still on its way to a turn.
              const queue = yield* readQueueEffect;
              if (queue?.inFlight !== true) {
                pending = queue?.pending ?? [];
                // ponytail: a lead, child or pre/post step holds its live session while the person decides. Its timeout
                // still runs and withdraws them, and a Po restart leaves them pending with no owner. Upgrade: a durable wait.
                if (pending.length === 0 || parkable || (yield* failedEffect)) break;
              }
            }
            if (!waiting) {
              waiting = true;
              void telemetry?.recordEvent(STEP_WAITING_EVENT, {
                ...attributes,
                items: items.map((item) => `${item.provider}:${item.id}`).join(', '),
                errors: errors.map((error) => `${error.provider}: ${error.message}`).join(', '),
                coordinator: snapshot === undefined ? 'missing' : 'available',
              });
            }
            yield* retry;
            if (stopRequested) return { exitCode: 0 };
          }
          // Idle with only the person's undecided requests left: the run parks here and resumes on their decision.
          if (pending.length > 0 && parkable && !(yield* failedEffect)) {
            const detached = yield* workflowPromise(async () =>
              dependencies
                .approvals?.()
                ?.detachIfPending(sessionId)
                .catch(() => false),
            );
            if (detached === true) return { waiting: { sessionId, approvalIds: pending } };
            // Not parked: a decision landed meanwhile, whose outcome starts the next turn, or the approval
            // service would not detach. Either way the step waits on, never ending over the person's requests.
            if ((yield* readQueueEffect)?.inFlight !== true) yield* retry;
            receipt = { settled: Promise.resolve() };
            continue;
          }
          if (lead !== undefined) {
            const guard = yield* untilStop(
              workflowPromise(() => lead.guard({ sessionId, approvals: dependencies.approvals?.() })),
            );
            if (stopRequested || guard === undefined) return { exitCode: 0 };
            if (guard.action === 'wait') {
              // The session queue holds the lead until the person decides. Do not send another prompt.
              yield* retry;
              receipt = { settled: Promise.resolve() };
              continue;
            }
            if (guard.action === 'fail') return { error: new WorkflowExecutionError({ message: guard.message }) };
            if (guard.action === 'continue' || guard.action === 'notify') {
              receipt = yield* remindEffect(guard.message);
              continue;
            }
            return { exitCode: 0 };
          }
          if (request.child !== undefined) {
            // A child is held to its own artifacts here; past the cap the engine fails the step with what is missing.
            const message =
              childNudges < nudgeCap(request.env)
                ? yield* workflowPromise(() =>
                    artifactReminderMessage(
                      dependencies.runtime,
                      { step: request.stepName, job: request.child!.job },
                      request.env,
                    ),
                  )
                : undefined;
            if (message === undefined) return { exitCode: 0 };
            childNudges += 1;
            void telemetry?.recordEvent(STEP_REMINDER_EVENT, { ...attributes, outcome: 'sent' });
            receipt = yield* remindEffect(message);
            continue;
          }
          const gate =
            request.outcome === undefined
              ? ({ action: 'allow' } as const)
              : yield* workflowPromise(() => gateStepDecision(dependencies.runtime, request.outcome!, request.env));
          if (gate.action === 'allow') return { exitCode: 0 };
          void telemetry?.recordEvent(STEP_REMINDER_EVENT, { ...attributes, outcome: 'sent' });
          receipt = yield* remindEffect(gate.message);
        }
        return { exitCode: 0 };
      });

      const exit = yield* Effect.exit(runLoop);
      let outcome: StepExecutionOutcome;
      if (Exit.isSuccess(exit)) {
        outcome = exit.value;
      } else {
        // A lead harness fault cannot orphan children that were already admitted.
        if (lead !== undefined) {
          const stopExit = yield* Effect.exit(workflowPromise(() => lead.stop()));
          if (Exit.isFailure(stopExit)) {
            void telemetry?.recordWarning(
              STEP_SESSION_RELEASE_FAILED_EVENT,
              workflowBoundaryCause(Cause.squash(stopExit.cause)),
              {
                ...attributes,
                'failure.kind': 'cleanup',
                'failure.count': 1,
              },
            );
          }
        }
        outcome = { error: asError(workflowBoundaryCause(Cause.squash(exit.cause))) };
      }
      // A step that ended for good takes back what nobody decided; a parked one keeps it.
      if (!('waiting' in outcome)) yield* abandonApprovalsEffect(sessionId);
      if (request.onUsage !== undefined) {
        const usageExit = yield* Effect.exit(
          workflowPromise(() => readExecutionState(sessionId, { parentSessionId: dependencies.parentSessionId })),
        );
        if (Exit.isSuccess(usageExit)) {
          const usage = usageExit.value?.usage;
          request.onUsage(resumed ? usageSince(usage, usageBaseline) : usage);
        } else {
          request.onUsage(undefined);
        }
      }
      return outcome;
    });
    return {
      completionGuarded: lead !== undefined || request.child !== undefined,
      ref: { kind: STEP_SESSION_REF_KIND, id: sessionId, label: name },
      completion: runWorkflowBoundary(
        dependencies.runtime.invocation ?? createUnmountedWorkflowInvocation(),
        'step_complete',
        completion,
        // The accepted step outlives its dispatch request, but not its plugin generation.
        { detached: true },
      )
        .then(async (outcome) => {
          // Closing a verifier can drain providers that the enclosing child job still uses.
          const release = async () => {
            try {
              await runWorkflowBoundary(
                dependencies.runtime.invocation ?? createUnmountedWorkflowInvocation(),
                'step_end',
                endSessionEffect(),
                { detached: true },
              );
            } catch (error) {
              void telemetry?.recordWarning(STEP_SESSION_RELEASE_FAILED_EVENT, error, {
                ...attributes,
                'failure.kind': 'cleanup',
                'failure.count': 1,
              });
            }
          };
          if (!request.child?.deferRelease(release)) await release();
          return outcome;
        })
        .catch(async (error: unknown): Promise<StepExecutionOutcome> => {
          // A lead harness fault cannot orphan children that were already admitted.
          try {
            await lead?.stop();
          } catch (cleanupError) {
            void telemetry?.recordWarning(STEP_SESSION_RELEASE_FAILED_EVENT, cleanupError, {
              ...attributes,
              'failure.kind': 'cleanup',
              'failure.count': 1,
            });
          }
          return { error: asError(error) };
        }),
      stop: async () => {
        stopRequested = true;
        if (stoppedDeferred !== undefined) Deferred.doneUnsafe(stoppedDeferred, Effect.void);
        await lead?.stop();
        await sessionService.abort?.(sessionId, { parentSessionId: dependencies.parentSessionId });
      },
    };
  }

  /** Withdraw what a step session asked for and nobody ran, so a late decision cannot act on a finished step. */
  async function abandonApprovals(sessionId: string): Promise<void> {
    try {
      await dependencies.approvals?.()?.abandon(sessionId);
    } catch (error) {
      void telemetry?.recordWarning(STEP_SESSION_RELEASE_FAILED_EVENT, error, { 'failure.kind': 'approvals' });
    }
  }
  return {
    async validateJobs(request) {
      if (!request.jobs.length) return;
      const state = dependencies.workflowRuns;
      const runId = request.env.WORKFLOW_RUN_ID;
      if (!state || !runId)
        throw new WorkflowReferenceError({ message: 'Managed job acceptance requires its owning workflow run.' });
      const [config, current] = await readOwningRun(state, runId);
      if (!config || !current || current.run.ownerSessionId !== dependencies.parentSessionId)
        throw new WorkflowReferenceError({ message: 'Managed job acceptance requires its live owning workflow run.' });
      await children.assertJobs(
        {
          run: current.run,
          config,
          job: request.job,
          step: 'job boundary',
          attempt: 1,
          jobEnvironment: request.env,
          stepEnvironment: request.env,
          state,
        },
        request.jobs,
      );
    },
    async custom(request) {
      return runSession({
        cwd: request.cwd,
        runId: request.runId,
        env: request.env,
        stepName: request.stepName,
        runConfig: request.runConfig,
        jobEnvironment: request.jobEnvironment,
        attempt: request.attempt,
        matrixIndex: request.matrixIndex,
        ...(request.resume === undefined ? {} : { resume: request.resume }),
        ...(request.outcome === undefined ? {} : { outcome: request.outcome }),
        traceparent: request.traceparent,
        identity: request.identity,
        allocation: request.allocation,
        prompt: request.customRun.prompt,
        ...(request.customRun.systemPrompt === undefined ? {} : { systemPrompt: request.customRun.systemPrompt }),
      });
    },
    script: dependencies.hostExecutor?.script?.bind(dependencies.hostExecutor),
    async command(request) {
      // A templated command that allows it runs in-process from its values;
      // its rendered shell command is only the fallback for other hosts.
      const template = request.template;
      if (template?.inProcess && prompt !== undefined) {
        return runSession({
          cwd: request.cwd,
          runId: request.runId,
          env: request.env,
          stepName: request.stepName,
          runConfig: request.runConfig,
          template: { name: template.name, ...(template.reads === undefined ? {} : { reads: template.reads }) },
          jobEnvironment: request.jobEnvironment,
          attempt: request.attempt,
          matrixIndex: request.matrixIndex,
          ...(request.resume === undefined ? {} : { resume: request.resume }),
          ...(request.outcome === undefined ? {} : { outcome: request.outcome }),
          traceparent: request.traceparent,
          identity: request.identity,
          allocation: request.allocation,
          prompt: template.prompt,
          ...(template.systemPrompt === undefined ? {} : { systemPrompt: template.systemPrompt }),
        });
      }
      if (dependencies.hostExecutor?.command) return dependencies.hostExecutor.command(request);
      // With no shell form there is nothing a pane could run.
      const command = request.command;
      if (launchPane === undefined || command === undefined) return undefined;
      let pane: Awaited<ReturnType<StepPaneLauncher>>;
      try {
        pane = await launchPane({
          id: dependencies.createId(request.env.WORKFLOW_RUN_ID),
          command,
          cwd: request.cwd,
          env: request.env,
        });
      } catch (error) {
        void telemetry?.recordError(
          STEP_PANE_FAILED_EVENT,
          error,
          { 'workflow.step.name': request.stepName },
          {
            includeException: true,
          },
        );
        return failedExecution(error);
      }
      if (pane === undefined) return undefined;
      return {
        ref: { kind: STEP_PANE_REF_KIND, id: pane.target, label: request.stepName },
        completion: pane.completion.then(
          (result): StepExecutionOutcome => result,
          (error: unknown): StepExecutionOutcome => ({ error: asError(error) }),
        ),
        stop: async () => {
          await pane.stop();
        },
      };
    },
  };
}

/** Namespace for step pane sockets, apart from whole-run terminal sockets. */
const STEP_PANE_SOCKET_SCOPE = 'po-workflow-steps';
const PANE_LOG_SUFFIX = '.log';
const PANE_CAPTURE_COLUMNS = 120;
const PANE_CAPTURE_ROWS = 40;

/** Where a finished step pane's last screen is kept: beside the socket that served it. */
export function stepPaneLogPath(socketPath: string): string {
  return `${socketPath}${PANE_LOG_SUFFIX}`;
}

/** Let finish report capture failures without changing the step exit code. */
async function lastScreen(service: NativeTerminalService, key: string): Promise<string> {
  const viewer = await service.attach(key, PANE_CAPTURE_COLUMNS, PANE_CAPTURE_ROWS);
  try {
    const lines = await viewer.snapshot();
    return `${lines.join('\n')}\n`;
  } finally {
    viewer.detach();
  }
}

/**
 * Opens each command step in its own RMUX pane, through workflow-mcp's terminal host.
 *
 * The pane gets the step's whole environment, so its
 * execution receives the run capabilities. A unix
 * socket serves the pane to the run terminal in any scope; the socket path is
 * the pane's target. When the step ends or is stopped, its last screen is kept
 * beside the socket and the pane is released, whatever fails on the way.
 */
export function createNativeStepPaneLauncher(
  runtime: WorkflowRuntimeContext,
  service?: NativeTerminalService,
  telemetry?: StepTelemetry,
): StepPaneLauncher {
  const report = (stage: string) => (error: unknown) =>
    telemetry?.recordWarning(STEP_PANE_FAILED_EVENT, error, { stage }) ?? Promise.resolve();
  return async (request) => {
    if (runtime.temporaryDirectory === undefined)
      throw new WorkflowConfigurationError({ message: 'Workflow step panes require an admitted temporary directory.' });
    const terminal = (service ??= new NativeTerminalService(runtime));
    if (!(await terminal.available())) return undefined;
    await terminal.spawn({
      command: runtime.workflowHost.shellPath,
      args: ['-c', request.command],
      cwd: request.cwd,
      env: { ...request.env },
      runKey: request.id,
    });
    const target = terminalSocketPath(
      STEP_PANE_SOCKET_SCOPE,
      request.id,
      runtime.temporaryDirectory,
      runtime.baseEnvironment.TMPDIR,
    );
    let server: Awaited<ReturnType<typeof serveNativeTerminal>>;
    try {
      server = await serveNativeTerminal(runtime, { service: terminal, runKey: request.id, socketPath: target });
    } catch (error) {
      // A pane nobody can reach must not keep running its command untracked.
      await terminal.kill(request.id).catch(report('kill'));
      throw error;
    }
    let finishing: Promise<string | undefined> | undefined;
    const finish = (): Promise<string | undefined> =>
      (finishing ??= (async () => {
        let screen: string | undefined;
        try {
          screen = await lastScreen(terminal, request.id);
          getOrThrow(await runtime.fs.writeFile(stepPaneLogPath(target), screen, runtime.ioContext));
        } catch (error) {
          // Keeping the last screen is a courtesy; the step's outcome is its exit code.
          await report('keep-screen')(error);
        } finally {
          await server.close().catch(report('close-socket'));
          await terminal.kill(request.id).catch(report('kill'));
        }
        return screen;
      })());
    return {
      target,
      // The last screen is the step's output tail, the reason a failing restart-from check reports.
      completion: terminal.ended(request.id).then(async (exitCode) => {
        const screen = (await finish())?.trimEnd();
        return screen ? { exitCode, outputTail: screen } : { exitCode };
      }),
      stop: async () => {
        await finish();
        return true;
      },
    };
  };
}
