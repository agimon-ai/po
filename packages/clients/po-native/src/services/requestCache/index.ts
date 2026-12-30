import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { Clock, Result, Schema } from 'effect';
import { useCallback, useRef } from 'react';

import type { CachedRequest } from './type';

const clock = Clock.Clock.defaultValue();
const encodeEntry = Schema.encodeResult(Schema.fromJsonString(Schema.Unknown));
export type { CachedRequest } from './type';

const IDLE: CachedRequest<never> = { loading: false };
const SOFT_TTL = 30_000;
const HARD_TTL = 300_000;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 128;
type Entry = { value: CachedRequest<unknown>; written: number; bytes: number };
const cache = new Store(new Map<string, Entry>());
const running = new Map<string, Promise<void>>();
const recency = new Set<string>();

function touch(key: string): void {
  recency.delete(key);
  recency.add(key);
}

function current(entry?: Entry): Entry | undefined {
  return entry && clock.currentTimeMillisUnsafe() - entry.written < HARD_TTL ? entry : undefined;
}

function put(key: string, entry?: Entry): void {
  const next = new Map(cache.state);
  next.delete(key);
  recency.delete(key);
  if (entry && entry.bytes <= MAX_BYTES) {
    next.set(key, entry);
    touch(key);
  }
  let bytes = 0;
  for (const row of next.values()) bytes += row.bytes;
  for (const oldest of recency) {
    if (bytes <= MAX_BYTES && next.size <= MAX_ENTRIES) break;
    bytes -= next.get(oldest)?.bytes ?? 0;
    next.delete(oldest);
    running.delete(oldest);
    recency.delete(oldest);
  }
  cache.setState(() => next);
}

function store(
  key: string,
  value: CachedRequest<unknown>,
  written = clock.currentTimeMillisUnsafe(),
): Entry | undefined {
  let bytes: number;
  try {
    bytes = new TextEncoder().encode(Result.getOrThrow(encodeEntry([key, value]))).byteLength;
  } catch {
    bytes = Infinity;
  }
  const entry = { value, written, bytes };
  put(key, entry);
  return entry;
}

/** Explicit reloads always refresh. Revocation or eviction invalidates even a pending answer. */
export function loadCached<T>(key: string, load: () => Promise<T>): Promise<void> {
  const pending = running.get(key);
  if (pending) return pending;
  const previous = current(cache.state.get(key));
  const task: Promise<void> = Promise.resolve().then(async () => {
    if (running.get(key) !== task) return;
    try {
      const data = await load();
      if (running.get(key) === task) store(key, { data, loading: false });
    } catch (error) {
      if (running.get(key) !== task) return;
      const retained = current(previous);
      store(
        key,
        { data: retained?.value.data, error: error instanceof Error ? error.message : String(error), loading: false },
        retained?.written,
      );
    } finally {
      if (running.get(key) === task) running.delete(key);
    }
  });
  running.set(key, task);
  store(key, { ...previous?.value, loading: true }, previous?.written);
  return task;
}

/** A soft miss requests revalidation while mounted readers retain the last answer until hard expiry. */
export function cachedData<T>(key: string): T | undefined {
  const entry = current(cache.state.get(key));
  if (!entry || clock.currentTimeMillisUnsafe() - entry.written >= SOFT_TTL) return undefined;
  touch(key);
  return entry.value.data as T | undefined;
}

export function updateCached<T>(key: string, update: (current: T | undefined) => T): () => void {
  const previous = current(cache.state.get(key));
  const change = store(key, { data: update(previous?.value.data as T | undefined), loading: false });
  return () => {
    if (cache.state.get(key) === change) put(key, current(previous));
  };
}

/** Drop the old revision and fence any loads or rollbacks still holding its key. */
export function clearCached(prefix: string): void {
  for (const key of running.keys()) if (key.startsWith(prefix)) running.delete(key);
  const next = new Map(cache.state);
  for (const key of next.keys()) {
    if (!key.startsWith(prefix)) continue;
    next.delete(key);
    recency.delete(key);
  }
  cache.setState(() => next);
}

/**
 * The cached answer for `key` and a `reload` that keeps it visible meanwhile. An absent key reads idle,
 * so a refused or offline caller shows nothing rather than another computer's answer.
 */
export function useCachedRequest<T>(
  key: string | undefined,
  load: () => Promise<T>,
): CachedRequest<T> & { reload: () => Promise<void> } {
  const latest = useRef({ key, load });
  latest.current = { key, load };
  const entry = useStore(cache, (state) =>
    key === undefined ? IDLE : (current(state.get(key))?.value ?? IDLE),
  ) as CachedRequest<T>;
  const reload = useCallback(
    () => (key === undefined || latest.current.key !== key ? Promise.resolve() : loadCached(key, latest.current.load)),
    [key],
  );
  return { ...entry, reload };
}
