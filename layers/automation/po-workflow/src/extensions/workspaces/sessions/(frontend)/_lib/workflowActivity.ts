import type { WorkflowRunView } from '../../../../../types/webWorkflows';
import { formatRunDuration } from './runDuration';

export type WorkflowActivityTone = 'running' | 'paused' | 'waiting' | 'failed' | 'done' | 'skipped';

/** One run as the activity dock lists it: identity, a tone, and a one-liner. */
export interface WorkflowActivityRow {
  /** Registry identity: workspace/runKey, unique across the session's runs. */
  identity: string;
  runKey: string;
  name: string;
  tone: WorkflowActivityTone;
  elapsed: string;
  startedAt: string;
  finishedAt?: string;
  /** Where the run is right now, or how it ended. */
  detail: string;
  /** The workflow session that owns the run, when it is not the session listing it. */
  ownerSessionId?: string;
}

const PAUSED_STATES: ReadonlySet<NonNullable<WorkflowRunView['executionState']>> = new Set([
  'paused',
  'pause_requested',
]);

export function workflowRunIdentity(run: Pick<WorkflowRunView, 'workspace' | 'runKey' | 'routeKey'>): string {
  return `${run.workspace}/${run.routeKey ?? run.runKey}`;
}

/** Whether the session runs this workflow itself; a record from an older hub names no owner and means the viewer. */
export function ownsRun(run: Pick<WorkflowRunView, 'ownerSessionId'>, sessionId: string | null): boolean {
  return sessionId !== null && (run.ownerSessionId ?? sessionId) === sessionId;
}

const HOST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Splits a host-qualified session ID `<hostId>/<localId>` into its parts, or undefined when bare. */
export function splitHostQualifiedId(value: string): { hostId: string; localId: string } | undefined {
  const separator = value.indexOf('/');
  if (separator <= 0) return undefined;
  const hostId = value.slice(0, separator);
  const localId = value.slice(separator + 1);
  if (!HOST_ID.test(hostId) || localId === '') return undefined;
  return { hostId, localId };
}

/** Strips any `<hostId>/` prefix for outbound wire routes that expect a local host session ID. */
export function localSessionId(value: string): string {
  return splitHostQualifiedId(value)?.localId ?? value;
}

/**
 * Re-qualifies bare session IDs on a workflow run (`ownerSessionId`, `launcherSessionId`, and
 * session `step.ref.id`) with the viewing session's host prefix so ownership checks and navigation
 * line up across multi-host Web and Native views.
 */
export function qualifyRunForHost(run: WorkflowRunView, sessionId: string): WorkflowRunView {
  const parsed = splitHostQualifiedId(sessionId);
  if (parsed === undefined) return run;
  const prefix = `${parsed.hostId}/`;
  const qualify = (id: string) => (id.startsWith(prefix) ? id : `${prefix}${id}`);
  return {
    ...run,
    ...(run.ownerSessionId === undefined ? {} : { ownerSessionId: qualify(run.ownerSessionId) }),
    ...(run.launcherSessionId === undefined ? {} : { launcherSessionId: qualify(run.launcherSessionId) }),
    jobs: run.jobs.map((job) => ({
      ...job,
      steps: job.steps.map((step) =>
        step.ref?.kind === 'session' ? { ...step, ref: { ...step.ref, id: qualify(step.ref.id) } } : step,
      ),
    })),
  };
}

/**
 * Fail-closed control predicate (Step 10.1): requires explicit owner match, interactive session
 * rights, and server-confirmed `canControl !== false`. Never fails open on missing ownerSessionId.
 */
export function canControlRun(
  run: Pick<WorkflowRunView, 'ownerSessionId' | 'canControl'>,
  sessionId: string | null,
  canInteract: boolean | undefined,
): boolean {
  return (
    sessionId !== null &&
    run.ownerSessionId !== undefined &&
    run.ownerSessionId === sessionId &&
    canInteract === true &&
    run.canControl !== false
  );
}

/** The session that owns or launched a run can delete it in any state; the server stops a running one first. */
export function canDeleteRun(
  run: Pick<WorkflowRunView, 'ownerSessionId' | 'launcherSessionId' | 'canControl'>,
  sessionId: string | null,
  canInteract: boolean | undefined,
): boolean {
  return (
    canControlRun(run, sessionId, canInteract) ||
    (sessionId !== null && canInteract === true && run.launcherSessionId === sessionId)
  );
}

/** Never redirect recovery to the launcher, even when the owner goes offline. */
export function canRecoverRun(
  run: Pick<WorkflowRunView, 'ownerSessionId' | 'ownerLive' | 'canControl' | 'launcherSessionId'>,
  sessionId: string | null,
  canInteract: boolean | undefined,
) {
  return run.ownerLive !== false && canControlRun(run, sessionId, canInteract);
}

function toneOf(run: WorkflowRunView): WorkflowActivityTone {
  if (run.stage === 'running') {
    return run.executionState !== undefined && PAUSED_STATES.has(run.executionState) ? 'paused' : 'running';
  }
  if (run.waiting) return 'waiting';
  if (run.stage === 'error') return 'failed';
  if (run.outcome !== undefined && run.outcome !== 'success') return run.outcome === 'failed' ? 'failed' : 'skipped';
  return 'done';
}

export type ActivityTranslate = (
  key: string,
  english: string,
  vars?: Readonly<Record<string, string | number>>,
) => string;

const defaultT: ActivityTranslate = (_key, english, vars) =>
  english.replace(/\{(\w+)\}/g, (match, key: string) => String(vars?.[key] ?? match));

export const PENDING_LAUNCH_STALL_MS = 15_000;

/** Human-readable workflow name derived from a catalog file path. */
export function pendingLaunchName(workflowPath: string): string {
  const base = workflowPath.split(/[\\/]/).pop() ?? workflowPath;
  return base.replace(/(?:\.workflow)?\.ya?ml$/i, '') || base;
}

function detailOf(run: WorkflowRunView, tone: WorkflowActivityTone, t: ActivityTranslate): string {
  if (tone === 'paused') {
    return t('workflow.ui.activity.pausedDetail', 'paused; resume it from the owning session');
  }
  if (tone === 'waiting') {
    return t('workflow.ui.activity.waitingDetail', 'waiting for your approval');
  }
  if (tone === 'failed') {
    return run.failedJob === undefined
      ? t('workflow.ui.workflowRunProblem', 'Po couldn’t finish this workflow run.')
      : t('workflow.ui.activity.jobFailedDetail', "job '{job}' failed", { job: run.failedJob });
  }
  if (tone === 'running') {
    if (run.position === undefined) return t('workflow.ui.activity.startingDetail', 'starting');
    return run.position.step === undefined ? run.position.job : `${run.position.job} · ${run.position.step}`;
  }
  if (run.outcome === 'success') return t('workflow.ui.activity.successDetail', 'success');
  if (run.outcome === 'skipped') return t('workflow.ui.activity.skippedDetail', 'skipped');
  return run.outcome ?? t('workflow.ui.activity.doneDetail', 'done');
}

function elapsedOf(run: WorkflowRunView, now: number): string {
  const start = Date.parse(run.startedAt);
  if (!Number.isFinite(start)) return '';
  const end = run.finishedAt === undefined ? now : Date.parse(run.finishedAt);
  return formatRunDuration(Math.max(0, (Number.isFinite(end) ? end : now) - start));
}

/** The hub's presented order is kept: it already puts live runs first. */
export function workflowActivityRows(
  runs: readonly WorkflowRunView[],
  now: number,
  sessionId: string | null = null,
  t: ActivityTranslate = defaultT,
): WorkflowActivityRow[] {
  return runs.map((run) => {
    const tone = toneOf(run);
    return {
      identity: workflowRunIdentity(run),
      runKey: run.runKey,
      name: run.displayName,
      tone,
      elapsed: elapsedOf(run, now),
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      detail: detailOf(run, tone, t),
      ...(run.ownerSessionId === undefined || run.ownerSessionId === sessionId
        ? {}
        : { ownerSessionId: run.ownerSessionId }),
    };
  });
}

/** The three answers a reader wants from the dock: what needs attention, what is running, what is completed. */
export type WorkflowActivityGroupName = 'attention' | 'running' | 'completed';

export function workflowActivityGroupLabel(t: ActivityTranslate, name: WorkflowActivityGroupName): string {
  switch (name) {
    case 'attention':
      return t('workflow.ui.activityGroup.attention', 'Needs attention');
    case 'running':
      return t('workflow.ui.activityGroup.running', 'Running');
    case 'completed':
      return t('workflow.ui.activityGroup.completed', 'Completed');
  }
}

export interface WorkflowActivityGroup {
  name: WorkflowActivityGroupName;
  rows: WorkflowActivityRow[];
  /**
   * Whether the group is open when the dock first draws it.
   *
   * Attention and running groups open so active work and blockers are never missed;
   * completed history stays folded so past runs do not crowd the dock.
   */
  openByDefault: boolean;
}

const GROUP_OF: Readonly<Record<WorkflowActivityTone, WorkflowActivityGroupName>> = {
  waiting: 'attention',
  failed: 'attention',
  paused: 'attention',
  running: 'running',
  done: 'completed',
  skipped: 'completed',
};

const GROUP_ORDER: readonly WorkflowActivityGroupName[] = ['attention', 'running', 'completed'];

/** Rows split by priority, in the order the dock shows them; empty groups are dropped. */
export function workflowActivityGroups(rows: readonly WorkflowActivityRow[]): WorkflowActivityGroup[] {
  return GROUP_ORDER.map((name) => ({
    name,
    rows: rows.filter((row) => GROUP_OF[row.tone] === name),
    openByDefault: name !== 'completed',
  })).filter((group) => group.rows.length > 0);
}
