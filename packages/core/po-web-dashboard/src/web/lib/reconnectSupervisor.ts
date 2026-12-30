/**
 * Shared retry timing for client connections: exponential backoff with jitter between
 * `minMs` and `maxMs`, a hard stop once the server says this client is too old, and an
 * immediate retry when the app returns to the foreground. DOM-free; callers wire visibility.
 */
export const RECONNECT_MIN_MS = 700;
export const RECONNECT_MAX_MS = 30_000;

export type ReconnectPhase =
  | 'connected'
  | 'reconnecting'
  | 'paused_background'
  | 'offline_needs_check'
  | 'reauth_required';

export interface ReconnectSupervisorOptions {
  /** Runs one reconnect attempt. */
  readonly attempt: () => void;
  readonly minMs?: number;
  readonly maxMs?: number;
  /** In [0, 1). Injected so tests are deterministic. */
  readonly random?: () => number;
}

export interface ReconnectSupervisor {
  /** Schedules the next attempt after the current backoff; a pending attempt is kept. Returns false once stopped. */
  schedule(): boolean;
  /** A connection went live: the next failure starts from `minMs` again. */
  succeeded(): void;
  /** Drops a waiting attempt without running it, for callers that reconnect on their own. */
  cancel(): void;
  /** The server needs newer client code. No attempt runs again. */
  updateRequired(): void;
  /** The app came back to the foreground: a pending attempt runs now with a fresh backoff. */
  resume(): void;
  /** True while an attempt is waiting on its timer. */
  readonly pending: boolean;
  readonly stopped: boolean;
  dispose(): void;
}

let background = false;
const live = new Set<ReconnectSupervisor & { pause(): void }>();
const visibilityListeners = new Set<(paused: boolean) => void>();

export function watchReconnectPause(listener: (paused: boolean) => void): () => void {
  visibilityListeners.add(listener);
  listener(background);
  return () => visibilityListeners.delete(listener);
}

export function pauseReconnects(): void {
  if (background) return;
  background = true;
  for (const supervisor of live) supervisor.pause();
  for (const listener of visibilityListeners) listener(true);
}

/** Runs every waiting reconnect now. Call when the page or app returns to the foreground. */
export function resumeReconnects(): void {
  if (background) {
    background = false;
    for (const listener of visibilityListeners) listener(false);
  }
  for (const supervisor of live) supervisor.resume();
}

export function createReconnectSupervisor(options: ReconnectSupervisorOptions): ReconnectSupervisor {
  const minMs = options.minMs ?? RECONNECT_MIN_MS;
  const maxMs = options.maxMs ?? RECONNECT_MAX_MS;
  const random = options.random ?? Math.random;
  let base = minMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let deferred = false;
  const clear = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    deferred = false;
  };
  const fire = (): void => {
    timer = undefined;
    if (!stopped) options.attempt();
  };
  const supervisor: ReconnectSupervisor & { pause(): void } = {
    pause() {
      if (timer === undefined) return;
      clear();
      deferred = true;
    },
    schedule() {
      if (stopped) return false;
      if (background) {
        deferred = true;
        return true;
      }
      if (timer !== undefined) return true;
      // Jitter only shortens the wait, so the first retry lands at minMs and no retry exceeds maxMs.
      const delay = Math.max(minMs, Math.min(maxMs, Math.round(base * (1 - 0.2 * random()))));
      timer = setTimeout(fire, delay);
      base = Math.min(base * 2, maxMs);
      return true;
    },
    succeeded() {
      clear();
      base = minMs;
    },
    cancel() {
      clear();
    },
    updateRequired() {
      stopped = true;
      clear();
      live.delete(supervisor);
    },
    resume() {
      if (stopped || background || (!deferred && timer === undefined)) return;
      clear();
      base = minMs;
      fire();
    },
    get pending() {
      return timer !== undefined;
    },
    get stopped() {
      return stopped;
    },
    dispose() {
      stopped = true;
      clear();
      live.delete(supervisor);
    },
  };
  live.add(supervisor);
  return supervisor;
}
