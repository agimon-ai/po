import { getOrThrow } from '@agimon-ai/po-core/platform';
/**
 * StepDecisionService
 *
 * DESIGN PATTERNS:
 * - Policy for native step outcomes: what agents are told, when a stop is held,
 *   and the session-bound capability over one store attempt
 * - The engine admits the attempt and binds its session; the capability never
 *   takes identity from the caller
 *
 * CODING STANDARDS:
 * - Outcomes live on the attempt row; no file carries a decision
 * - Never throw from the gate: an unreadable attempt lets the agent stop
 *
 * AVOID:
 * - Deciding workflow routing here; the engine consumes outcomes at step end
 */
import type {
  PoWorkflowStepContextView,
  PoWorkflowStepOutcome,
  PoWorkflowStepOutcomeSession,
} from '@agimon-ai/po-core/workflow';
import { Schema as S } from 'effect';

import { WorkflowAuthorizationError } from '../../dataTypes/workflowErrors';
import { StepCompleteInputSchema, StepFailInputSchema, StepFixInputSchema } from '../../schemas/stepDecision';
import type { StepDecision } from '../../schemas/workflowEngine';
import { RunDirectoryService } from '../RunDirectoryService';
import { type StepArtifactSnapshot } from '../RunDirectoryService/types';
import type { StepDecisionReport } from '../workflowEngine/type';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import type { WorkflowAttempt, WorkflowOutcome } from '../workflowStore/type';

/** What the job tells its agents about recording an outcome; set on every job with a run directory. */
export const WORKFLOW_DECISION_INSTRUCTIONS_ENV = 'WORKFLOW_DECISION_INSTRUCTIONS';
/** Comma-separated jobs a fix may restart from; empty when this job cannot request a fix. */
export const WORKFLOW_RESTART_TARGETS_ENV = 'WORKFLOW_RESTART_TARGETS';
/** How many times a stop is refused for a missing outcome before the agent may stop anyway. */
export const WORKFLOW_DECISION_NUDGE_CAP_ENV = 'WORKFLOW_DECISION_NUDGE_CAP';

const FIX_FILENAME = 'fix.md';
const FRONTMATTER_RESTART_FROM = /^---\s*\n[\s\S]*?^restart-from:\s*(\S+)\s*$[\s\S]*?^---\s*$/m;
const WORKFLOW_RUN_DIR_ENV = 'WORKFLOW_RUN_DIR';
const WORKFLOW_STEP_ARTIFACTS_ENV = 'WORKFLOW_STEP_ARTIFACTS';
const DEFAULT_NUDGE_CAP = 3;
/** Stays below Claude Code's own limit of 8 blocked stops in a row. */
const MAX_NUDGE_CAP = 7;

export type StepDecisionGate = { action: 'allow' } | { action: 'block'; message: string };

/** The engine's side of one step attempt: its store row, the session bound to it and its policy. */
export interface StepOutcomeBinding {
  readonly attemptId: string;
  readonly run: { readonly runId: string; readonly runKey: string; readonly workspace: string };
  readonly job: string;
  readonly step: string;
  readonly attempt: number;
  readonly restartTargets: readonly string[];
  /** A templated agent step must decide; any other step may, and otherwise ends on its exit code. */
  readonly required: boolean;
  readonly nudgeCap: number;
  bind(sessionId: string): Promise<void>;
  read(): Promise<WorkflowAttempt | undefined>;
  record(sessionId: string, outcome: WorkflowOutcome): Promise<WorkflowAttempt>;
  /** Counts one reminder; false once the cap is reached. */
  nudge(): Promise<boolean>;
  context(): Promise<Readonly<Record<string, unknown>>>;
}

/** The outcome an attempt carries, in the shape the job routes. */
export function attemptDecision(attempt: WorkflowAttempt | undefined): StepDecision | undefined {
  const outcome = attempt?.outcome;
  if (outcome === undefined) return undefined;
  if (outcome.kind === 'complete')
    return { decision: 'complete', ...(outcome.summary === undefined ? {} : { summary: outcome.summary }) };
  if (outcome.kind === 'fail') return { decision: 'fail', reason: outcome.reason };
  return { decision: 'fix', restartFrom: outcome.restartFrom, reason: outcome.reason };
}

async function stepView(binding: StepOutcomeBinding, attempt?: WorkflowAttempt): Promise<PoWorkflowStepContextView> {
  const [current, context] = await Promise.all([
    attempt === undefined ? binding.read() : Promise.resolve(attempt),
    binding.context(),
  ]);
  const outcome = current?.outcome;
  return JSON.parse(
    JSON.stringify({
      run: binding.run,
      job: binding.job,
      step: binding.step,
      attempt: binding.attempt,
      context,
      restartTargets: binding.restartTargets,
      required: binding.required,
      ...(outcome === undefined ? {} : { outcome }),
    }),
  ) as PoWorkflowStepContextView;
}

/**
 * The capability a step session reaches through `workflow.context/complete/fail/fix`. It is
 * bound to the one session the engine opened for the attempt, known once the session exists;
 * identity never comes from input.
 */
export function createStepOutcomeSession(
  binding: StepOutcomeBinding,
  boundSession: () => string | undefined,
): PoWorkflowStepOutcomeSession {
  return Object.freeze({
    context: () => stepView(binding),
    async record(outcome: PoWorkflowStepOutcome) {
      if (outcome.kind === 'fix' && binding.restartTargets.length === 0)
        throw new WorkflowAuthorizationError({
          message: `Job "${binding.job}" cannot request a fix. Call workflow.fail if it cannot finish.`,
        });
      if (outcome.kind === 'fix' && !binding.restartTargets.includes(outcome.restartFrom))
        throw new WorkflowAuthorizationError({
          message: `"${outcome.restartFrom}" is not a job this step can restart from. Valid targets: ${binding.restartTargets.join(', ')}.`,
        });
      const sessionId = boundSession();
      if (sessionId === undefined)
        throw new WorkflowAuthorizationError({ message: 'This step session is not bound to its attempt yet.' });
      return stepView(binding, await binding.record(sessionId, outcome));
    },
  });
}

/** Validates the agent's input for one outcome tool. */
export function parseStepOutcome(kind: PoWorkflowStepOutcome['kind'], input: unknown): PoWorkflowStepOutcome {
  if (kind === 'complete') {
    const { summary } = S.decodeUnknownSync(StepCompleteInputSchema)(input ?? {});
    return { kind, ...(summary === undefined ? {} : { summary }) };
  }
  if (kind === 'fail') return { kind, reason: S.decodeUnknownSync(StepFailInputSchema)(input).reason };
  const { restartFrom, reason } = S.decodeUnknownSync(StepFixInputSchema)(input);
  return { kind, restartFrom, reason };
}

/** Why a store refused an outcome, as the agent is told. */
export function outcomeRefusal(reason: 'not-running' | 'restart-target' | 'foreign-session' | 'conflict'): string {
  if (reason === 'not-running') return 'This step attempt has ended; its outcome can no longer change.';
  if (reason === 'restart-target') return 'That job is not a restart target of this step.';
  if (reason === 'foreign-session') return 'Only the session running this step may record its outcome.';
  return 'This step already recorded a different outcome. Only a fail may replace a complete.';
}

/**
 * What a job's agents are told about ending their step. Text only: the engine
 * adds it to the system prompt of every templated step.
 */
export function stepDecisionInstructions(jobName: string, restartTargets: readonly string[]): string {
  const lines = [
    `You are running a step of workflow job "${jobName}". Before you stop, record the step's outcome with exactly one of these calls (code mode, or the direct tool when code mode is off):`,
    '- workflow.complete({ summary }) / workflow_step_complete: one line on what you did.',
  ];
  if (restartTargets.length > 0) {
    lines.push(
      '- workflow.fix({ restartFrom, reason }) / workflow_step_fix: what must be fixed and where.',
      `  Valid restart targets: ${restartTargets.join(', ')}. Use the earliest job that owns the problem; fix minor issues yourself instead.`,
    );
  }
  lines.push(
    '- workflow.fail({ reason }) / workflow_step_fail: the blocker and its evidence.',
    '  Only for a blocker this workflow cannot fix; it ends the whole run.',
    'workflow.context() / workflow_context shows this step, the run context and what you recorded. Stopping without an outcome is a failure. A complete can be replaced by a fail before you stop.',
    "If a tool answers that it is waiting for the person's approval, finish what does not depend on it, then stop without recording an outcome. Do not record fail and do not call it again; the step resumes here once they decide.",
  );
  return lines.join('\n');
}

/**
 * What a managed lead's agent is told about ending its step. Its guard completes it once
 * the criteria are checked and its children settled; a fail ends the run at once.
 */
export function managedLeadInstructions(jobName: string): string {
  return [
    `You lead workflow job "${jobName}". It completes once every acceptance criterion is checked by its verifier and every child has settled; workflow.complete only records that you consider it done.`,
    'If a blocker this workflow cannot fix makes the job impossible, call workflow.fail({ reason }) / workflow_step_fail with the blocker and its evidence. It ends the whole run at once and stops your children. A lead cannot request a fix.',
    "If a tool answers that it is waiting for the person's approval, finish what does not depend on it, then stop. Do not record fail and do not call it again; you continue here once they decide.",
  ].join('\n');
}

/** One artifact still to write, with what it should hold when the run directory says. */
export function formatArtifactWarning(warning: { path: string; status: string; description?: string }): string {
  return `- ${warning.path}: ${warning.status}${warning.description ? `. It holds: ${warning.description}` : ''}`;
}

/** What an agent is told when it tries to stop before writing what its step and job must leave. */
export function stepArtifactReminder(
  step: { step: string; job: string },
  runDir: string | undefined,
  warnings: readonly { path: string; status: string; description?: string }[],
): string {
  const where = runDir ? ` in ${runDir}` : '';
  const owner = step.job ? `Step "${step.step}" of job "${step.job}"` : `Step "${step.step}"`;
  return `${owner} is not done: it must write or update each of these files${where} before it stops.\n${warnings
    .map(formatArtifactWarning)
    .join('\n')}`;
}

/** What an agent is told when it tries to stop without an outcome. */
export function stepDecisionReminder(binding: Pick<StepOutcomeBinding, 'step' | 'job' | 'restartTargets'>): string {
  const fix =
    binding.restartTargets.length > 0
      ? `, workflow.fix({ restartFrom: <${binding.restartTargets.join('|')}>, reason })`
      : '';
  return `Step "${binding.step}" of job "${binding.job}" has no recorded outcome yet. Do not stop: finish the work, then call workflow.complete({ summary })${fix}, or workflow.fail({ reason }) if a blocker makes it impossible. Use the workflow_step_* tools when code mode is off.`;
}

/**
 * Whether an agent may stop now, for a host that steers its own session. A step with a
 * required outcome is held until one is recorded, and a step that must leave artifacts,
 * its own or its job's, until they are updated, each at most the attempt's nudge cap so
 * a stuck agent cannot loop forever: past the cap the stop is allowed and the engine
 * fails the step with what is still missing.
 */
export async function gateStepDecision(
  runtime: WorkflowRuntimeContext,
  binding: StepOutcomeBinding,
  env: Readonly<Record<string, string | undefined>>,
): Promise<StepDecisionGate> {
  let attempt: WorkflowAttempt | undefined;
  try {
    attempt = await binding.read();
  } catch {
    return { action: 'allow' };
  }
  if (!attempt) return { action: 'allow' };
  const outcome = attempt.outcome;
  if (outcome && outcome.kind !== 'complete') return { action: 'allow' };
  if (attempt.nudges >= binding.nudgeCap) return { action: 'allow' };

  let message: string | undefined;
  if (!outcome && binding.required) {
    message = stepDecisionReminder(binding);
  } else {
    message = await artifactReminderMessage(runtime, binding, env);
  }
  if (!message) return { action: 'allow' };
  try {
    if (!(await binding.nudge())) return { action: 'allow' };
  } catch {
    return { action: 'allow' };
  }
  return { action: 'block', message };
}

/**
 * Merge a job's fix requests into the run's fix.md, which the runner turns
 * into one repair after the job. The restart target is the earliest requested
 * in job order, so one loop back covers every request; each reason gets its
 * own section. A fix.md a script or agent wrote during the job is kept in it.
 */
export async function writeFixRequest(
  runtime: WorkflowRuntimeContext,
  runDir: string,
  jobOrder: string[],
  jobName: string,
  fixes: Extract<StepDecisionReport, { decision: 'fix' }>[],
): Promise<string> {
  const path = getOrThrow(await runtime.fs.joinPath([runDir, FIX_FILENAME], runtime.ioContext));
  let existing: string | undefined;
  try {
    existing = getOrThrow(await runtime.fs.readTextFile(path, runtime.ioContext));
  } catch {
    existing = undefined;
  }
  const existingTarget = existing?.match(FRONTMATTER_RESTART_FROM)?.[1];
  const targets = [...fixes.map((fix) => fix.restartFrom), ...(existingTarget ? [existingTarget] : [])];
  const restartFrom = [...targets].sort((left, right) => rank(jobOrder, left) - rank(jobOrder, right))[0] ?? jobName;
  const sections = fixes.map((fix) => `## ${fix.step} (restart-from: ${fix.restartFrom})\n\n${fix.reason.trim()}`);
  if (existing?.trim()) {
    sections.push(`## Earlier fix request\n\n${existing.replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, '').trim()}`);
  }
  const content = `---\nrestart-from: ${restartFrom}\n---\n\n# Fix requests from job "${jobName}"\n\n${sections.join('\n\n')}\n`;
  getOrThrow(await runtime.fs.writeFile(path, content, runtime.ioContext));
  return restartFrom;
}

function rank(jobOrder: string[], job: string): number {
  const index = jobOrder.indexOf(job);
  return index < 0 ? Number.MAX_SAFE_INTEGER : index;
}

/** The reminder cap a job's environment sets, bounded below the host's own limit. */
export function nudgeCap(env: Readonly<Record<string, string | undefined>>): number {
  const parsed = Number.parseInt(env[WORKFLOW_DECISION_NUDGE_CAP_ENV] ?? '', 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_NUDGE_CAP;
  return Math.min(parsed, MAX_NUDGE_CAP);
}

/** The reminder for a step's unwritten artifacts, or undefined when each was written. */
export async function artifactReminderMessage(
  runtime: WorkflowRuntimeContext,
  step: { step: string; job: string },
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  const warnings = await findArtifactWarnings(runtime, env);
  return warnings.length > 0 ? stepArtifactReminder(step, env[WORKFLOW_RUN_DIR_ENV], warnings) : undefined;
}

async function findArtifactWarnings(
  runtime: WorkflowRuntimeContext,
  env: Readonly<Record<string, string | undefined>>,
) {
  const raw = env[WORKFLOW_STEP_ARTIFACTS_ENV];
  const runDir = env[WORKFLOW_RUN_DIR_ENV];
  if (!raw || !runDir) return [];
  try {
    return await new RunDirectoryService(runtime).findStepArtifactWarnings(
      runDir,
      JSON.parse(raw) as StepArtifactSnapshot[],
    );
  } catch {
    return [];
  }
}
