import type { AgentToolResult } from '@earendil-works/pi-coding-agent';
/**
 * Pure bridging logic between MCP tool results and the Pi tool surface.
 *
 * DESIGN PATTERNS:
 * - Adapter pattern: MCP `CallToolResult` is converted to Pi's result shape
 * - Pure module: no service or tool-class imports, so this is unit-testable
 *   without constructing the workflow execution stack
 *
 * CODING STANDARDS:
 * - Named exports only
 * - Explicit return types on exported functions
 *
 * AVOID:
 * - Importing tool classes or services here (that belongs in `piTools.ts`)
 * - Returning an error flag Pi does not read; Pi tools signal failure by throwing
 */
import type { CallToolResult } from '@modelcontextprotocol/server';

import { MAX_UNATTENDED_RECOVERIES, WORKFLOW_LAUNCHER_SESSION_ENV } from '../../constants/workflow';
import { WorkflowExecutionError } from '../../dataTypes/workflowErrors';
import type { WorkflowRunRecord } from '../../schemas/workflowEngine';
import type { WorkflowProgressJob } from '../WorkflowProgressService';
import { selectionWarningLines } from '../workflowSelection';

/**
 * Environment variable stamped onto every run launched from a Pi session.
 *
 * `RunWorkflowService` persists `env` on the run record, so this survives
 * backgrounding and identifies the launching session afterwards.
 */
export const PO_SESSION_ENV = 'PO_SESSION_ID';

/** Operator override for the per-session launch ceiling. */
const MAX_CONCURRENT_ENV = 'WORKFLOW_MCP_MAX_CONCURRENT';
const DEFAULT_MAX_CONCURRENT = 5;

export interface WorkflowToolDetails {
  tool: string;
}

/** Resolve the per-session launch ceiling from the environment. */
export function resolveMaxConcurrent(env: Readonly<Record<string, string | undefined>>): number {
  const parsed = Number(env[MAX_CONCURRENT_ENV]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_CONCURRENT;
}

export function workflowRunOwner(record: WorkflowRunRecord): string | undefined {
  return record.admission?.ownerSessionId ?? record.env?.[PO_SESSION_ENV];
}

export function workflowRunLauncher(record: WorkflowRunRecord): string | undefined {
  return record.admission?.launcherSessionId ?? record.env?.[WORKFLOW_LAUNCHER_SESSION_ENV];
}

/**
 * True when this session owns the run.
 *
 * Fails closed on a missing session id: an unstamped record (a CLI launch) and
 * a call arriving before the session id is known both match nothing, so no run
 * ever leaks across sessions through an undefined-equals-undefined comparison.
 */
export function isSessionRun(record: WorkflowRunRecord, sessionId: string | undefined): boolean {
  return sessionId !== undefined && workflowRunOwner(record) === sessionId;
}

/** True when this session handed the run to a workflow session of its own: it is told, but does not own it. */
export function isLaunchedRun(record: WorkflowRunRecord, sessionId: string | undefined): boolean {
  const owner = workflowRunOwner(record);
  return Boolean(owner && sessionId !== undefined && workflowRunLauncher(record) === sessionId && owner !== sessionId);
}

export function playbookContinuation(record: WorkflowRunRecord): string {
  if (record.outcome === 'skipped') {
    return 'This run was skipped. Check your playbook and current work state. Do not advance a step that needs an output this run did not produce.';
  }
  return 'You own what follows this run: read its outputs and decide the next step yourself. Resume your playbook if this run belongs to an active chain, or launch the workflow its outputs call for. Reconcile this run with its work item and check the current board and existing runs before taking the next authorized action. Do not stop at reporting success if work can advance. Do not duplicate a run or bypass permissions. If nothing can advance, report the blocker or that the chain is done.';
}

/** Declared run-directory entries listed in a completion; the rest are counted, not named. */
const MAX_LISTED_OUTPUTS = 20;
const OUTPUT_DESCRIPTION_LIMIT = 200;

/**
 * Where a finished run left its work, for the agent deciding what follows it: the run directory and the entries
 * its definition declares. Paths and purposes only, never file contents.
 */
export function runOutputsSummary(record: WorkflowRunRecord, runDirectory: string): string {
  const entries = record.runDirectory?.entries ?? [];
  const listed = entries.slice(0, MAX_LISTED_OUTPUTS).map((entry) => {
    const purpose =
      entry.description.length > OUTPUT_DESCRIPTION_LIMIT
        ? // safety-cap: bound run output description preview
          `${entry.description.slice(0, OUTPUT_DESCRIPTION_LIMIT - 1)}…`
        : entry.description;
    return `- ${entry.path}${entry.kind === 'directory' ? '/' : ''}: ${purpose}`;
  });
  if (entries.length > listed.length) listed.push(`- and ${entries.length - listed.length} more declared entries`);
  return [
    `Run directory: ${runDirectory}`,
    ...(listed.length === 0 ? [] : ['Outputs the definition declares (not checked to exist):', ...listed]),
  ].join('\n');
}

/**
 * True when this session owns a run another session handed to it: it is the
 * run's workflow session, so a finished run is posted without starting a turn.
 */
export function isOwnedDelegatedRun(record: WorkflowRunRecord, sessionId: string | undefined): boolean {
  const launcher = workflowRunLauncher(record);
  return isSessionRun(record, sessionId) && typeof launcher === 'string' && launcher !== '' && launcher !== sessionId;
}

/** Runs launched by one Pi session that are still running. */
export function runsForSession(records: WorkflowRunRecord[], sessionId: string): WorkflowRunRecord[] {
  return records.filter((record) => isSessionRun(record, sessionId) && record.stage === 'running');
}

/**
 * What the caller is told when the registry, not the launcher, acknowledged a
 * launch.
 *
 * Leads with the run key because it is the handle every other workflow action
 * takes, and it is no longer available any other way: the launcher's own output
 * is not waited for, so nothing else in this result carries it.
 */
export function launchedRunSummary(record: WorkflowRunRecord): string {
  return [
    `Started ${record.displayName} in workspace ${record.workspace}.`,
    `Run key: ${record.runKey}`,
    ...selectionWarningLines(record.selectionWarnings),
    'The run is registered and going. This call returned at that point rather than waiting for the launcher process to exit.',
  ].join('\n');
}

/**
 * What the caller is told when the launch was handed off but no run has
 * registered inside the acknowledgement budget.
 *
 * Deliberately not an error: the launcher is slow rather than broken often
 * enough that failing here would strand runs that go on to start normally.
 * There is no run key to offer yet, so it points at the surfaces that do not
 * need one.
 */
export function launchHandoffSummary(workflowPath: string): string {
  return [
    `Launch handed off for ${workflowPath}, but no run has registered yet.`,
    'Nothing was cancelled: the launcher is still starting, and a run that registers later still reports back here when it finishes.',
    'Do not launch it again. Ask the user to check the active workflow list if they need to see it sooner.',
  ].join('\n');
}

/**
 * Escape sequences a terminal consumes rather than prints.
 *
 * Built from a string with the rule silenced, the way `po-runner`'s own
 * scrubber does it, because matching the escape byte is the entire job. Not
 * imported from there: that package's published build is a stale artifact
 * missing the export, and a launch notice should not need another package's
 * build to be current.
 */
// oxlint-disable-next-line no-control-regex -- matching terminal control bytes is the point
const ESCAPE_SEQUENCE = new RegExp(
  ['\\u001B\\[[0-9;?]*[ -/]*[@-~]', '\\u001B\\][^\\u0007\\u001B]*(?:\\u0007|\\u001B\\\\)', '\\u001B[@-Z\\\\-_]'].join(
    '|',
  ),
  'g',
);

/** Rows made only of box-drawing: separators that carry nothing once trimmed. */
const RULE_ROW = /^[\s─-╿]*$/u;
const NOTICE_LINE_LIMIT = 3;
/**
 * Widest a notice row may be before it is clipped.
 *
 * A three-line cap does not bound a toast on its own: the engine announces its
 * delegation by echoing the whole shell command, temp script path included, and
 * one line of that wraps across three rows of a narrow terminal and shoves the
 * transcript around. Clipped at a width every terminal can hold instead.
 */
const NOTICE_WIDTH_LIMIT = 100;

/**
 * Cut a tool result down to something a toast can hold.
 *
 * The launch result used to reach `ui.notify` whole, and for a workflow that
 * executes in this process that result is the engine's entire console log:
 * banner, run directory, job tree, rules, colour. Pi rendered every line of it
 * over the transcript, which reads as a broken screen rather than as output.
 * Escape sequences go first: the log carries colour the notification would
 * render as literal text, and a stray clear or cursor-move would do to the
 * screen exactly what this function exists to prevent.
 */
export function launchNotice(text: string, limit: number = NOTICE_LINE_LIMIT): string {
  const lines = text
    .replace(ESCAPE_SEQUENCE, '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0 && !RULE_ROW.test(line))
    // safety-cap: bound workflow notice line width
    .map((line) => (line.length > NOTICE_WIDTH_LIMIT ? `${line.slice(0, NOTICE_WIDTH_LIMIT - 1)}…` : line));
  if (lines.length === 0) return 'Workflow started.';
  if (lines.length <= limit) return lines.join('\n');
  return [...lines.slice(0, limit), `… ${lines.length - limit} more lines, in the run's own output.`].join('\n');
}

/** Flatten MCP tool content to text for Pi. */
export function toolResultText(result: CallToolResult): string {
  return result.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

/**
 * Convert an MCP tool result into a Pi tool result.
 *
 * Pi signals tool failure by throwing: the agent loop catches it and builds the
 * error result. So an `isError` MCP result becomes a thrown error rather than a
 * successful result carrying a flag Pi would ignore.
 */
export function toAgentToolResult(
  tool: string,
  result: CallToolResult,
  errorOptions: string[] = [],
): AgentToolResult<WorkflowToolDetails> {
  const text = toolResultText(result) || 'No output.';
  if (result.isError) throw new WorkflowExecutionError({ message: withOptions(text, errorOptions) });
  return { content: [{ type: 'text', text }], details: { tool } };
}

/**
 * Attach a short menu of next steps to a problem.
 *
 * An error with no route forward is where an agent invents one: retrying a
 * capacity limit, relaunching a run that should be recovered, or silently
 * giving up on work the user is waiting for. Naming two or three real options
 * turns an error into a decision, and the decision belongs to the user.
 */
export function withOptions(problem: string, options: string[]): string {
  if (options.length === 0) return problem;
  return [problem, '', 'Options, put these to the user rather than picking one yourself:', ...options.map(bullet)].join(
    '\n',
  );
}

function bullet(option: string): string {
  return `- ${option}`;
}

/** The job and step a run died on, preferring the progress log to the record. */
function failurePosition(
  record: WorkflowRunRecord,
  jobs: WorkflowProgressJob[],
): { job?: string; step?: string; reason?: string } {
  // The progress log knows which step was in flight; the record only names the
  // job. Falling back keeps this working for runs that predate the log.
  const failedJob = jobs.find((job) => job.status === 'failed');
  const failedStep = failedJob?.steps.find((step) => step.status === 'failed');
  return {
    job: failedJob?.name ?? record.failedJob,
    step: failedStep?.name,
    reason: failedStep?.reason ?? failedJob?.reason,
  };
}

/** What workflow.recover will do for this run now: run at once, or ask the person first. */
function recoveryAllowance(record: WorkflowRunRecord): string {
  const left = MAX_UNATTENDED_RECOVERIES - (record.recoveries ?? 0);
  const limits =
    'That is a ceiling, not a target: the same failure again with no new evidence is a blocker to report, and a fresh run of the same work is no substitute for asking.';
  return left > 0
    ? `workflow.recover needs no approval for this run's next ${left} of ${MAX_UNATTENDED_RECOVERIES} recoveries; after that it asks the person. ${limits} It picks up an edited workflow file from this repository unless the run has role assignments or runs in another session's checkout; with edit checks on, it refuses an edit that adds jobs before the restart job.`
    : `This run has used its ${MAX_UNATTENDED_RECOVERIES} unattended recoveries, so workflow.recover now asks the person to approve. ${limits}`;
}

/**
 * Describe a finished run for the agent that launched it.
 *
 * Carries the job identifiers back so a dispatching agent can match the run to
 * the work item it launched it for without another lookup. When the run failed,
 * carries the failing step and the owner's next action.
 */
export function finishedRunSummary(record: WorkflowRunRecord, jobs: WorkflowProgressJob[] = []): string {
  const outcome = record.stage === 'completed' ? 'completed' : `ended in ${record.stage}`;
  const failure = failurePosition(record, jobs);
  const lines: Array<string | undefined> = [
    `Workflow run ${record.runKey} in workspace ${record.workspace} ${outcome}.`,
    record.runId ? `Run ID: ${record.runId}` : undefined,
    record.workflowId ? `Workflow: ${record.workflowId}` : undefined,
    failure.job ? `Failed job: ${failure.job}${failure.step ? ` (step: ${failure.step})` : ''}` : undefined,
    record.errorMessage ? `Error: ${record.errorMessage}` : undefined,
    failure.reason && failure.reason !== record.errorMessage ? `Step reported: ${failure.reason}` : undefined,
  ];
  const jobId = record.env?.AGIFLOW_JOB_ID;
  if (jobId) lines.push(`Agiflow job: ${record.env?.AGIFLOW_JOB_KIND ?? 'unknown'} ${jobId}`);

  const summary = lines.filter((line): line is string => Boolean(line)).join('\n');
  if (record.stage === 'completed') return summary;

  if (record.outcome === 'interrupted') {
    return `${summary}\nThis run was interrupted. Do not diagnose, advance the chain, or resume it based on this notice. Leave a person's stop in place.`;
  }

  const selector = JSON.stringify({ runKey: record.runKey, workspace: record.workspace });
  return [
    summary,
    `Load the workflow guide. Check workflow.status(${selector}) and verify current state and ownership before making changes.`,
    `Read workflow.recoveryEvidence(${selector}). Inspect the failed step and prior side effects.`,
    `Fix the cause if authorized. If the run can be safely resumed, use workflow.recover(${selector}) and verify progress with workflow.status.`,
    recoveryAllowance(record),
    'Do not force locks, retry the same failure without new evidence or start a duplicate. If the repair needs a decision, permission, or missing prerequisite, report that blocker.',
  ].join('\n');
}
