import { defineSessionStore, type SessionFrameSender } from '@agimon-ai/po-core/native';

import { RUNNER_RUNS_TYPE } from '../../../../../constants/webRunners';
import {
  type QueuedSequenceView,
  type RunnerRunView,
  type RunnerStartFailureView,
  type RunnerStopFailureView,
} from '../../../../../types/webRunners';
import { runnerBadge } from './format';
import { type RunnerLaunchRequest, runnerLaunchLine } from './launchLine';
import { parseQueuedSequences } from './queuedSequences';
/** The runtime's slash verb that stops one runner headlessly. */
const STOP_COMMAND = '/runners stop';

/** One session's record: the hub's last report plus what this page asked for. */
export interface RunnersSession extends RunnerRunsPayload {
  /** Runners a stop was asked for and that have not yet reported an exit. */
  stopRequested: string[];
  /** Set once the hub has reported this session; until then an empty list means not yet known. */
  loaded?: true;
  /** Finished runs dismissed on this page. Their records and logs stay. */
  dismissed?: string[];
  /** Most recent Activity-originated failure dismissal, eligible for inline Undo. */
  lastDismissed?: { readonly ids: readonly string[] };
  /** Last run selected inside RunnersPanel so navigating away and back restores it. */
  selectedRunId?: string;
  /** One-shot nonce requesting RunnersPanel to expand and focus its Failed group. */
  panelFocusFailedNonce?: number;
}

export const runners = defineSessionStore<RunnersSession>({ runs: [], stopRequested: [] });

/** How long a failed runner stays in the activity card after it exits. */
const FAILED_VISIBLE_MS = 600_000;

/** Short commands stay out of the activity card, but remain in the runner feed. */
function isRunnerRunningVisible(run: RunnerRunView, now: number): boolean {
  return run.state === 'running' && now - Date.parse(run.startedAt) > 3_000;
}

/** A failure the card keeps showing, so a crash is not gone before anyone looks. */
export function isRunnerRecentFailure(run: RunnerRunView, now = Date.now()): boolean {
  return (
    run.state !== 'running' &&
    run.exit !== undefined &&
    runnerBadge(run).tone === 'error' &&
    now - Date.parse(run.exit.finishedAt) < FAILED_VISIBLE_MS
  );
}

/** What the activity card lists: runners up for more than three seconds, and failures from the last ten minutes. */
export function isRunnerActivityVisible(run: RunnerRunView, now = Date.now()): boolean {
  return isRunnerRunningVisible(run, now) || isRunnerRecentFailure(run, now);
}

/** The runs the activity card lists for one session, without the failures dismissed from it. */
export function runnerActivityRuns(session: RunnersSession, now = Date.now()): RunnerRunView[] {
  return session.runs.filter((run) => isRunnerActivityVisible(run, now) && !session.dismissed?.includes(run.id));
}

const finishedTimeOf = (run: RunnerRunView): number => Date.parse(run.exit?.finishedAt ?? run.startedAt) || 0;

/** Activity runs split into visible live runs and newest-first recent failures. */
export function runnerActivityGroups(
  session: RunnersSession,
  now = Date.now(),
): { running: RunnerRunView[]; failed: RunnerRunView[] } {
  const dismissed = session.dismissed;
  const running: RunnerRunView[] = [];
  const failed: RunnerRunView[] = [];
  for (const run of session.runs) {
    if (dismissed?.includes(run.id)) continue;
    if (isRunnerRunningVisible(run, now)) running.push(run);
    else if (isRunnerRecentFailure(run, now)) failed.push(run);
  }
  failed.sort((a, b) => finishedTimeOf(b) - finishedTimeOf(a));
  return { running, failed };
}

/** Failure ids from the last Activity dismissal that are still dismissed and within the recent failure window. */
export function eligibleUndoIds(session: RunnersSession, now = Date.now()): string[] {
  const ids = session.lastDismissed?.ids;
  if (!ids || ids.length === 0) return [];
  const dismissed = session.dismissed;
  if (!dismissed || dismissed.length === 0) return [];
  return ids.filter((id) => {
    if (!dismissed.includes(id)) return false;
    const run = session.runs.find((entry) => entry.id === id);
    return run !== undefined && isRunnerRecentFailure(run, now);
  });
}

/** Hides a finished run from the activity card and the runners list. Panel-scoped: never populates Activity Undo. */
export function dismissRunnerFailure(sessionId: string, id: string): void {
  runners.update(sessionId, (current) => ({
    ...current,
    dismissed: [...(current.dismissed ?? []).filter((known) => known !== id), id],
  }));
}

/** Hides one or more failed runs from Activity and records them for inline Activity Undo. */
export function dismissActivityFailures(sessionId: string, ids: readonly string[]): void {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  const hidden = new Set(unique);
  runners.update(sessionId, (current) => ({
    ...current,
    dismissed: [...(current.dismissed ?? []).filter((known) => !hidden.has(known)), ...unique],
    lastDismissed: { ids: unique },
  }));
}

/** Restores only the still-eligible failures from the most recent Activity dismissal and clears Undo state. */
export function undoActivityDismiss(sessionId: string, now = Date.now()): void {
  runners.update(sessionId, (current) => {
    const eligible = new Set(eligibleUndoIds(current, now));
    return {
      ...current,
      dismissed: (current.dismissed ?? []).filter((id) => !eligible.has(id)),
      lastDismissed: undefined,
    };
  });
}

/** Restores every dismissed runner in the session and clears any pending Activity Undo state. */
export function restoreDismissedRunners(sessionId: string): void {
  runners.update(sessionId, (current) => ({
    ...current,
    dismissed: [],
    lastDismissed: undefined,
  }));
}

/** Persists the active runner selection for RunnersPanel across transient tab switches. */
export function selectPanelRunner(sessionId: string, runId: string | undefined): void {
  runners.update(sessionId, (current) => ({
    ...current,
    selectedRunId: runId,
  }));
}

/** Requests RunnersPanel to expand and focus its Failed group on its next mount or update. */
export function requestPanelFocusFailed(sessionId: string): void {
  runners.update(sessionId, (current) => ({
    ...current,
    panelFocusFailedNonce: (current.panelFocusFailedNonce ?? 0) + 1,
  }));
}

/** Consumes a one-shot Failed focus request once handled by RunnersPanel. */
export function consumePanelFocusFailed(sessionId: string, nonce: number): void {
  runners.update(sessionId, (current) =>
    current.panelFocusFailedNonce === nonce ? { ...current, panelFocusFailedNonce: undefined } : current,
  );
}
/** The runner channel keeps the dock's busy state aligned with its rendered run list. */
export const runnerActivitySource = {
  subscribe(this: void, listener: () => void) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      const now = Date.now();
      let deadline = Infinity;
      for (const session of Object.values(runners.store.state)) {
        if (!session) continue;
        for (const run of session.runs) {
          // The next change in what the card lists: a run passing three seconds, or a visible/undo failure ageing out.
          let changeAt = Infinity;
          if (run.state === 'running') {
            changeAt = Date.parse(run.startedAt) + 3_001;
          } else if (
            isRunnerRecentFailure(run, now) &&
            (!session.dismissed?.includes(run.id) || (session.lastDismissed?.ids.includes(run.id) ?? false))
          ) {
            changeAt = Date.parse(run.exit!.finishedAt) + FAILED_VISIBLE_MS;
          }
          if (changeAt > now) deadline = Math.min(deadline, changeAt);
        }
      }
      if (Number.isFinite(deadline))
        timer = setTimeout(
          () => {
            listener();
            schedule();
          },
          Math.min(deadline - now, 2_147_483_647),
        );
    };
    const subscription = runners.store.subscribe(() => {
      listener();
      schedule();
    });
    schedule();
    return () => {
      subscription.unsubscribe();
      clearTimeout(timer);
    };
  },
  isActive(sessionId: string | null) {
    // Queued work is active immediately; only running processes have a visibility delay.
    const session = runners.select(runners.store.state, sessionId);
    return (
      session.scriptsActive === true ||
      Boolean(session.queuedSequences?.length) ||
      session.runs.some((run) => isRunnerRunningVisible(run, Date.now()))
    );
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Asks the runtime to stop a runner through the same slash command the TUI's
 * Runner Space uses. The request is remembered until the runner's record
 * reports an exit; the runtime, not this click, decides when that is.
 */
export function requestRunnerStop(send: SessionFrameSender, sessionId: string, id: string): void {
  if (runners.select(runners.store.state, sessionId).stopRequested.includes(id)) return;
  runners.update(sessionId, (current) => ({
    ...current,
    stopRequested: [...current.stopRequested, id],
  }));
  send(sessionId, { type: 'prompt', message: `${STOP_COMMAND} ${id}` });
}

/**
 * Asks the runtime to stop every running runner in one `/runners stop --all`
 * request. Each listed run is remembered as stopping, as a single Stop would be.
 */
export function requestRunnerStopAll(send: SessionFrameSender, sessionId: string, ids: readonly string[]): void {
  send(sessionId, { type: 'prompt', message: `${STOP_COMMAND} --all` });
  runners.update(sessionId, (current) => ({
    ...current,
    stopRequested: [...current.stopRequested.filter((known) => !ids.includes(known)), ...ids],
  }));
}

/**
 * Asks the runtime to start a runner, through the same prompt frame the stop
 * request uses and the same way agents and workflows launch their own work.
 *
 * Nothing is recorded as pending here. The runtime names the run, and it
 * arrives in the feed on its own; guessing at an id before it exists would
 * only have to be reconciled later.
 */
export function requestRunnerStart(send: SessionFrameSender, sessionId: string, request: RunnerLaunchRequest): void {
  send(sessionId, { type: 'prompt', message: runnerLaunchLine(request) });
}

export interface RunnerRunsPayload {
  /** The runners the hub last reported; presented order preserved. */
  runs: RunnerRunView[];
  queuedSequences?: QueuedSequenceView[];
  scriptsActive?: true;
  scriptsPresent?: true;
  /** Where a runner starts when no folder is given. */
  sessionDirectory?: string;
  /** The last start that did not happen. */
  startFailure?: RunnerStartFailureView;
  /** The last Stop that did not take. */
  stopFailure?: RunnerStopFailureView;
}

/** The plugin's session data channel: 'runner_runs' payloads into the store. */
export const runnerRunsChannel = runners.channel<RunnerRunsPayload>({
  channel: RUNNER_RUNS_TYPE,
  parse(input) {
    if (!isRecord(input) || !Array.isArray(input.runs)) return null;
    const failure = input.startFailure;
    const stopFailure = input.stopFailure;
    const queuedSequences = parseQueuedSequences(input.queuedSequences);
    return {
      runs: input.runs.filter(isRecord) as unknown as RunnerRunView[],
      ...(queuedSequences.length ? { queuedSequences } : {}),
      ...(input.scriptsActive === true ? { scriptsActive: true } : {}),
      ...(input.scriptsPresent === true ? { scriptsPresent: true } : {}),
      ...(typeof input.sessionDirectory === 'string' ? { sessionDirectory: input.sessionDirectory } : {}),
      ...(isRecord(failure) && typeof failure.id === 'string' && typeof failure.message === 'string'
        ? {
            startFailure: {
              id: failure.id,
              message: failure.message,
              ...(failure.code === 'folder_missing' || failure.code === 'start_failed' ? { code: failure.code } : {}),
            },
          }
        : {}),
      ...(isRecord(stopFailure) &&
      typeof stopFailure.id === 'string' &&
      typeof stopFailure.runId === 'string' &&
      typeof stopFailure.message === 'string'
        ? { stopFailure: { id: stopFailure.id, runId: stopFailure.runId, message: stopFailure.message } }
        : {}),
    };
  },
  reduce(current, payload) {
    // A stop request is spent once the runner reports an exit or leaves the feed.
    const stillRunning = new Set(payload.runs.filter((run) => run.state === 'running').map((run) => run.id));
    // Only a new failure releases its run's Stop, so an old one republished never undoes a retry.
    const failed = payload.stopFailure?.id === current.stopFailure?.id ? undefined : payload.stopFailure?.runId;
    const knownIds = new Set(payload.runs.map((run) => run.id));
    // A dismissal is spent once its run leaves the feed.
    const dismissed = (current.dismissed ?? []).filter((id) => knownIds.has(id));
    const dismissedSet = new Set(dismissed);
    const prunedLastIds = (current.lastDismissed?.ids ?? []).filter((id) => knownIds.has(id) && dismissedSet.has(id));
    return {
      ...payload,
      loaded: true,
      stopRequested: current.stopRequested.filter((id) => stillRunning.has(id) && id !== failed),
      dismissed,
      ...(prunedLastIds.length > 0 ? { lastDismissed: { ids: prunedLastIds } } : {}),
      ...(current.selectedRunId !== undefined && knownIds.has(current.selectedRunId)
        ? { selectedRunId: current.selectedRunId }
        : {}),
      ...(current.panelFocusFailedNonce !== undefined ? { panelFocusFailedNonce: current.panelFocusFailedNonce } : {}),
    };
  },
});
