import type { PoWorkflowPolicyBinding } from '@agimon-ai/po-core/workflow';

import { WORKFLOW_LAUNCHER_SESSION_ENV } from '../../constants/workflow';
import type { Step, Workflow } from '../../schemas/workflowEngine';
import { STEP_SESSION_REF_KIND } from '../../types/webWorkflows';
import type {
  WorkflowJobPhase,
  WorkflowJobProgress,
  WorkflowJobView,
  WorkflowOutcome,
  WorkflowPosition,
  WorkflowProgressState,
  WorkflowRunView,
  WorkflowStage,
  WorkflowStepRefView,
  WorkflowStepView,
} from '../../types/webWorkflows';
import { resolve } from '../workflowHost/path';

/**
 * Mirrors the engine's run records (WorkflowRegistryService) and the job/step
 * progress events WorkflowProgressService records in the workflow store; the
 * hub only ever reads them. The derivation is duplicated rather than imported
 * because po-web must not depend on the engine at runtime; the unit suite pins
 * this mirror against the engine's schema types.
 */
const DEFAULT_WORKFLOW_HOME_DIR_NAME = '.workflow-mcp';
export const WORKFLOW_HOME_ENV = 'WORKFLOW_MCP_HOME';
export const WORKSPACES_DIR_NAME = 'workspaces';
export const RUN_RECORD_FILE_NAME = 'run.json';
export const WORKFLOW_STAGES: readonly WorkflowStage[] = ['running', 'completed', 'error'];

/**
 * Errored runs stay a day, which is how long recovery has to act on them.
 *
 * Finished runs have no retention of their own: a session keeps every run it
 * launched, grouped by outcome, for as long as the session lives. A run leaves
 * the view when the engine prunes its registry directory, not on a timer here,
 * because "what did this session run today" is a question asked long after the
 * run settled.
 */
export const WORKFLOW_ERROR_RETENTION_MS = 24 * 60 * 60 * 1000;
/**
 * Upper bound per outcome group rather than over the whole list.
 *
 * One cap across every run let a long stream of green runs push a failure out
 * of the list, which is the one thing that must never fall off the end.
 */
export const MAX_PRESENTED_WORKFLOW_RUNS_PER_GROUP = 24;

/** The env key po-workflow stamps on runs it launches; ties a run to a Pi session. */
export const PO_SESSION_ENV = 'PO_SESSION_ID';

/** The static places a selection can fall back. Any other text in a record is dropped, never shown. */
const SELECTION_LOCATIONS = ['launch.choice', 'step.choice', 'interactiveRun.choice'] as const;

const PROGRESS_STATES: readonly string[] = [
  'running',
  'completed',
  'skipped',
  'failed',
  'pause_requested',
  'paused',
  'resumed',
];
const OUTCOMES: readonly string[] = ['success', 'skipped', 'failed', 'interrupted'];
const EXECUTION_STATES: readonly string[] = ['running', 'pause_requested', 'paused', 'resume_requested'];
const STEP_TERMINAL_STATES: readonly WorkflowProgressState[] = ['completed', 'skipped', 'failed'];
/** The engine records its pre:/post: blocks under these reserved pseudo-job names. */
const PHASE_JOB_PRE = 'pre';
const PHASE_JOB_POST = 'post';

// oxlint-disable-next-line no-control-regex -- stripping terminal color codes from errorMessage is the point
const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;]*[A-Za-z]/g;

export interface WorkflowHomeInput {
  /** process.env.WORKFLOW_MCP_HOME, supplied by the caller. */
  envValue: string | undefined;
  /** os.homedir(), supplied by the caller. */
  homeDir: string;
}

/** Where workflow-mcp keeps its registry, mirroring the engine's own resolution. */
export function resolveWorkflowHome(input: WorkflowHomeInput): string {
  return resolve(
    input.envValue !== undefined && input.envValue !== ''
      ? input.envValue
      : resolve(input.homeDir, DEFAULT_WORKFLOW_HOME_DIR_NAME),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Text without its terminal escape codes, as a log file or a reader wants it. */
export function withoutAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_PATTERN, '');
}

function stripAnsi(text: string): string {
  return withoutAnsi(text).trim();
}

/**
 * One run record plus the facts the hub needs for session scoping but the
 * page never sees.
 */
export interface ParsedWorkflowRun {
  /** Host-only registry location, never part of the wire view. */
  registryHome?: string;
  /** The wire view, before the progress log is folded in (jobs empty). */
  view: WorkflowRunView;
  /** Host-owned admission identity, with env fallback for legacy records only. */
  piSessionId?: string;
  launcherSessionId?: string;
  /** Same run.json snapshot as view.stage and view.outcome. */
  binding?: PoWorkflowPolicyBinding;
  /** A terminal bound generation whose coordinator has not acknowledged its settlement. */
  settlementOwed?: boolean;
  /** An interrupted run parked on the person's approval; its decision resumes it. */
  waiting?: true;
  /** Job name recorded on a parked run's wait record, for waiting position display. */
  waitJob?: string;
  /** Recorded target job at launch (runRecord.job), for resolving planned real jobs. */
  targetJob?: string;
  /** Persisted workflow definition snapshot (runRecord.configuration.workflow), never re-read from disk. */
  configurationWorkflow?: Record<string, unknown>;
  /** Recorded approval wait entries for a parked run, enriched on status reads. */
  waitEntries?: readonly { stepName: string; sessionId: string; approvalIds: readonly string[] }[];
}

/**
 * Validates one run.json into the wire shape plus scoping facts.
 *
 * Returns undefined for anything unreadable or a foreign format. The record
 * is trusted for its own stage: the registry rewrites it when a run moves
 * between stage directories.
 */
export function parseWorkflowRunRecord(raw: string): ParsedWorkflowRun | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const runKey = asOptionalString(parsed.runKey);
  const workspace = asOptionalString(parsed.workspace);
  const workflowPath = asOptionalString(parsed.workflowPath);
  const startedAt = asOptionalString(parsed.startedAt);
  const stage = asOptionalString(parsed.stage);
  if (!runKey || !workspace || !workflowPath || !startedAt) return undefined;
  if (stage === undefined || !WORKFLOW_STAGES.includes(stage as WorkflowStage)) return undefined;

  const outcome = asOptionalString(parsed.outcome);
  const executionState = asOptionalString(parsed.executionState);
  const rawError = asOptionalString(parsed.errorMessage);
  const env = isRecord(parsed.env) ? parsed.env : undefined;
  const rawDescription = asOptionalString(parsed.workflowDescription)?.trim();
  const workflowDescription = rawDescription ? rawDescription.slice(0, 512) : undefined;
  const rawWait = isRecord(parsed.wait) ? parsed.wait : undefined;
  const rawWakeBlocked = rawWait === undefined ? undefined : asOptionalString(rawWait.blocked);
  const view: WorkflowRunView = {
    ...(asOptionalString(parsed.runId) === undefined ? {} : { runId: asOptionalString(parsed.runId) }),
    runKey,
    workspace,
    displayName: asOptionalString(parsed.displayName) ?? runKey,
    ...(Array.isArray(parsed.selectionWarnings)
      ? {
          selectionWarnings: parsed.selectionWarnings.flatMap((warning) => {
            const location = SELECTION_LOCATIONS.find((known) => known === warning?.location);
            if (
              warning?.code === 'WORKFLOW_CHOICE_FALLBACK' &&
              (warning.resolution === 'default' || warning.resolution === 'inherited')
            )
              return [{ code: warning.code, resolution: warning.resolution, ...(location ? { location } : {}) }];
            if (warning?.code === 'WORKFLOW_INACTIVE_CONFIG')
              return [{ code: warning.code, resolution: 'ignored-inactive' }];
            if (warning?.code === 'WORKFLOW_IMPLICIT_PRESET')
              return [{ code: warning.code, resolution: 'implicit-preset' }];
            return [];
          }),
        }
      : {}),
    ...(asOptionalString(parsed.workflowName) === undefined
      ? {}
      : { workflowName: asOptionalString(parsed.workflowName) }),
    ...(workflowDescription === undefined ? {} : { workflowDescription }),
    workflowPath,
    stage: stage as WorkflowStage,
    ...(outcome !== undefined && OUTCOMES.includes(outcome) ? { outcome: outcome as WorkflowOutcome } : {}),
    ...(executionState !== undefined && EXECUTION_STATES.includes(executionState)
      ? { executionState: executionState as WorkflowRunView['executionState'] }
      : {}),
    ...(stage === 'running' && parsed.stopping === true ? { stopping: true } : {}),
    ...(stage !== 'running' && parsed.stoppedByUser === true ? { stoppedByUser: true } : {}),
    ...(asOptionalString(parsed.prompt) === undefined ? {} : { prompt: asOptionalString(parsed.prompt) }),
    startedAt,
    ...(asOptionalString(parsed.finishedAt) === undefined ? {} : { finishedAt: asOptionalString(parsed.finishedAt) }),
    ...(rawError === undefined ? {} : { errorMessage: stripAnsi(rawError) }),
    ...(asOptionalString(parsed.failedJob) === undefined ? {} : { failedJob: asOptionalString(parsed.failedJob) }),
    // A refused resume (blocked) needs the person to recover it, so it reads as the failure it is.
    ...(stage === 'error' && rawWait !== undefined && rawWakeBlocked === undefined ? { waiting: true } : {}),
    ...(stage === 'error' && rawWakeBlocked !== undefined
      ? { wakeBlocked: true as const, wakeBlockedReason: stripAnsi(rawWakeBlocked) }
      : {}),
    ...(parsed.stale === true ? { stale: true } : {}),
    ...(asOptionalString(parsed.staleReason) === undefined
      ? {}
      : { staleReason: asOptionalString(parsed.staleReason) }),
    ...(asOptionalString(parsed.worktreeBranch) === undefined
      ? {}
      : { worktreeBranch: asOptionalString(parsed.worktreeBranch) }),
    jobs: [],
  };
  const admission = isRecord(parsed.admission) ? parsed.admission : undefined;
  if (
    parsed.admission !== undefined &&
    (!admission || !asOptionalString(admission.ownerSessionId) || !asOptionalString(admission.launcherSessionId))
  )
    return undefined;
  const piSessionId =
    asOptionalString(admission?.ownerSessionId) ??
    (env === undefined ? undefined : asOptionalString(env[PO_SESSION_ENV]));
  const launcherSessionId =
    asOptionalString(admission?.launcherSessionId) ??
    (env === undefined ? undefined : asOptionalString(env[WORKFLOW_LAUNCHER_SESSION_ENV]));
  let binding: PoWorkflowPolicyBinding | undefined;
  if (admission?.binding !== undefined) {
    const raw = isRecord(admission.binding) ? admission.binding : undefined;
    const association = raw && isRecord(raw.association) ? raw.association : undefined;
    const epoch = raw && isRecord(raw.epoch) ? raw.epoch : undefined;
    if (
      !asOptionalString(association?.coordinator) ||
      !asOptionalString(association?.key) ||
      !asOptionalString(epoch?.admissionId) ||
      !asOptionalString(epoch?.operationId)
    )
      return undefined;
    binding = {
      association: { coordinator: association!.coordinator as string, key: association!.key as string },
      epoch: { admissionId: epoch!.admissionId as string, operationId: epoch!.operationId as string },
    };
  }
  const settlement = admission && isRecord(admission.settlement) ? admission.settlement : undefined;
  const settlementOwed = binding !== undefined && stage !== 'running' && settlement?.delivered !== true;
  if (piSessionId !== undefined) view.ownerSessionId = piSessionId;
  if (launcherSessionId !== undefined) view.launcherSessionId = launcherSessionId;
  const waitEntries =
    stage === 'error' && isRecord(parsed.wait) && Array.isArray(parsed.wait.entries)
      ? parsed.wait.entries.flatMap((entry) => {
          if (!isRecord(entry)) return [];
          const stepName = asOptionalString(entry.stepName);
          const sessionId = asOptionalString(entry.sessionId);
          const approvalIds = Array.isArray(entry.approvalIds)
            ? entry.approvalIds.filter((id): id is string => typeof id === 'string' && id !== '')
            : [];
          return stepName && sessionId && approvalIds.length > 0 ? [{ stepName, sessionId, approvalIds }] : [];
        })
      : undefined;
  const waitJob =
    stage === 'error' && rawWait !== undefined && rawWakeBlocked === undefined
      ? asOptionalString(rawWait.job)
      : undefined;
  const targetJob = asOptionalString(parsed.job);
  const configurationWorkflow =
    isRecord(parsed.configuration) && isRecord(parsed.configuration.workflow)
      ? parsed.configuration.workflow
      : undefined;
  return {
    view,
    ...(binding === undefined ? {} : { binding }),
    ...(settlementOwed ? { settlementOwed } : {}),
    ...(stage === 'error' && rawWait !== undefined ? { waiting: true as const } : {}),
    ...(waitJob === undefined ? {} : { waitJob }),
    ...(targetJob === undefined ? {} : { targetJob }),
    ...(configurationWorkflow === undefined ? {} : { configurationWorkflow }),
    ...(waitEntries && waitEntries.length > 0 ? { waitEntries } : {}),
    ...(piSessionId === undefined ? {} : { piSessionId }),
    ...(launcherSessionId === undefined ? {} : { launcherSessionId }),
  };
}

interface WorkflowProgressEvent {
  type: 'job' | 'step';
  status: WorkflowProgressState;
  job: string;
  step?: string;
  index?: number;
  total?: number;
  reason?: string;
  ref?: WorkflowStepRefView;
  group?: string;
  at: string;
}

function parseStepRef(value: unknown): WorkflowStepRefView | undefined {
  if (!isRecord(value)) return undefined;
  const kind = asOptionalString(value.kind);
  const id = asOptionalString(value.id);
  if (!kind || !id) return undefined;
  const label = asOptionalString(value.label);
  return { kind, id, ...(label === undefined ? {} : { label }) };
}

/**
 * Parses the append-only progress log. Malformed lines are skipped rather
 * than failing the file: a reader routinely catches a torn final line
 * mid-append.
 */
export function parseWorkflowProgress(raw: string): WorkflowProgressEvent[] {
  const events: WorkflowProgressEvent[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const type = parsed.type;
    const status = asOptionalString(parsed.status);
    const job = asOptionalString(parsed.job);
    const at = asOptionalString(parsed.at);
    if ((type !== 'job' && type !== 'step') || !job || !at) continue;
    if (status === undefined || !PROGRESS_STATES.includes(status)) continue;
    const step = asOptionalString(parsed.step);
    const index = asOptionalNumber(parsed.index);
    const total = asOptionalNumber(parsed.total);
    const reason = asOptionalString(parsed.reason);
    const ref = parseStepRef(parsed.ref);
    const group = asOptionalString(parsed.group);
    events.push({
      type,
      status: status as WorkflowProgressState,
      job,
      ...(step === undefined ? {} : { step }),
      ...(index === undefined ? {} : { index }),
      ...(total === undefined ? {} : { total }),
      ...(reason === undefined ? {} : { reason }),
      ...(ref === undefined ? {} : { ref }),
      ...(group === undefined ? {} : { group }),
      at,
    });
  }
  return events;
}

function jobPhase(name: string): WorkflowJobPhase {
  if (name === PHASE_JOB_PRE) return PHASE_JOB_PRE;
  if (name === PHASE_JOB_POST) return PHASE_JOB_POST;
  return 'job';
}

/** Names match the engine's progress log, including unnamed parallel children. */
function plannedSteps(steps: readonly Step[] = []): WorkflowStepView[] {
  return steps.flatMap((step, index) => {
    const name = step.name ?? `step ${index + 1}`;
    return step.parallel === undefined
      ? [{ name, status: 'pending' as const }]
      : step.parallel.map((child, childIndex) => ({
          name: child.name ?? `${name} ${childIndex + 1}`,
          status: 'pending' as const,
          group: name,
        }));
  });
}

/** Run-directory files the steps declare, parallel children included, each once. */
function declaredArtifacts(steps: readonly Step[]): string[] {
  return [
    ...new Set(
      steps.flatMap((step) => [
        ...(step.artifacts ?? []),
        ...(step.parallel ?? []).flatMap((child) => child.artifacts ?? []),
      ]),
    ),
  ];
}

/** The whole declared route, before any job or step has emitted progress. */
export function planWorkflowJobs(workflow: Workflow, order: readonly string[]): WorkflowJobView[] {
  const jobs: WorkflowJobView[] = order.map((name) => {
    const job = workflow.jobs[name]!;
    const artifacts = declaredArtifacts([...(job.preJob?.steps ?? []), ...job.steps, ...(job.postJob?.steps ?? [])]);
    return {
      name,
      phase: 'job',
      status: 'pending',
      steps: [...plannedSteps(job.preJob?.steps), ...plannedSteps(job.steps), ...plannedSteps(job.postJob?.steps)],
      ...(artifacts.length === 0 ? {} : { artifacts }),
    };
  });
  if (workflow.pre !== undefined) {
    jobs.unshift({ name: PHASE_JOB_PRE, phase: 'pre', status: 'pending', steps: plannedSteps(workflow.pre.steps) });
  }
  if (workflow.post !== undefined) {
    jobs.push({ name: PHASE_JOB_POST, phase: 'post', status: 'pending', steps: plannedSteps(workflow.post.steps) });
  }
  return jobs;
}

/** Overlay progress on the plan, retaining recorded jobs and steps absent from the current definition. */
export function foldWorkflowProgress(
  events: readonly WorkflowProgressEvent[],
  plan: readonly WorkflowJobView[] = [],
): WorkflowJobView[] {
  const jobs = plan.map((job) => ({ ...job, steps: job.steps.map((step) => ({ ...step })) }));
  const jobByName = new Map(jobs.map((job) => [job.name, job]));
  for (const event of events) {
    let job = jobByName.get(event.job);
    if (job === undefined) {
      job = { name: event.job, phase: jobPhase(event.job), status: event.status, steps: [] };
      jobByName.set(event.job, job);
      jobs.push(job);
    }
    if (event.type === 'job') {
      if (event.status === 'running' && (event.index !== undefined || job.status !== 'running')) {
        delete job.reason;
        delete job.endedAt;
        delete job.startedAt;
      }
      job.status = event.status;
      if (event.reason !== undefined) job.reason = event.reason;
      if (event.index !== undefined) job.index = event.index;
      if (event.total !== undefined) job.total = event.total;
      if (event.status === 'running' && job.startedAt === undefined) job.startedAt = event.at;
      if (STEP_TERMINAL_STATES.includes(event.status)) job.endedAt = event.at;
      continue;
    }
    if (event.step === undefined) continue;
    if (job.status === 'pending') job.status = event.status;
    let step: WorkflowStepView | undefined = job.steps.find((candidate) => candidate.name === event.step);
    if (step === undefined) {
      step = { name: event.step, status: event.status };
      job.steps.push(step);
    } else if (event.status === 'running' && (event.index !== undefined || step.status !== 'running')) {
      // An indexed start is a new attempt even if interruption left it running.
      // Started again, as a fix loop does: nothing of the previous attempt, its
      // session or pane included, belongs to this one. Guidance for the old
      // session would wake an agent working beside the new attempt.
      delete step.ref;
      delete step.reason;
      delete step.endedAt;
      delete step.startedAt;
    }
    step.status = event.status;
    if (event.reason !== undefined) step.reason = event.reason;
    if (event.ref !== undefined) step.ref = event.ref;
    if (event.group !== undefined) step.group = event.group;
    if (event.status === 'running' && step.startedAt === undefined) step.startedAt = event.at;
    if (STEP_TERMINAL_STATES.includes(event.status)) step.endedAt = event.at;
  }
  for (const job of jobs) {
    if (job.status === 'skipped') {
      for (const step of job.steps) {
        if (step.status === 'pending') step.status = 'skipped';
      }
    }
  }
  return jobs;
}

const ACTIVE_PROGRESS_STATES: readonly WorkflowProgressState[] = ['running', 'pause_requested', 'paused', 'resumed'];

/** The job and step a run is on right now, for the NOW breadcrumb. */
export function workflowPosition(jobs: readonly WorkflowJobView[]): WorkflowPosition | undefined {
  for (let jobIndex = jobs.length - 1; jobIndex >= 0; jobIndex -= 1) {
    const job = jobs[jobIndex]!;
    if (!ACTIVE_PROGRESS_STATES.includes(job.status)) continue;
    for (let stepIndex = job.steps.length - 1; stepIndex >= 0; stepIndex -= 1) {
      const step = job.steps[stepIndex]!;
      if (ACTIVE_PROGRESS_STATES.includes(step.status)) {
        return {
          job: job.name,
          step: step.name,
          ...(job.index === undefined ? {} : { index: job.index }),
          ...(job.total === undefined ? {} : { total: job.total }),
        };
      }
    }
    return {
      job: job.name,
      ...(job.index === undefined ? {} : { index: job.index }),
      ...(job.total === undefined ? {} : { total: job.total }),
    };
  }
  return undefined;
}

/** Authoritative progress over planned real jobs, excluding pre/post and dynamic children. */
export function computeJobProgress(
  jobs: readonly WorkflowJobView[],
  plannedRealJobNames?: readonly string[],
): WorkflowJobProgress | undefined {
  const hasPlan = plannedRealJobNames !== undefined && plannedRealJobNames.length > 0;
  const plannedSet = hasPlan ? new Set(plannedRealJobNames) : undefined;
  const realJobs = hasPlan
    ? jobs.filter((job) => job.phase === 'job' && plannedSet!.has(job.name))
    : jobs.filter((job) => job.phase === 'job' && !job.name.includes(':'));
  const total = hasPlan ? plannedRealJobNames.length : realJobs.length;
  if (total === 0) return undefined;
  let completed = 0;
  let settled = 0;
  let failed = 0;
  for (const job of realJobs) {
    if (job.status === 'completed') {
      completed += 1;
      settled += 1;
    } else if (job.status === 'skipped') {
      settled += 1;
    } else if (job.status === 'failed') {
      failed += 1;
    }
  }
  return { settled, completed, failed, total, plannedJobs: total };
}

export interface CompleteWorkflowRunViewOptions {
  plannedRealJobNames?: readonly string[];
  waitJob?: string;
  firstWaitingStep?: string;
}

/** The finished view: record fields plus the folded job tree, position, and authoritative jobProgress. */
export function completeWorkflowRunView(
  view: WorkflowRunView,
  jobs: WorkflowJobView[],
  options?: CompleteWorkflowRunViewOptions,
): WorkflowRunView {
  let position: WorkflowPosition | undefined;
  if (view.stage === 'running') {
    position = workflowPosition(jobs);
  } else if (view.waiting === true && options?.waitJob !== undefined) {
    const matchingJob = jobs.find((job) => job.name === options.waitJob);
    const step = view.waitingEntries?.[0]?.stepName ?? options.firstWaitingStep;
    position = {
      job: options.waitJob,
      ...(step === undefined ? {} : { step }),
      ...(matchingJob?.index === undefined ? {} : { index: matchingJob.index }),
      ...(matchingJob?.total === undefined ? {} : { total: matchingJob.total }),
    };
  }
  const jobProgress = computeJobProgress(jobs, options?.plannedRealJobNames);
  return {
    ...view,
    jobs,
    ...(position === undefined ? {} : { position }),
    ...(jobProgress === undefined ? {} : { jobProgress }),
  };
}

/**
 * Whether a run belongs on a session's workflow tab: launched by that Pi
 * session, which is the same env test po-workflow's isSessionRun applies.
 *
 * The registry is one directory under $HOME shared by every repository and
 * every Pi session on the machine, so repository proximity is not ownership.
 * Scoping on it as well let two sessions open in one repo read each other's
 * history, and kept a dead session's runs on the board of every session that
 * replaced it. Fails closed on an unstamped record, which is what a launch
 * from the CLI rather than from a session leaves behind.
 */
export function runBelongsToSession(run: ParsedWorkflowRun, sessionId: string): boolean {
  return run.piSessionId !== undefined && run.piSessionId === sessionId;
}

/** Whether the session handed this run to a workflow session of its own: it lists the run but does not own it. */
export function runLaunchedBySession(run: ParsedWorkflowRun, sessionId: string): boolean {
  return (
    run.piSessionId !== undefined &&
    run.launcherSessionId !== undefined &&
    run.launcherSessionId === sessionId &&
    !runBelongsToSession(run, sessionId)
  );
}

function parseTime(value: string | undefined): number {
  if (value === undefined) return 0;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : 0;
}

const STAGE_ORDER: Readonly<Record<WorkflowStage, number>> = { running: 0, error: 1, completed: 2 };

/**
 * Whether a run still belongs in the view.
 *
 * Only errored runs age out here, and slowly: everything else a session
 * started stays until the engine forgets the run itself.
 */
function withinRetention(run: WorkflowRunView, now: number): boolean {
  if (run.waiting === true) return true;
  if (run.stage !== 'error') return true;
  const settledAt = parseTime(run.finishedAt) || parseTime(run.startedAt);
  return now - settledAt < WORKFLOW_ERROR_RETENTION_MS;
}

/**
 * When a run last moved, which is what orders it within its group.
 *
 * A running run has only its start; a settled one is ordered by when it
 * settled, because a list kept for the whole session is read as a history and
 * two runs started together can finish an hour apart.
 */
function lastMovedAt(run: WorkflowRunView): number {
  return run.stage === 'running' ? parseTime(run.startedAt) : parseTime(run.finishedAt) || parseTime(run.startedAt);
}

/**
 * Running runs first, then errored (recovery acts on them), then finished;
 * newest first within a group, and each group capped on its own.
 */
export function presentWorkflowRuns(runs: readonly WorkflowRunView[], now: number): WorkflowRunView[] {
  const groups = new Map<WorkflowStage, WorkflowRunView[]>();
  for (const run of runs) {
    if (!withinRetention(run, now)) continue;
    const group = groups.get(run.stage);
    if (group) group.push(run);
    else groups.set(run.stage, [run]);
  }
  return [...groups.entries()]
    .sort(([left], [right]) => STAGE_ORDER[left] - STAGE_ORDER[right])
    .flatMap(([stage, group]) => {
      if (stage === 'error') {
        const waiting = group.filter((run) => run.waiting === true).sort((a, b) => lastMovedAt(b) - lastMovedAt(a));
        const other = group
          .filter((run) => run.waiting !== true)
          .sort((a, b) => lastMovedAt(b) - lastMovedAt(a))
          .slice(0, MAX_PRESENTED_WORKFLOW_RUNS_PER_GROUP);
        return [...waiting, ...other];
      }
      return group
        .sort((left, right) => lastMovedAt(right) - lastMovedAt(left))
        .slice(0, MAX_PRESENTED_WORKFLOW_RUNS_PER_GROUP);
    });
}

/** Whether one of the run's steps ran as this session; the owner recorded it, so a client cannot claim it. */
export function ranStepOf(run: WorkflowRunView, sessionId: string): boolean {
  return run.jobs.some((job) =>
    job.steps.some((step) => step.ref?.kind === STEP_SESSION_REF_KIND && step.ref.id === sessionId),
  );
}

/** Step-scoped projection: safe run metadata plus only this step session's own step ref. */
export function projectStepScopedRun(run: WorkflowRunView, stepSessionId: string): WorkflowRunView {
  const jobs: WorkflowJobView[] = [];
  for (const job of run.jobs) {
    const matchingSteps = job.steps.filter(
      (step) => step.ref?.kind === STEP_SESSION_REF_KIND && step.ref.id === stepSessionId,
    );
    if (matchingSteps.length === 0) continue;
    jobs.push({
      name: job.name,
      phase: job.phase,
      status: job.status,
      ...(job.index === undefined ? {} : { index: job.index }),
      ...(job.total === undefined ? {} : { total: job.total }),
      ...(job.startedAt === undefined ? {} : { startedAt: job.startedAt }),
      ...(job.endedAt === undefined ? {} : { endedAt: job.endedAt }),
      steps: matchingSteps.map((step) => ({ ...step })),
    });
  }
  const {
    prompt: _prompt,
    wakeBlockedReason: _wakeBlockedReason,
    errorMessage: _errorMessage,
    children: _children,
    childUsage: _childUsage,
    childStatusErrors: _childStatusErrors,
    waitingEntries: _waitingEntries,
    ...safe
  } = run;
  return { ...safe, canControl: false, jobs };
}
