/**
 * DOM-free cancellable avatar-loader controller shared by Web and Native clients.
 *
 * Keyed by a host-qualified `(hostId, profileName, iconVersion)` string with ordered
 * candidate session IDs so sessions sharing a persona share one loaded asset, fail
 * over cleanly across candidates, retry with bounded backoff, and never leak object
 * URLs across StrictMode double-mounts or stale completions.
 */

import { dashboardLogger } from './dashboardLogger';

export interface SessionAvatarWant {
  readonly key: string;
  readonly version: string;
  readonly candidates: readonly string[];
}

export interface SessionAvatarControllerOptions {
  readonly load: (sessionId: string, iconVersion: string, signal: AbortSignal) => Promise<string>;
  readonly revoke?: (url: string) => void;
  readonly onChange: (urls: Readonly<Record<string, string>>) => void;
  readonly schedule?: (callback: () => void, delayMs: number) => () => void;
  readonly retryDelaysMs?: readonly number[];
  readonly loadTimeoutMs?: number;
}

export interface SessionAvatarController {
  mount(): void;
  sync(wanted: readonly SessionAvatarWant[]): void;
  recover(predicate?: (key: string) => boolean): void;
  dispose(): void;
}

const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000];
const DEFAULT_LOAD_TIMEOUT_MS = 10_000;

interface EntryState {
  version: string;
  candidates: string[];
  tried: Set<string>;
  retryIndex: number;
  cancelRetry?: () => void;
}

interface InFlightLoad {
  readonly token: number;
  readonly controller: AbortController;
  readonly cancelTimeout: () => void;
}

function defaultSchedule(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
}

export function createSessionAvatarController(options: SessionAvatarControllerOptions): SessionAvatarController {
  const {
    load,
    revoke,
    onChange,
    schedule = defaultSchedule,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
    loadTimeoutMs = DEFAULT_LOAD_TIMEOUT_MS,
  } = options;

  let active = false;
  let epoch = 0;
  let nextToken = 0;

  const entries = new Map<string, EntryState>();
  const loaded = new Map<string, string>();
  const inFlight = new Map<string, InFlightLoad>();

  const emit = (): void => {
    const snapshot: Record<string, string> = {};
    for (const [key, url] of loaded) snapshot[key] = url;
    onChange(snapshot);
  };

  const cancelInFlight = (key: string): void => {
    const current = inFlight.get(key);
    if (current === undefined) return;
    inFlight.delete(key);
    current.cancelTimeout();
    current.controller.abort();
  };

  const cancelRetry = (entry: EntryState): void => {
    entry.cancelRetry?.();
    entry.cancelRetry = undefined;
  };

  const handleFailure = (key: string, reqEpoch: number, token: number, cause: string): void => {
    if (!active || reqEpoch !== epoch || inFlight.get(key)?.token !== token) return;
    const current = inFlight.get(key)!;
    inFlight.delete(key);
    current.cancelTimeout();
    current.controller.abort();

    const entry = entries.get(key);
    if (entry === undefined) return;

    const nextCandidate = entry.candidates.find((id) => !entry.tried.has(id));
    if (nextCandidate !== undefined) {
      startLoad(key, entry, nextCandidate);
      return;
    }

    if (entry.retryIndex < retryDelaysMs.length) {
      const delay = retryDelaysMs[entry.retryIndex]!;
      entry.retryIndex += 1;
      const retryEpoch = epoch;
      entry.cancelRetry = schedule(() => {
        if (!active || retryEpoch !== epoch) return;
        const latest = entries.get(key);
        if (latest === undefined || loaded.has(key) || inFlight.has(key)) return;
        latest.cancelRetry = undefined;
        latest.tried.clear();
        const first = latest.candidates[0];
        if (first !== undefined) startLoad(key, latest, first);
      }, delay);
    } else {
      dashboardLogger.warn('[po-web-dashboard] Session avatar load exhausted retries.', { key, cause });
    }
  };

  const startLoad = (key: string, entry: EntryState, candidateId: string): void => {
    cancelRetry(entry);
    entry.tried.add(candidateId);
    const reqEpoch = epoch;
    const token = ++nextToken;
    const controller = new AbortController();
    const cancelTimeout = schedule(() => {
      handleFailure(key, reqEpoch, token, 'timeout');
    }, loadTimeoutMs);
    inFlight.set(key, { token, controller, cancelTimeout });

    let promise: Promise<string>;
    try {
      promise = Promise.resolve(load(candidateId, entry.version, controller.signal));
    } catch (error) {
      handleFailure(key, reqEpoch, token, error instanceof Error ? error.name : 'load failed');
      return;
    }

    void promise.then(
      (url) => {
        if (!active || reqEpoch !== epoch || inFlight.get(key)?.token !== token) {
          revoke?.(url);
          return;
        }
        const current = inFlight.get(key)!;
        inFlight.delete(key);
        current.cancelTimeout();
        const previous = loaded.get(key);
        if (previous !== undefined && previous !== url) revoke?.(previous);
        loaded.set(key, url);
        emit();
      },
      (error) => {
        handleFailure(key, reqEpoch, token, error instanceof Error ? error.name : 'load failed');
      },
    );
  };

  return {
    mount() {
      active = true;
      epoch += 1;
    },

    sync(wanted) {
      if (!active) return;
      const wantedKeys = new Set<string>();
      for (const item of wanted) {
        if (item.candidates.length === 0) continue;
        wantedKeys.add(item.key);
        const existing = entries.get(item.key);
        if (existing === undefined) {
          const entry: EntryState = {
            version: item.version,
            candidates: [...item.candidates],
            tried: new Set(),
            retryIndex: 0,
          };
          entries.set(item.key, entry);
          startLoad(item.key, entry, entry.candidates[0]!);
          continue;
        }
        const hadNewCandidate = item.candidates.some(
          (id) => !existing.tried.has(id) && !existing.candidates.includes(id),
        );
        existing.version = item.version;
        existing.candidates = [...item.candidates];
        if (hadNewCandidate && !loaded.has(item.key)) {
          existing.retryIndex = 0;
          if (!inFlight.has(item.key)) {
            cancelRetry(existing);
            const nextCandidate = existing.candidates.find((id) => !existing.tried.has(id));
            if (nextCandidate !== undefined) startLoad(item.key, existing, nextCandidate);
          }
        }
      }

      let removedLoaded = false;
      for (const [key, entry] of Array.from(entries.entries())) {
        if (wantedKeys.has(key)) continue;
        entries.delete(key);
        cancelInFlight(key);
        cancelRetry(entry);
        const url = loaded.get(key);
        if (url !== undefined) {
          loaded.delete(key);
          revoke?.(url);
          removedLoaded = true;
        }
      }
      if (removedLoaded) emit();
    },

    recover(predicate) {
      if (!active) return;
      for (const [key, entry] of entries) {
        if (loaded.has(key) || inFlight.has(key) || entry.cancelRetry !== undefined) continue;
        if (predicate !== undefined && !predicate(key)) continue;
        const first = entry.candidates[0];
        if (first === undefined) continue;
        entry.retryIndex = 0;
        entry.tried.clear();
        startLoad(key, entry, first);
      }
    },

    dispose() {
      active = false;
      epoch += 1;
      for (const key of Array.from(inFlight.keys())) cancelInFlight(key);
      for (const entry of entries.values()) cancelRetry(entry);
      entries.clear();
      for (const url of loaded.values()) revoke?.(url);
      loaded.clear();
      onChange({});
    },
  };
}
