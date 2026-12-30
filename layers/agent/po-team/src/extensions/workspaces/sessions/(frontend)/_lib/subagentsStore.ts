import {
  sessionApiPath,
  type ApiTransport,
  t,
  formatCollisionAwareShortIds,
  type ChildStopOutcome,
  defineSessionStore,
} from '@agimon-ai/po-core/web';

import { Refusal } from '../../../../../dataTypes/controlErrors';
import {
  SUBAGENT_RUNS_TYPE,
  type ChildRunSummary,
  type RunPage,
  type SubagentRun,
  type SubagentRunControlAction,
} from '../../../../../types/webSubagents';
import { steerLive, steerRun, stopRun } from './catalog';
import { runFormatter, makeControls } from './control';

const TERMINAL_STATES: ReadonlySet<SubagentRun['state']> = new Set(['done', 'failed', 'stopped']);

export function isTerminalRun(run: SubagentRun): boolean {
  return TERMINAL_STATES.has(run.state);
}

/** One session's record: the fleet the hub last reported plus what this page did with it. */
export interface SubagentsSession {
  /** False until the hub's first report, so an empty fleet is not shown before it is known. */
  loaded: boolean;
  next?: number;
  /** The fleet the hub last reported; presented order preserved. */
  runs: SubagentRun[];
  /** Finished runs the reader cleared from the grid; they stay on disk and in the hub's feed. */
  dismissed: string[];
  /** Runs a stop was asked for and that have not yet reported a final state. */
  stopRequested: string[];
  uncertain?: string[];
  /** The run whose detail sheet the subagents tab shows. */
  openRunId: string | undefined;
  /** The run id a launch returned, waiting to arrive in the feed so the tab can open it once. */
  pendingLaunchRunId: string | undefined;
  /** The run a launch produced, for the tab to open once and forget. */
  autoOpenRunId: string | undefined;
}

export const subagents = defineSessionStore<SubagentsSession>({
  loaded: false,
  runs: [],
  dismissed: [],
  stopRequested: [],
  openRunId: undefined,
  pendingLaunchRunId: undefined,
  autoOpenRunId: undefined,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function loadAgentPreview(
  sessionId: string,
  transport: ApiTransport,
  signal: AbortSignal,
  live = false,
): Promise<ChildRunSummary[] | undefined> {
  if (signal.aborted || (!live && select(sessionId).loaded)) return;
  if (!Object.hasOwn(subagents.store.state, sessionId)) subagents.update(sessionId, (state) => ({ ...state }));
  const initial = select(sessionId);
  try {
    const response = await transport(
      sessionApiPath(sessionId) + (live ? '/plugins/team/runs' : '/plugins/team/runs?preview=1'),
      {
        method: 'GET',
        signal: signal as RequestInit['signal'],
      },
    );
    if (signal.aborted || !Object.hasOwn(subagents.store.state, sessionId)) return;
    if (response.status === 401 || response.status === 403) {
      subagents.drop(sessionId);
      return [];
    }
    if (!response.ok) return;
    const page: unknown = await response.json();
    if (signal.aborted || !Object.hasOwn(subagents.store.state, sessionId)) return;
    if (live) {
      if (select(sessionId) !== initial) return loadAgentPreview(sessionId, transport, signal, true);
      const payload = subagentRunsChannel.parse(page);
      if (payload !== null) subagentRunsChannel.apply(sessionId, payload);
      return;
    }
    if (
      select(sessionId) !== initial ||
      !isRecord(page) ||
      !Array.isArray(page.childRunSummaries) ||
      page.childRunSummaries.length > 10
    )
      return;
    const rows: ChildRunSummary[] = [];
    for (const row of page.childRunSummaries) {
      if (!isRecord(row)) return;
      const { runId, agent, state } = row;
      if (
        typeof runId !== 'string' ||
        (agent !== undefined && typeof agent !== 'string') ||
        (state !== undefined && state !== 'completed' && state !== 'failed' && state !== 'stopped')
      )
        return;
      rows.push({ runId, agent, state });
    }
    return rows;
  } catch {
    // Never fall back to a live session request.
    return;
  }
}

function without(list: readonly string[], runId: string): string[] {
  return list.filter((id) => id !== runId);
}

/** The full Subagents tab's runs minus the ones the reader dismissed, live runs first (stable sort keeps presented order within each group). */
export function visibleRuns(session: SubagentsSession): SubagentRun[] {
  return session.runs
    .filter((run) => !session.dismissed.includes(run.runId))
    .sort((a, b) => Number(isTerminalRun(a)) - Number(isTerminalRun(b)));
}

/** Only runs that can still be doing work belong in the activity group. */
export function activityRuns(session: SubagentsSession): SubagentRun[] {
  return visibleRuns(session).filter((run) => run.state === 'queued' || run.state === 'running');
}

function select(sessionId: string) {
  return subagents.select(subagents.store.state, sessionId);
}
export const formatRunDisplay = runFormatter(formatCollisionAwareShortIds);
export const exactRunControl = makeControls(
  t,
  select,
  steerLive,
  stopWithOutcome,
  (run, runs) => formatRunDisplay(run, runs).label,
);
async function stopWithOutcome(sessionId: string, runId: string): Promise<ChildStopOutcome> {
  const current = select(sessionId);
  const run = current.runs.find((r) => r.runId === runId);
  if (run && isTerminalRun(run)) return { status: 'observedTerminal' };
  const notice = t('team.ui.control.stopUnknown', 'Stop is unconfirmed. Check the run status.');
  if (current.stopRequested.includes(runId))
    return current.uncertain?.includes(runId) ? { status: 'uncertain', notice } : { status: 'submitted' };
  if (!run) return { status: 'refused', error: t('team.ui.control.refused', 'Stop was not submitted.') };
  subagents.update(sessionId, (state) => ({ ...state, stopRequested: [...state.stopRequested, runId] }));
  try {
    const requestId = await stopRun(sessionId, runId);
    return select(sessionId).stopRequested.includes(runId)
      ? { status: 'submitted', requestId }
      : { status: 'observedTerminal' };
  } catch (error) {
    if (!select(sessionId).stopRequested.includes(runId)) return { status: 'observedTerminal' };
    if (error instanceof Refusal) {
      subagents.update(sessionId, (state) => ({ ...state, stopRequested: without(state.stopRequested, runId) }));
      return { status: 'refused', error: error.message };
    }
    subagents.update(sessionId, (state) => ({ ...state, uncertain: [...(state.uncertain ?? []), runId] }));
    return { status: 'uncertain', notice };
  }
}
export async function requestRunStop(sessionId: string, runId: string): Promise<void> {
  const result = await stopWithOutcome(sessionId, runId);
  if (result.status === 'refused') throw new Error(result.error);
  if (result.status === 'uncertain') throw new Error(result.notice);
}

/** Hides a finished run from this page; nothing is deleted. */
export function dismissRun(sessionId: string, runId: string): void {
  subagents.update(sessionId, (current) => ({
    ...current,
    dismissed: [...without(current.dismissed, runId), runId],
    openRunId: current.openRunId === runId ? undefined : current.openRunId,
  }));
}

/** Remember the run id a launch returned: open immediately if already present, otherwise promote on arrival. */
export function expectLaunchRun(sessionId: string, runId: string): void {
  subagents.update(sessionId, (current) => {
    const present = current.runs.some((run) => run.runId === runId);
    return {
      ...current,
      pendingLaunchRunId: present ? undefined : runId,
      autoOpenRunId: present ? runId : current.autoOpenRunId,
    };
  });
}

export function clearAutoOpen(sessionId: string): void {
  subagents.update(sessionId, (current) => ({ ...current, autoOpenRunId: undefined }));
}

export function openRun(sessionId: string, runId: string | undefined): void {
  subagents.update(sessionId, (current) => ({ ...current, openRunId: runId }));
}

export type SubagentRunsPayload = RunPage;

export function appendRuns(sessionId: string, page: RunPage, offset: number): void {
  subagents.update(sessionId, (current) => {
    if (current.next !== offset) return current;
    const known = new Set(current.runs.map((run) => run.runId));
    return {
      ...current,
      runs: [...current.runs, ...page.runs.filter((run) => !known.has(run.runId))],
      next: page.next,
    };
  });
}

/** The plugin's session data channel: 'subagent_runs' payloads into the store. */
export const subagentRunsChannel = subagents.channel<SubagentRunsPayload>({
  channel: SUBAGENT_RUNS_TYPE,
  parse(input) {
    if (!isRecord(input) || !Array.isArray(input.runs)) return null;
    return {
      runs: input.runs.filter(isRecord) as unknown as SubagentRun[],
      ...(typeof input.next === 'number' ? { next: input.next } : {}),
    };
  },
  reduce(current, { runs, next }) {
    if (next !== undefined) {
      const ids = new Set(runs.map((run) => run.runId));
      const older = current.runs.filter((run) => isTerminalRun(run) && !ids.has(run.runId));
      if (older.length) {
        runs = [...runs, ...older];
        next = current.next === undefined ? next : Math.max(next, current.next);
      }
    }
    const present = new Map(runs.map((run) => [run.runId, run]));
    // A stop request is spent once the run reports a final state; a dismissal is forgotten once the run is gone from the feed.
    const stopRequested = current.stopRequested.filter((runId) => {
      const run = present.get(runId);
      return run === undefined || !isTerminalRun(run);
    });
    const dismissed = current.dismissed.filter((runId) => present.has(runId));
    // Promote the launched run as soon as it arrives in the feed.
    const arrived =
      current.pendingLaunchRunId !== undefined && present.has(current.pendingLaunchRunId)
        ? current.pendingLaunchRunId
        : undefined;
    return {
      ...current,
      loaded: true,
      next,
      runs,
      stopRequested,
      uncertain: current.uncertain?.filter((id) => stopRequested.includes(id)),
      dismissed,
      pendingLaunchRunId: arrived === undefined ? current.pendingLaunchRunId : undefined,
      autoOpenRunId: arrived === undefined ? current.autoOpenRunId : arrived,
    };
  },
});

/** The session's live run with this identity, if the feed lists one. */
function liveRunByIdentity(sessionId: string, identity: string): SubagentRun | undefined {
  const run = subagents.select(subagents.store.state, sessionId).runs.find((r) => r.identity === identity);
  return run && !isTerminalRun(run) ? run : undefined;
}

/** Lets another plugin, such as the task list, steer or stop a run it only knows by identity. */
export const subagentRunControlAction: SubagentRunControlAction = {
  version: 1,
  async steer({ sessionId, identity, message }) {
    const run = liveRunByIdentity(sessionId, identity);
    return run ? steerRun(sessionId, run.runId, message) : undefined;
  },
  async stop({ sessionId, identity }) {
    const run = liveRunByIdentity(sessionId, identity);
    if (!run) return false;
    await requestRunStop(sessionId, run.runId);
    return true;
  },
};
