import type { WorkflowJobView, WorkflowProgressState, WorkflowRunView } from '../../../../../types/webWorkflows';

export const STATE_GLYPH: Readonly<Record<WorkflowProgressState, string>> = {
  pending: '○',
  running: '●',
  resumed: '●',
  completed: '✓',
  failed: '✕',
  skipped: '↷',
  pause_requested: '!',
  paused: '!',
};

export const ACTIVE_STATES: ReadonlySet<WorkflowProgressState> = new Set([
  'running',
  'resumed',
  'pause_requested',
  'paused',
]);

export interface RunAttention {
  kind: 'error' | 'paused' | 'stale' | 'waiting';
  text: string;
}

export function attentionFor(
  run: WorkflowRunView,
  t: (key: string, english: string, vars?: Readonly<Record<string, string | number>>) => string = (
    _key,
    english,
    vars,
  ) => english.replace(/\{(\w+)\}/g, (match, key: string) => String(vars?.[key] ?? match)),
): RunAttention | undefined {
  // A run parked on the person's approval is a gentle ask: it carries on by itself once they answer.
  if (run.waiting) {
    const step = activeSteps(run)[0]?.step.name ?? run.position?.step;
    return {
      kind: 'waiting',
      text:
        step === undefined
          ? t('workflow.ui.attention.waiting', 'the run is waiting for your approval')
          : t('workflow.ui.attention.stepWaiting', 'step "{step}" is waiting for your approval', { step }),
    };
  }
  if (run.stage === 'running') {
    if (run.stale === true) {
      return {
        kind: 'stale',
        text: run.staleReason ?? t('workflow.ui.attention.stale', 'the process that ran this workflow is gone'),
      };
    }
    if (run.stopping === true) return undefined;
    if (run.executionState === 'paused' || run.executionState === 'pause_requested') {
      return {
        kind: 'paused',
        text: t('workflow.ui.attention.paused', 'the run is paused and will not move until it is resumed'),
      };
    }
    return undefined;
  }
  if (run.wakeBlocked === true) {
    return {
      kind: 'error',
      text:
        run.wakeBlockedReason ??
        t('workflow.ui.attention.wakeBlocked', 'Could not resume automatically after approval.'),
    };
  }
  if (run.stoppedByUser === true) return undefined;
  if (run.stage === 'error') {
    const cause = t('workflow.ui.workflowRunProblem', 'Po couldn’t finish this workflow run.');
    return {
      kind: 'error',
      text:
        run.failedJob === undefined
          ? cause
          : t('workflow.ui.attention.jobFailed', "job '{job}' failed: {cause}", { job: run.failedJob, cause }),
    };
  }
  return undefined;
}

/**
 * What this run used in place of a model choice nobody declared, one line each however many steps share it.
 * A default nobody asked to change is not news, so an implicit preset stays in the assistant's results.
 */
export function selectionNotices(
  run: Pick<WorkflowRunView, 'selectionWarnings'>,
  t: (key: string, english: string) => string,
): string[] {
  const used = new Set(
    (run.selectionWarnings ?? []).flatMap(({ code, resolution }) =>
      code === 'WORKFLOW_CHOICE_FALLBACK' ? [resolution] : [],
    ),
  );
  return [...used].map((resolution) =>
    resolution === 'default'
      ? t('workflow.ui.runChoiceDefault', 'A model choice was not found. The default choice is used instead.')
      : t('workflow.ui.runChoiceInherited', 'A model choice was not found. Inherited settings are used instead.'),
  );
}

export type WorkflowStatusTone = 'ok' | 'running' | 'error' | 'info' | 'accent' | 'neutral';

export type WorkflowDotTone = 'green' | 'yellow' | 'red' | 'blue' | 'magenta' | 'muted' | 'neutral';

/**
 * Single semantic status-to-badge tone map shared across Web and Native:
 * Running = yellow ('running'), Paused = blue ('info'), Waiting = magenta ('accent'),
 * Failed/Error/Stale = red ('error'), Done/Success = green ('ok').
 */
export function statusToneForState(state: string): WorkflowStatusTone {
  switch (state) {
    case 'waiting':
      return 'accent';
    case 'failed':
    case 'error':
    case 'stale':
      return 'error';
    case 'paused':
    case 'pause_requested':
      return 'info';
    case 'running':
    case 'resumed':
    case 'resume_requested':
    case 'starting':
      return 'running';
    case 'completed':
    case 'success':
    case 'done':
      return 'ok';
    default:
      return 'neutral';
  }
}

/** Single semantic status-to-dot tone map shared across Web and Native. */
export function dotToneForState(state: string): WorkflowDotTone {
  switch (state) {
    case 'waiting':
      return 'magenta';
    case 'failed':
    case 'error':
    case 'stale':
      return 'red';
    case 'paused':
    case 'pause_requested':
      return 'blue';
    case 'running':
    case 'resumed':
    case 'resume_requested':
    case 'starting':
      return 'yellow';
    case 'completed':
    case 'success':
    case 'done':
      return 'green';
    case 'skipped':
      return 'muted';
    default:
      return 'neutral';
  }
}

export function runStatusTone(run: WorkflowRunView): WorkflowStatusTone {
  return statusToneForState(runState(run));
}

export function runDotTone(run: WorkflowRunView): WorkflowDotTone {
  return dotToneForState(runState(run));
}

function workflowBaseName(path: string | undefined): string {
  if (!path) return '';
  const name = path.split('/').pop() ?? path;
  return name.replace(/\.(ya?ml)$/i, '') || path;
}

/**
 * Human-readable subtitle for run headers (Web/Native dock and fleet cards):
 * active job/step position, failed step location, Starting, or friendly workflow name
 * instead of raw `.po/workflows/...yaml` paths.
 */
export function runHeaderSubtitle(
  run: WorkflowRunView,
  t: (key: string, english: string, vars?: Readonly<Record<string, string | number>>) => string = (
    _key,
    english,
    vars,
  ) => english.replace(/\{(\w+)\}/g, (match, key: string) => String(vars?.[key] ?? match)),
): string {
  const progress =
    run.jobProgress !== undefined
      ? t('workflow.ui.jobProgress', '{settled}/{total} jobs', {
          settled: run.jobProgress.settled,
          total: run.jobProgress.total,
        })
      : undefined;
  const where = [run.position?.job, run.position?.step].filter(Boolean).join(' › ');
  if (where) return progress ? `${progress} · ${where}` : where;
  if (run.stage === 'error' && !run.waiting && !run.stoppedByUser) {
    for (const job of run.jobs) {
      const failedStep = job.steps.find((step) => step.status === 'failed');
      if (failedStep) {
        const failedLabel = t('workflow.ui.failedAt', 'Failed at {where}', {
          where: `${job.name} › ${failedStep.name}`,
        });
        return progress ? `${progress} · ${failedLabel}` : failedLabel;
      }
    }
    if (run.failedJob) {
      const failedLabel = t('workflow.ui.failedAt', 'Failed at {where}', { where: run.failedJob });
      return progress ? `${progress} · ${failedLabel}` : failedLabel;
    }
  }
  if (run.stage === 'running') {
    const starting = t('workflow.extra.starting', 'Starting');
    return progress ? `${progress} · ${starting}` : starting;
  }
  const fallback = run.workflowName ?? workflowBaseName(run.workflowPath);
  return progress ? `${progress} · ${fallback}` : fallback;
}

export function runState(run: WorkflowRunView): string {
  if (run.stage === 'running') {
    if (run.stale === true) return 'stale';
    if (run.stopping === true) return 'stopping';
    if (run.executionState === 'pause_requested') return 'pause_requested';
    if (run.executionState === 'paused') return 'paused';
    if (run.executionState === 'resume_requested') return 'resume_requested';
    return 'running';
  }
  if (run.waiting) return 'waiting';
  if (run.wakeBlocked === true) return 'failed';
  if (run.stoppedByUser === true) return 'stopped';
  if (run.stage === 'error') return 'failed';
  return run.outcome ?? run.stage;
}

/** The steps moving right now, across every job, so a parallel group reads as one list. */
export function activeSteps(run: WorkflowRunView): { job: string; step: WorkflowJobView['steps'][number] }[] {
  return run.jobs.flatMap((job) =>
    job.steps.filter((step) => ACTIVE_STATES.has(step.status)).map((step) => ({ job: job.name, step })),
  );
}

/** The statuses the picker filters by, in the order its status row lists them. */
export const RUN_FILTERS = ['all', 'waiting', 'running', 'paused', 'failed', 'done'] as const;
export type RunFilter = (typeof RUN_FILTERS)[number];

export function runFilterOf(run: WorkflowRunView): Exclude<RunFilter, 'all'> {
  if (run.waiting) return 'waiting';
  if (run.stage === 'error' || run.outcome === 'failed') return 'failed';
  if (run.executionState === 'paused' || run.executionState === 'pause_requested') return 'paused';
  if (run.stage === 'running') return 'running';
  return 'done';
}

export function runPriority(run: WorkflowRunView): number {
  if (attentionFor(run) !== undefined) return 0;
  if (run.stage === 'running') return 1;
  return 2;
}

export function runSearchText(run: WorkflowRunView): string {
  return [
    run.displayName,
    run.workflowName,
    run.stage,
    run.outcome,
    run.executionState,
    run.position?.job,
    run.position?.step,
  ]
    .filter((part): part is string => typeof part === 'string')
    .join(' ')
    .toLowerCase();
}

/** True while a run is running or parked on an approval, so it can be stopped. A run whose process died cannot. */
export function isLive(run: WorkflowRunView): boolean {
  return (run.stage === 'running' && run.stale !== true) || run.waiting === true;
}

/** True while a run is actively executing in the background (not stale, waiting for approval, or paused). */
export function isRunningInBackground(run: WorkflowRunView): boolean {
  return (
    run.stage === 'running' &&
    run.stale !== true &&
    run.waiting !== true &&
    (run.executionState === undefined || run.executionState === 'running')
  );
}

/** The step session holding a pending approval request, if this run is waiting on a session step. */
export function waitingStepSessionId(run: WorkflowRunView): string | undefined {
  if (!run.waiting) return undefined;
  const active = activeSteps(run).find(({ step }) => step.ref?.kind === 'session');
  if (active?.step.ref?.kind === 'session') return active.step.ref.id;
  if (run.position) {
    const posStep = run.jobs
      .find((job) => job.name === run.position?.job)
      ?.steps.find((step) => step.name === run.position?.step);
    if (posStep?.ref?.kind === 'session') return posStep.ref.id;
  }
  for (const job of run.jobs) {
    for (const step of job.steps) {
      if (step.ref?.kind === 'session' && (ACTIVE_STATES.has(step.status) || step.status === 'failed')) {
        return step.ref.id;
      }
    }
  }
  return undefined;
}

/** The first failed step in a run, if any, so banners can offer direct step inspection. */
export function failedStepLocation(run: WorkflowRunView): { job: string; step: string } | undefined {
  for (const job of run.jobs) {
    const failedStep = job.steps.find((step) => step.status === 'failed');
    if (failedStep) return { job: job.name, step: failedStep.name };
  }
  return undefined;
}

/** A run worth recovering: it is in error stage or its running process is gone; a parked run resumes by itself. */
export function canRecover(run: WorkflowRunView): boolean {
  if (run.waiting) return false;
  return run.stage === 'error' || (run.stage === 'running' && run.stale === true);
}

/** Missing or offline owners must not redirect a prompt to the current session. */
export function recoverTargetSession(run: WorkflowRunView) {
  return run.ownerLive === false ? undefined : run.ownerSessionId;
}

/**
 * What the cockpit asks the agent when the person picks recover. Recovery takes
 * judgement (a transient cause recovers, a broken workflow does not), so it goes
 * through the agent rather than straight to the engine.
 */
export function recoverPrompt(run: WorkflowRunView): string {
  const args = {
    runKey: run.runKey,
    workspace: run.workspace,
    ...(run.runId !== undefined ? { expectedRunId: run.runId } : {}),
  };
  const codemode = `workflow.recover(${JSON.stringify(args)})`;
  const toolCall = `workflow_tools ${JSON.stringify({ action: 'recover', ...args })}`;
  return `Recover the workflow run "${run.displayName}" (${run.runKey}). Check why it stopped first; if the cause is transient or fixed, call ${codemode} (or ${toolCall} without code mode), otherwise tell me what needs fixing.`;
}

/** Person-facing labels only. Keep raw states for filtering and protocol data. */
export function workflowStateLabel(t: (key: string, english: string) => string, state: string): string {
  switch (state) {
    case 'pending':
      return t('workflow.ui.state.pending', 'Pending');
    case 'running':
      return t('workflow.ui.state.running', 'Running');
    case 'resumed':
      return t('workflow.ui.state.resumed', 'Resumed');
    case 'completed':
      return t('workflow.ui.state.completed', 'Completed');
    case 'failed':
      return t('workflow.ui.state.failed', 'Failed');
    case 'skipped':
      return t('workflow.ui.state.skipped', 'Skipped');
    case 'pause_requested':
      return t('workflow.ui.state.pause_requested', 'Pausing...');
    case 'paused':
      return t('workflow.ui.state.paused', 'Paused');
    case 'resume_requested':
      return t('workflow.ui.state.resume_requested', 'Resuming...');
    case 'stopping':
      return t('workflow.ui.state.stopping', 'Stopping...');
    case 'waiting':
      return t('workflow.ui.state.waiting', 'Waiting');
    case 'success':
      return t('workflow.ui.state.success', 'Success');
    case 'error':
      return t('workflow.ui.state.error', 'Error');
    case 'interrupted':
      return t('workflow.ui.state.interrupted', 'Interrupted');
    case 'stopped':
      return t('workflow.ui.state.stopped', 'Stopped by user');
    case 'done':
      return t('workflow.ui.state.done', 'Done');
    case 'all':
      return t('workflow.ui.state.all', 'All');
    case 'starting':
      return t('workflow.ui.state.starting', 'Starting');
    case 'stale':
      return t('workflow.ui.state.stale', 'Stale');
    case 'finished':
      return t('workflow.ui.state.finished', 'Finished');
    default:
      return state;
  }
}
