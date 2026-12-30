import type { WakeDeadline } from '../wakeDeadlines/type';
import type { WakeLoad, WakeWaitSummary } from './type';

// safety-cap: measurements kept in memory for one host
const MAX_SAMPLES = 500;
/** How far ahead work with its own due time starts over a routine check-in. Waiting longer than this always wins. */
const DUE_WORK_HEAD_START_MS = 15 * 60_000;

function summarize(samples: readonly number[]): WakeWaitSummary | undefined {
  const sorted = samples.toSorted((a, b) => a - b);
  const longestMs = sorted.at(-1);
  const medianMs = sorted[Math.floor((sorted.length - 1) / 2)];
  return longestMs === undefined || medianMs === undefined ? undefined : { count: sorted.length, medianMs, longestMs };
}

function keep(samples: number[], value: number) {
  samples.push(Math.max(0, value));
  if (samples.length > MAX_SAMPLES) samples.shift();
}

/** Remembers when each wake first fell due, so a retry keeps its place, and measures waits and running turns. */
export function createWakeLoad(now: () => number) {
  // One entry per session and slot. A retry keeps its request ID; a new deadline brings a new one.
  const firstDue = new Map<string, { requestId: string; at: number }>();
  const running = new Map<symbol, number>();
  const handled: number[] = [];
  const finished: number[] = [];
  let mostRunning = 0;
  const slotKey = (row: WakeDeadline) => JSON.stringify([row.workspaceId, row.sessionId, row.slot]);
  const dueSince = (row: WakeDeadline) => {
    const known = firstDue.get(slotKey(row));
    return known?.requestId === row.requestId ? Math.min(known.at, row.at) : row.at;
  };
  return {
    /** Notes rows that are due. A row already noted keeps its first due time. */
    due(rows: readonly WakeDeadline[]) {
      for (const row of rows) firstDue.set(slotKey(row), { requestId: row.requestId, at: dueSince(row) });
    },
    /** Lower goes first. It never moves while a wake waits, so everything due later eventually falls behind it. */
    rank: (group: readonly WakeDeadline[]) =>
      Math.min(...group.map((row) => dueSince(row) - (row.slot === 'reminder' ? 0 : DUE_WORK_HEAD_START_MS))),
    /** The wake was handled. `settled` ends when the turn it started finishes. */
    handled(row: WakeDeadline, settled?: Promise<void>) {
      const at = now();
      keep(handled, at - dueSince(row));
      if (firstDue.get(slotKey(row))?.requestId === row.requestId) firstDue.delete(slotKey(row));
      if (!settled) return;
      const turn = Symbol('turn');
      running.set(turn, at);
      mostRunning = Math.max(mostRunning, running.size);
      const finish = () => {
        running.delete(turn);
        keep(finished, now() - at);
      };
      void settled.then(finish, finish);
    },
    /** Forgets wakes that were cancelled or replaced while they waited. `rows` is every stored wake. */
    prune(rows: readonly WakeDeadline[]) {
      const stored = new Map(rows.map((row) => [slotKey(row), row.requestId]));
      for (const [key, entry] of firstDue) if (stored.get(key) !== entry.requestId) firstDue.delete(key);
    },
    /** The wake no longer exists, so it is neither waiting nor handled. */
    dropped(row: WakeDeadline) {
      if (firstDue.get(slotKey(row))?.requestId === row.requestId) firstDue.delete(slotKey(row));
    },
    read(): WakeLoad {
      const at = now();
      const dueToHandled = summarize(handled);
      const deliveredToFinished = summarize(finished);
      const waits = [...firstDue.values()].map((entry) => at - entry.at);
      const turns = [...running.values()].map((startedAt) => at - startedAt);
      return {
        ...(dueToHandled ? { dueToHandled } : {}),
        ...(deliveredToFinished ? { deliveredToFinished } : {}),
        waiting: waits.length,
        ...(waits.length ? { longestWaitingMs: Math.max(...waits) } : {}),
        running: turns.length,
        ...(turns.length ? { longestRunningMs: Math.max(...turns) } : {}),
        mostRunning,
      };
    },
  };
}
