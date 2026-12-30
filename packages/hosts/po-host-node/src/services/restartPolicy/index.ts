/** Exit code the server uses for a deliberate recycle; a crash exits with anything else. */
export const RECYCLE_EXIT_CODE = 75;
/** Delay before restart attempt n (0-based), capped at the last entry. */
const RESTART_BACKOFF_MS = [250, 1_000, 4_000, 15_000];
/** More unplanned exits than this inside the window is a crash loop; stop restarting. */
const CRASH_LOOP_LIMIT = 5;
const CRASH_LOOP_WINDOW_MS = 2 * 60_000;
/** More deliberate exit-75 recycles than this inside the window is a recycle loop; stop restarting. */
export const DEFAULT_RECYCLE_LOOP_LIMIT = 5;
export const DEFAULT_RECYCLE_LOOP_WINDOW_MS = 60_000;
const DEFAULT_RECYCLE_BACKOFF_MS = [0];

export interface RestartPolicy {
  backoffMs: readonly number[];
  crashLoopLimit: number;
  crashLoopWindowMs: number;
  /** Separate rate-limit ceiling for pathological exit-75 recycle loops. */
  recycleLoopLimit?: number;
  /** Sliding window (ms) for counting exit-75 recycles. */
  recycleLoopWindowMs?: number;
  /** Delay before recycle restart attempt n (0-based), capped at the last entry. */
  recycleBackoffMs?: readonly number[];
}

export const DEFAULT_RESTART_POLICY: RestartPolicy = {
  backoffMs: RESTART_BACKOFF_MS,
  crashLoopLimit: CRASH_LOOP_LIMIT,
  crashLoopWindowMs: CRASH_LOOP_WINDOW_MS,
  recycleLoopLimit: DEFAULT_RECYCLE_LOOP_LIMIT,
  recycleLoopWindowMs: DEFAULT_RECYCLE_LOOP_WINDOW_MS,
  recycleBackoffMs: DEFAULT_RECYCLE_BACKOFF_MS,
};

export interface SupervisedRestartState {
  crashes: number[];
  recycles: number[];
}

export type SupervisedRestartDecision =
  | {
      stop: false;
      kind: 'recycle' | 'crash';
      delayMs: number;
      crashes: number[];
      recycles: number[];
    }
  | {
      stop: true;
      reason: 'crash-loop' | 'recycle-loop';
      crashes: number[];
      recycles: number[];
    };

/**
 * Decides whether a supervised child that just exited is restarted, and after how long.
 *
 * A recycle (exit 75) restarts at once and does not count toward the crash loop: the server
 * chose to restart at idle. Any other exit counts; too many inside the window stops restarting.
 */
export function nextRestart(
  exitCode: number | null,
  crashes: number[],
  now: number,
  policy: RestartPolicy = DEFAULT_RESTART_POLICY,
): { delayMs: number; crashes: number[] } | undefined {
  if (exitCode === RECYCLE_EXIT_CODE) return { delayMs: 0, crashes };
  const recent = [...crashes.filter((at) => now - at < policy.crashLoopWindowMs), now];
  if (recent.length > policy.crashLoopLimit) return undefined;
  const index = Math.min(recent.length - 1, policy.backoffMs.length - 1);
  return { delayMs: policy.backoffMs[index] ?? 0, crashes: recent };
}

/**
 * Evaluates restart eligibility while rate-limiting pathological exit-75 recycle loops
 * separately from the unplanned crash budget.
 */
export function nextSupervisedRestart(
  exitCode: number | null,
  state: SupervisedRestartState,
  now: number,
  policy: RestartPolicy = DEFAULT_RESTART_POLICY,
): SupervisedRestartDecision {
  const recycleWindowMs = policy.recycleLoopWindowMs ?? DEFAULT_RECYCLE_LOOP_WINDOW_MS;
  const recycleLimit = policy.recycleLoopLimit ?? DEFAULT_RECYCLE_LOOP_LIMIT;
  const recycleBackoff = policy.recycleBackoffMs ?? DEFAULT_RECYCLE_BACKOFF_MS;
  const retainedRecycles = state.recycles.filter((at) => now - at < recycleWindowMs);
  const retainedCrashes = state.crashes.filter((at) => now - at < policy.crashLoopWindowMs);

  if (exitCode === RECYCLE_EXIT_CODE) {
    const recycles = [...retainedRecycles, now];
    if (recycles.length > recycleLimit) {
      return { stop: true, reason: 'recycle-loop', crashes: retainedCrashes, recycles };
    }
    const index = Math.min(recycles.length - 1, recycleBackoff.length - 1);
    return {
      stop: false,
      kind: 'recycle',
      delayMs: recycleBackoff[index] ?? 0,
      crashes: retainedCrashes,
      recycles,
    };
  }

  const decision = nextRestart(exitCode, retainedCrashes, now, policy);
  if (decision === undefined) {
    return {
      stop: true,
      reason: 'crash-loop',
      crashes: [...retainedCrashes, now],
      recycles: retainedRecycles,
    };
  }
  return {
    stop: false,
    kind: 'crash',
    delayMs: decision.delayMs,
    crashes: decision.crashes,
    recycles: retainedRecycles,
  };
}
