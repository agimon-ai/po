import type {
  BackgroundScriptOutcome,
  BackgroundScriptsPayload,
  BackgroundScriptView,
  RecentBackgroundScriptView,
} from '../../../../../types/backgroundScripts';

/** How long to wait for a `stopping: true` acknowledgement on upgraded hosts before offering retry. */
export const STOP_ACK_TIMEOUT_MS = 5_000;

const OUTCOMES = new Set<string>([
  'completed',
  'stopped',
  'failed',
  'timed-out',
  'approval-pending',
  'review-failed',
  'blocked',
]);

/** One session's record: the hub's last report plus the stops this page asked for. */
export interface BackgroundScriptsSession {
  scripts: BackgroundScriptView[];
  recent?: RecentBackgroundScriptView[];
  stopRequested: string[];
  stopRequestedAt?: Readonly<Record<string, number>>;
  stopFailed?: string[];
  supportsStoppingAck?: boolean;
}

export const EMPTY_BACKGROUND_SCRIPTS: BackgroundScriptsSession = {
  scripts: [],
  recent: [],
  stopRequested: [],
  stopRequestedAt: {},
  stopFailed: [],
  supportsStoppingAck: false,
};

function isFiniteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function parseScript(value: unknown): BackgroundScriptView | null {
  if (typeof value !== 'object' || value === null) return null;
  const script = value as Record<string, unknown>;
  if (
    typeof script.id !== 'string' ||
    typeof script.label !== 'string' ||
    typeof script.startedAt !== 'string' ||
    (script.status !== 'running' && script.status !== 'reporting')
  ) {
    return null;
  }
  return {
    id: script.id,
    label: script.label,
    startedAt: script.startedAt,
    status: script.status,
    ...(script.stopping === true ? { stopping: true as const } : {}),
    ...(isFiniteCount(script.callsCount) ? { callsCount: Math.floor(script.callsCount) } : {}),
    ...(typeof script.lastCall === 'string' && script.lastCall.length > 0 ? { lastCall: script.lastCall } : {}),
    ...(typeof script.inspectable === 'boolean' ? { inspectable: script.inspectable } : {}),
  };
}

function parseRecentScript(value: unknown): RecentBackgroundScriptView | null {
  if (typeof value !== 'object' || value === null) return null;
  const entry = value as Record<string, unknown>;
  if (
    typeof entry.id !== 'string' ||
    typeof entry.label !== 'string' ||
    typeof entry.startedAt !== 'string' ||
    typeof entry.endedAt !== 'string' ||
    typeof entry.expiresAt !== 'string' ||
    typeof entry.outcome !== 'string' ||
    !OUTCOMES.has(entry.outcome) ||
    typeof entry.inspectable !== 'boolean'
  ) {
    return null;
  }
  return {
    id: entry.id,
    label: entry.label,
    startedAt: entry.startedAt,
    endedAt: entry.endedAt,
    expiresAt: entry.expiresAt,
    outcome: entry.outcome as BackgroundScriptOutcome,
    ...(isFiniteCount(entry.callsCount) ? { callsCount: Math.floor(entry.callsCount) } : {}),
    ...(typeof entry.lastCall === 'string' && entry.lastCall.length > 0 ? { lastCall: entry.lastCall } : {}),
    inspectable: entry.inspectable,
  };
}

/** Gates the wire: a payload without a script list is dropped, malformed entries are skipped. */
export function parseBackgroundScripts(input: unknown): BackgroundScriptsPayload | null {
  if (typeof input !== 'object' || input === null) return null;
  const record = input as { scripts?: unknown; recent?: unknown };
  if (!Array.isArray(record.scripts)) return null;
  const scripts = record.scripts.flatMap((entry) => {
    const parsed = parseScript(entry);
    return parsed === null ? [] : [parsed];
  });
  if (!Array.isArray(record.recent)) return { scripts };
  const recent = record.recent.flatMap((entry) => {
    const parsed = parseRecentScript(entry);
    return parsed === null ? [] : [parsed];
  });
  return { scripts, recent };
}

/** Returns recent scripts that have not expired at `now`. */
export function activeRecentScripts(
  session: Pick<BackgroundScriptsSession, 'recent'>,
  now = Date.now(),
): RecentBackgroundScriptView[] {
  return (session.recent ?? []).filter((entry) => Date.parse(entry.expiresAt) > now);
}

/**
 * Reconciles a hub payload with local stop requests.
 * `supportsStoppingAck` is derived fresh on every frame from `Array.isArray(payload.recent)`
 * so reconnecting to an older host immediately disables the stopping-ack timeout.
 */
export function reduceBackgroundScripts(
  current: BackgroundScriptsSession,
  payload: BackgroundScriptsPayload,
  now = Date.now(),
): BackgroundScriptsSession {
  const supportsStoppingAck = Array.isArray(payload.recent);
  const runningById = new Map(
    payload.scripts.filter((script) => script.status === 'running').map((script) => [script.id, script]),
  );
  const acked = new Set(
    payload.scripts
      .filter((script) => script.status === 'running' && script.stopping === true)
      .map((script) => script.id),
  );
  const stopRequested = current.stopRequested.filter((id) => runningById.has(id));
  const stopRequestedAt: Record<string, number> = {};
  if (supportsStoppingAck) {
    for (const id of stopRequested) {
      if (acked.has(id)) continue;
      const requestedAt = current.stopRequestedAt?.[id];
      if (requestedAt !== undefined) stopRequestedAt[id] = requestedAt;
    }
  }
  const stopFailed = supportsStoppingAck
    ? (current.stopFailed ?? []).filter((id) => runningById.has(id) && !acked.has(id) && !stopRequested.includes(id))
    : [];
  const recent = (payload.recent ?? []).filter((entry) => Date.parse(entry.expiresAt) > now);
  return {
    scripts: payload.scripts,
    recent,
    stopRequested,
    stopRequestedAt,
    stopFailed,
    supportsStoppingAck,
  };
}

/** Records a stop the page asked for, clearing any earlier retry state for that script. */
export function withStopRequested(
  current: BackgroundScriptsSession,
  id: string,
  now = Date.now(),
): BackgroundScriptsSession {
  return {
    ...current,
    stopRequested: [...current.stopRequested.filter((known) => known !== id), id],
    stopRequestedAt: { ...current.stopRequestedAt, [id]: now },
    stopFailed: (current.stopFailed ?? []).filter((known) => known !== id),
  };
}

/** Advances time-bound local state: prunes expired recent scripts and marks unacknowledged stops for retry. */
export function reconcileBackgroundScriptsAt(
  current: BackgroundScriptsSession,
  now = Date.now(),
): BackgroundScriptsSession {
  const recent = current.recent ?? [];
  const nextRecent = recent.filter((entry) => Date.parse(entry.expiresAt) > now);
  let changed = nextRecent.length !== recent.length;

  let nextStopRequested = current.stopRequested;
  let nextStopRequestedAt = current.stopRequestedAt ?? {};
  let nextStopFailed = current.stopFailed ?? [];

  if (current.supportsStoppingAck) {
    const timedOut: string[] = [];
    for (const [id, at] of Object.entries(nextStopRequestedAt)) {
      if (now - at >= STOP_ACK_TIMEOUT_MS) timedOut.push(id);
    }
    if (timedOut.length > 0) {
      changed = true;
      const timedOutSet = new Set(timedOut);
      const acked = new Set(
        current.scripts
          .filter((script) => script.status === 'running' && script.stopping === true)
          .map((script) => script.id),
      );
      const runningIds = new Set(
        current.scripts.filter((script) => script.status === 'running').map((script) => script.id),
      );
      nextStopRequested = nextStopRequested.filter((id) => !timedOutSet.has(id) || acked.has(id));
      nextStopRequestedAt = Object.fromEntries(
        Object.entries(nextStopRequestedAt).filter(([id]) => !timedOutSet.has(id)),
      );
      const addedFailed = timedOut.filter((id) => runningIds.has(id) && !acked.has(id) && !nextStopFailed.includes(id));
      if (addedFailed.length > 0) nextStopFailed = [...nextStopFailed, ...addedFailed];
    }
  }

  if (!changed) return current;
  return {
    ...current,
    recent: nextRecent,
    stopRequested: nextStopRequested,
    stopRequestedAt: nextStopRequestedAt,
    stopFailed: nextStopFailed,
  };
}

/** Next wall-clock timestamp when time-bound store state changes, or undefined when idle. */
export function nextBackgroundScriptsWakeupAt(session: BackgroundScriptsSession): number | undefined {
  let earliest = Infinity;
  for (const entry of session.recent ?? []) {
    const at = Date.parse(entry.expiresAt);
    if (Number.isFinite(at)) earliest = Math.min(earliest, at);
  }
  if (session.supportsStoppingAck) {
    for (const at of Object.values(session.stopRequestedAt ?? {})) {
      if (Number.isFinite(at)) earliest = Math.min(earliest, at + STOP_ACK_TIMEOUT_MS);
    }
  }
  return Number.isFinite(earliest) ? earliest : undefined;
}

/** UI state of one running script's Stop control. */
export function scriptStopUiState(
  session: BackgroundScriptsSession,
  script: Pick<BackgroundScriptView, 'id' | 'status' | 'stopping'>,
): 'idle' | 'stopping' | 'retry' {
  if (script.status !== 'running') return 'idle';
  if (script.stopping === true) return 'stopping';
  if ((session.stopFailed ?? []).includes(script.id)) return 'retry';
  if (session.stopRequested.includes(script.id)) return 'stopping';
  return 'idle';
}
