/**
 * The workflow session: the child session a launch creates to own and run one
 * workflow, nested under the session that launched it.
 *
 * DESIGN PATTERNS:
 * - Pure presenters for the rail line and the owner agent's brief
 * - A lifecycle driven by the run snapshots the runtime already publishes,
 *   with every host effect injected
 *
 * AVOID:
 * - Posting or releasing on startup: a woken session reports nothing it did
 *   not see change, so opening a stopped session never stops it again
 */

import type { PoSessionActivity, PoSessionWorkflow } from '@agimon-ai/po-core/hubChannel';
import { formatMessage } from '@agimon-ai/po-core/locale';

import { MAX_UNATTENDED_RECOVERIES, WORKFLOW_SESSION_PROVENANCE } from '../../constants/workflow';
import type { WorkflowRunView } from '../../types/webWorkflows';
import { basename } from '../workflowHost/path';
import type { WorkflowSessionLifecycle, WorkflowSessionLifecycleDeps, WorkflowSessionNotice } from './type';

export type { WorkflowSessionLifecycle, WorkflowSessionLifecycleDeps, WorkflowSessionNotice } from './type';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const NORMAL_BRIEF_MAX_RUNS = 5;
const NORMAL_BRIEF_FAILED_MAX_AGE_MS = 24 * HOUR_MS;
/** A failure cause is a line in a notice, not the log; a longer one is cut. */
const MAX_CAUSE = 1_000;
const WORKFLOW_FILE_SUFFIX = /\.workflow\.ya?ml$|\.ya?ml$/u;
export const WORKFLOW_ACTIVITY_SOURCE = 'po-workflow';

/** Whether this session was created to own a workflow run. */
export function isWorkflowSession(context: { readonly sessionContext?: { readonly provenance?: string } }): boolean {
  return context.sessionContext?.provenance === WORKFLOW_SESSION_PROVENANCE;
}

/** The rail name of a workflow session: the catalog's name, else the file's stem. */
export function workflowSessionName(workflowPath: string, catalogName?: string): string {
  if (catalogName !== undefined && catalogName.trim() !== '') return catalogName.trim();
  return basename(workflowPath).replace(WORKFLOW_FILE_SUFFIX, '') || 'workflow';
}

function isPaused(run: WorkflowRunView): boolean {
  return (
    run.stage === 'running' &&
    run.stale !== true &&
    run.stopping !== true &&
    (run.executionState === 'paused' || run.executionState === 'pause_requested')
  );
}

function isFailed(run: WorkflowRunView): boolean {
  return (run.stage === 'error' && !run.waiting && run.stoppedByUser !== true) || run.wakeBlocked === true;
}

function needsAttention(run: WorkflowRunView): boolean {
  return isFailed(run) || run.waiting === true || run.stale === true;
}

function succeeded(run: WorkflowRunView): boolean {
  return (
    run.stage === 'completed' && (run.outcome === undefined || run.outcome === 'success' || run.outcome === 'skipped')
  );
}

function duration(run: WorkflowRunView): string | undefined {
  const start = Date.parse(run.startedAt);
  const end = run.finishedAt === undefined ? Number.NaN : Date.parse(run.finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined;
  const elapsed = Math.max(0, end - start);
  if (elapsed < MINUTE_MS) return 'under a minute';
  if (elapsed < HOUR_MS) return `${Math.floor(elapsed / MINUTE_MS)}m`;
  return `${Math.floor(elapsed / HOUR_MS)}h ${String(Math.floor((elapsed % HOUR_MS) / MINUTE_MS)).padStart(2, '0')}m`;
}

/**
 * The line the rail shows for a workflow session, in place of an idle agent's
 * copy. A failure, approval wait or pause outranks a run in progress, because
 * it is the one that needs the reader.
 */
export function workflowSessionActivity(
  runs: readonly WorkflowRunView[],
  t: NonNullable<WorkflowSessionLifecycleDeps['translate']> = (_key, fallback, vars) => formatMessage(fallback, vars),
): PoSessionActivity | undefined {
  if (runs.length === 0) return undefined;
  const failed = runs.find(isFailed);
  if (failed !== undefined)
    return {
      label: t('workflow.activity.failed', 'workflow failed · {job}', { job: failed.failedJob ?? failed.displayName }),
      attention: true,
      tone: 'failed',
    };
  const waiting = runs.find((run) => run.waiting === true);
  if (waiting !== undefined) {
    return {
      label:
        waiting.position === undefined
          ? t('workflow.activity.waiting', 'workflow waiting for approval')
          : t('workflow.activity.waitingAt', 'workflow waiting for approval · {job}', { job: waiting.position.job }),
      attention: true,
      tone: 'waiting',
    };
  }
  const stale = runs.find((run) => run.stage === 'running' && run.stale === true);
  if (stale !== undefined)
    return { label: t('workflow.activity.interrupted', 'workflow interrupted'), attention: true, tone: 'failed' };
  const stopping = runs.find((run) => run.stage === 'running' && run.stopping === true);
  if (stopping !== undefined) return { label: t('workflow.activity.stopping', 'workflow stopping'), tone: 'running' };
  const paused = runs.find(isPaused);
  if (paused !== undefined) {
    return {
      label:
        paused.position === undefined
          ? t('workflow.activity.paused', 'workflow paused')
          : t('workflow.activity.pausedAt', 'workflow paused · {job}', { job: paused.position.job }),
      tone: 'paused',
    };
  }
  const running = runs.find((run) => run.stage === 'running');
  if (running !== undefined) {
    const where = [running.position?.job, running.position?.step].filter(Boolean).join(' › ');
    return {
      label:
        where === ''
          ? t('workflow.activity.starting', 'workflow · starting')
          : t('workflow.activity.running', 'workflow · {where}', { where }),
      since: running.startedAt,
      tone: 'running',
    };
  }
  if (runs.every(succeeded)) return { label: t('workflow.activity.succeeded', 'workflow succeeded') };
  if (runs[0]?.stoppedByUser === true) return { label: t('workflow.activity.stopped', 'workflow stopped') };
  return {
    label: t('workflow.activity.ended', 'workflow {outcome}', {
      outcome: runs[0]!.outcome ?? t('workflow.activity.endedState', 'ended'),
    }),
    attention: true,
  };
}

/** The unfinished runs the rail lists under a session. Failed and finished ones stay in its Workflows tab. */
export function sessionWorkflows(runs: readonly WorkflowRunView[]): PoSessionWorkflow[] {
  return runs
    .filter((run) => !isFailed(run) && (run.waiting === true || (run.stage === 'running' && run.stale !== true)))
    .map((run) => ({
      runId: run.runId ?? run.runKey,
      name: run.workflowName ?? run.displayName,
      state: run.waiting === true ? 'waiting' : isPaused(run) ? 'paused' : 'running',
      ...(run.position?.job === undefined ? {} : { job: run.position.job }),
    }));
}

/**
 * Non-running paused activity for a launcher session when it owns no live run and
 * every live run it launched is paused or pause-requested.
 */
export function pausedLauncherActivity(
  ownedRuns: readonly WorkflowRunView[],
  launchedRuns: readonly WorkflowRunView[],
  t: NonNullable<WorkflowSessionLifecycleDeps['translate']> = (_key, fallback, vars) => formatMessage(fallback, vars),
): PoSessionActivity | undefined {
  if (ownedRuns.some((run) => run.stage === 'running' && run.stale !== true)) return undefined;
  const liveLaunched = launchedRuns.filter((run) => run.stage === 'running' && run.stale !== true);
  if (liveLaunched.length === 0 || !liveLaunched.every(isPaused)) return undefined;
  return {
    label: t('workflow.activity.paused', 'workflow paused'),
    tone: 'paused',
  };
}

function runState(run: WorkflowRunView): string {
  if (run.stage === 'running') {
    if (run.stale === true) return 'interrupted (its process is gone)';
    if (run.stopping === true) return 'stopping';
    if (run.executionState === 'pause_requested') return 'pausing';
    if (run.executionState === 'paused') return 'paused';
    if (run.executionState === 'resume_requested') return 'resuming';
    return 'running';
  }
  if (run.waiting) return "waiting for the person's approval (not a failure; it carries on once they answer)";
  if (run.wakeBlocked) return 'failed (resume blocked)';
  if (run.stoppedByUser) return 'stopped';
  if (run.stage === 'error') return 'failed';
  return run.outcome ?? 'completed';
}

/**
 * The owner agent's live brief, added to its system prompt on every turn.
 *
 * Read from the registry each time rather than written once, so it survives a
 * wake and never describes a run that has since moved on.
 */
export function workflowSessionBrief(runs: readonly WorkflowRunView[]): string {
  if (runs.length === 0) return '';
  const lines = runs.map((run) => {
    const where = [run.position?.job, run.position?.step].filter(Boolean).join(' › ');
    const failure =
      run.stage === 'error' && !run.waiting
        ? `; ${run.failedJob === undefined ? '' : `job '${run.failedJob}' `}failed: ${run.errorMessage ?? 'no cause recorded'}`
        : '';
    return `- ${run.displayName} (runKey ${run.runKey}, workspace ${run.workspace}): ${runState(run)}${where === '' ? '' : ` at ${where}`}${failure}`;
  });
  return [
    '# Workflow session',
    'You are the owner agent of this workflow session. It runs the workflow below for the session that launched it, and you troubleshoot it.',
    ...lines,
    "A Po restart or session release resumes interrupted runs automatically. A person's stop never does; a person-paused run stays interrupted until requested otherwise.",
    `On a workflow error, diagnose it with workflow.recoveryEvidence and summarize the cause here. If you can fix the cause and replaying is safe, recover the run with workflow.recover (load codemode-how-to-workflow first); a run's first ${String(MAX_UNATTENDED_RECOVERIES)} recoveries need no approval, later ones ask the person. Then tell the session that launched it what failed, what you did, and what it needs with network.send({ to: <launcher>, text, terminal: true, outcome: 'failed' }), or outcome 'blocked' when only they can unblock it. Never restart or diagnose a run a person stopped. Use workflow.status with the runKey and workspace for progress. Without code mode, use workflow_run status and workflow_tools recovery-evidence/recover instead. Pause, resume or stop a run only when the user asks or the launcher explicitly delegates it through intercom.`,
  ].join('\n');
}

/**
 * Normal-session brief for runs owned directly by this session.
 * Bounded to active, waiting, and recent (<= 24h) failed runs, capped at 5. Returns '' when empty.
 */
export function normalSessionWorkflowBrief(runs: readonly WorkflowRunView[], now = Date.now()): string {
  const updatedMs = (run: WorkflowRunView): number => Date.parse(run.finishedAt ?? run.startedAt);
  const eligible = runs
    .filter((run) => {
      if (run.waiting === true) return true;
      if (run.stage === 'running') return true;
      if (run.stage === 'error') {
        const ts = updatedMs(run);
        return Number.isFinite(ts) && now - ts <= NORMAL_BRIEF_FAILED_MAX_AGE_MS;
      }
      return false;
    })
    .sort((a, b) => {
      const aTs = updatedMs(a);
      const bTs = updatedMs(b);
      return (Number.isFinite(bTs) ? bTs : 0) - (Number.isFinite(aTs) ? aTs : 0);
    });
  if (eligible.length === 0) return '';
  const shown = eligible.slice(0, NORMAL_BRIEF_MAX_RUNS);
  const lines = shown.map((run) => {
    const where = [run.position?.job, run.position?.step].filter(Boolean).join(' › ');
    const failure =
      run.stage === 'error' && !run.waiting
        ? `; ${run.failedJob === undefined ? '' : `job '${run.failedJob}' `}failed: ${run.errorMessage ?? 'no cause recorded'}`
        : '';
    return `- ${run.displayName} (runKey ${run.runKey}, workspace ${run.workspace}): ${runState(run)}${where === '' ? '' : ` at ${where}`}${failure}`;
  });
  const overflow = eligible.length - shown.length;
  return [
    '# Active workflow runs',
    'This session owns the workflow runs below:',
    ...lines,
    ...(overflow > 0
      ? [`- ...and ${String(overflow)} more owned run(s); call workflow.listRuns() to inspect all.`]
      : []),
    `Use workflow.status for progress, workflow.recoveryEvidence before workflow.recover on failed or stale runs (first ${String(MAX_UNATTENDED_RECOVERIES)} recoveries need no approval), or workflow_run / workflow_tools without code mode. Never restart a run the person stopped.`,
  ].join('\n');
}

function failureNotice(
  run: WorkflowRunView,
  t: NonNullable<WorkflowSessionLifecycleDeps['translate']>,
): WorkflowSessionNotice {
  const cause = (run.errorMessage ?? t('workflow.notice.errorStage', 'the run ended in the error stage'))
    .slice(0, MAX_CAUSE)
    .replace(/\.$/, '');
  const body =
    run.failedJob === undefined
      ? t('workflow.notice.failedBody', 'Workflow "{name}" failed: {cause}. Ask me to diagnose or recover it.', {
          name: run.displayName,
          cause,
        })
      : t(
          'workflow.notice.failedAtBody',
          'Workflow "{name}" failed at job "{job}": {cause}. Ask me to diagnose or recover it.',
          { name: run.displayName, job: run.failedJob, cause },
        );
  return {
    title: t('workflow.notice.failedTitle', 'Workflow failed'),
    body,
    level: 'error',
  };
}

/** A parked run is not a failure: it carries on by itself once the person answers. */
function waitingNotice(
  run: WorkflowRunView,
  t: NonNullable<WorkflowSessionLifecycleDeps['translate']>,
): WorkflowSessionNotice {
  const step =
    run.position?.step ?? run.jobs.flatMap((job) => job.steps).find((item) => item.status === 'running')?.name;
  const body =
    step === undefined
      ? t(
          'workflow.notice.waitingBody',
          'Workflow "{name}" is waiting for your approval. It carries on once you answer.',
          { name: run.displayName },
        )
      : t(
          'workflow.notice.waitingAtBody',
          'Workflow "{name}" is waiting for your approval at "{step}". It carries on once you answer.',
          { name: run.displayName, step },
        );
  return {
    title: t('workflow.notice.waitingTitle', 'Workflow waiting for approval'),
    body,
    level: 'info',
  };
}

function finishNotice(
  run: WorkflowRunView,
  t: NonNullable<WorkflowSessionLifecycleDeps['translate']>,
): WorkflowSessionNotice {
  const took = duration(run);
  if (succeeded(run)) {
    const skipped = run.outcome === 'skipped';
    const body =
      took === undefined
        ? skipped
          ? t('workflow.notice.skippedBody', 'Workflow "{name}" was skipped.', { name: run.displayName })
          : t('workflow.notice.succeededBody', 'Workflow "{name}" succeeded.', { name: run.displayName })
        : took === 'under a minute'
          ? skipped
            ? t('workflow.notice.skippedQuickBody', 'Workflow "{name}" was skipped in under a minute.', {
                name: run.displayName,
              })
            : t('workflow.notice.succeededQuickBody', 'Workflow "{name}" succeeded in under a minute.', {
                name: run.displayName,
              })
          : skipped
            ? t('workflow.notice.skippedTimedBody', 'Workflow "{name}" was skipped in {duration}.', {
                name: run.displayName,
                duration: took,
              })
            : t('workflow.notice.succeededTimedBody', 'Workflow "{name}" succeeded in {duration}.', {
                name: run.displayName,
                duration: took,
              });
    return {
      title: t('workflow.notice.succeededTitle', 'Workflow succeeded'),
      body,
      level: 'info',
    };
  }
  const body =
    run.outcome === undefined
      ? t('workflow.notice.noOutcomeBody', 'Workflow "{name}" ended: no outcome recorded. Ask me to look into it.', {
          name: run.displayName,
        })
      : t('workflow.notice.endedBody', 'Workflow "{name}" ended: {outcome}. Ask me to look into it.', {
          name: run.displayName,
          outcome: run.outcome,
        });
  return {
    title: t('workflow.notice.endedTitle', 'Workflow ended'),
    body,
    level: 'error',
  };
}

const identity = (run: WorkflowRunView): string => `${run.workspace}/${run.runKey}`;

function diagnoseText(run: WorkflowRunView, launcher: string): string {
  const job = run.failedJob === undefined ? '' : ` at job "${run.failedJob}"`;
  return [
    `Workflow "${run.displayName}" (runKey ${run.runKey}, workspace ${run.workspace}) failed${job}.`,
    `Diagnose the cause with workflow.recoveryEvidence. If you can fix the cause and replaying is safe, recover it with workflow.recover; its first ${String(MAX_UNATTENDED_RECOVERIES)} recoveries need no approval.`,
    `Then tell the launcher what failed, what you did, and what it needs: network.send({ to: '${launcher}', text, terminal: true, outcome: 'failed' }), or outcome 'blocked' when only it can unblock the run.`,
  ].join('\n');
}

/**
 * What a workflow session does as its runs move: keep the rail line current,
 * post a notice when a handed-off run fails or finishes, and ask its parent to
 * release it after an untouched success.
 *
 * "Untouched" means no run ever needed attention and nobody started a turn
 * here. A session you are reading or troubleshooting stays live until you
 * remove it.
 */
export function createWorkflowSessionLifecycle(deps: WorkflowSessionLifecycleDeps): WorkflowSessionLifecycle {
  const t: NonNullable<WorkflowSessionLifecycleDeps['translate']> =
    deps.translate ?? ((_key, fallback, vars) => formatMessage(fallback, vars));
  const stages = new Map<string, WorkflowRunView['stage']>();
  let seeded = false;
  let attention = false;
  let engaged = false;
  let requested = false;
  let disposed = false;
  let stopWaiting: (() => void) | undefined;

  const releasable = (runs: readonly WorkflowRunView[]): boolean =>
    deps.parentSessionId !== undefined &&
    !attention &&
    !engaged &&
    !disposed &&
    runs.length > 0 &&
    runs.every(succeeded) &&
    runs.some((run) => run.launcherSessionId === deps.parentSessionId);

  const requestRelease = async (runs: readonly WorkflowRunView[]): Promise<void> => {
    const parent = deps.parentSessionId;
    if (parent === undefined || requested || deps.requestRelease === undefined || !releasable(runs)) return;
    if (!(await deps.isIdle()) || disposed) return;
    requested = true;
    const runKeys = runs.map((run) => run.runKey);
    if (deps.requestRelease(parent, runKeys)) return;
    // ponytail: one retry when the parent can hear again; a parent that never returns leaves this session live.
    stopWaiting = deps.onPeerReady?.((peer) => {
      if (peer !== parent) return;
      stopWaiting?.();
      stopWaiting = undefined;
      if (releasable(runs)) deps.requestRelease?.(parent, runKeys);
    });
  };

  /**
   * One terminal report per handed-off run, to the launcher. A failure steers the owner agent to diagnose it and
   * report itself; the host's facts wait in the open episode. A success or a person's stop is reported now.
   */
  const report = async (run: WorkflowRunView): Promise<void> => {
    const reports = deps.childReports?.();
    const parent = deps.parentSessionId;
    if (!reports || !parent || !deps.sessionId || !deps.workspaceId || run.launcherSessionId !== parent) return;
    const stopped = run.outcome === 'interrupted';
    const diagnose = run.stage === 'error' && !stopped && deps.steer !== undefined;
    const key = `workflow:${run.workspace}/${run.runKey}:${run.runId ?? run.startedAt}`;
    const disposition = await reports.reportFromHost({
      key,
      childSessionId: deps.sessionId,
      parentSessionId: parent,
      workspaceId: deps.workspaceId,
      outcome: succeeded(run) ? 'done' : stopped ? 'interrupted' : 'failed',
      summary: `Workflow "${run.displayName}" ${succeeded(run) ? 'succeeded' : runState(run)}.`,
      unlessChildReportedSince: Date.parse(run.startedAt),
      context: {
        source: 'workflow',
        title: run.displayName,
        runKey: run.runKey,
        ...(run.runId === undefined ? {} : { runId: run.runId }),
        ...(run.failedJob === undefined ? {} : { failedJob: run.failedJob }),
        ...(run.errorMessage === undefined ? {} : { error: run.errorMessage }),
      },
      ...(diagnose ? { awaitChild: true } : {}),
    });
    // Only a merge leaves an open child episode for this workflow to diagnose.
    if (!diagnose || disposition !== 'merged') return;
    try {
      await deps.steer!(diagnoseText(run, parent), `workflow-diagnose:${key}`);
    } catch (error) {
      // No turn means no settle to close the episode: file it now so the launcher still hears of the failure.
      await reports.reportFromChild({
        childSessionId: deps.sessionId,
        expectedHostKey: key,
        outcome: 'failed',
        text: '',
        fallback: { errorClass: 'faulted' },
      });
      throw error;
    }
  };

  return {
    async observe(runs) {
      if (disposed) return;
      deps.publishActivity?.(workflowSessionActivity(runs, deps.translate));
      if (runs.some(needsAttention)) attention = true;
      if (!seeded) {
        for (const run of runs) stages.set(identity(run), run.stage);
        seeded = true;
        return;
      }
      let finished = false;
      for (const run of runs) {
        const previous = stages.get(identity(run));
        stages.set(identity(run), run.stage);
        // Only runs handed to this session get a notice: one its own agent launched reports to that agent.
        if (previous === run.stage || run.launcherSessionId === undefined) continue;
        if (run.stage === 'error') {
          await deps.postNotice(run.waiting ? waitingNotice(run, t) : failureNotice(run, t));
          if (!run.waiting) await report(run);
        } else if (run.stage === 'completed') {
          await deps.postNotice(finishNotice(run, t));
          await report(run);
          finished = true;
        }
      }
      if (finished) await requestRelease(runs);
    },
    agentStarted() {
      engaged = true;
    },
    dispose() {
      disposed = true;
      stopWaiting?.();
      stopWaiting = undefined;
    },
  };
}
