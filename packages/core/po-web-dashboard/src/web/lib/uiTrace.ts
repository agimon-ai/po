/**
 * Store-update and render rollups for the client log sink, shared by the web cockpit and the
 * native app. Each window becomes one record per store and per component: how often it changed or
 * rendered, which state paths changed, and how long renders took. A rollup over its storm rate is
 * a warning, so a render storm names its store and component without a debugger attached.
 *
 * Nothing is counted until a client binds a sink. React and the stores are the only dependencies,
 * so this stays importable from the DOM-free core entry.
 */
import { type ProfilerOnRenderCallback, useLayoutEffect } from 'react';

export interface UiTraceRecord {
  event: 'ui.store_updates' | 'ui.renders';
  level: 'info' | 'warn';
  attributes: Record<string, string | number>;
}
export type UiTraceSink = (records: UiTraceRecord[]) => void;

const WINDOW_MS = 10_000;
/** Per-second rates over which a rollup is a storm. */
const STORE_STORM_PER_SECOND = 10;
const RENDER_STORM_PER_SECOND = 30;
/** Store paths are walked this deep, so `byId.-.updatedAt` names the churning field. */
const PATH_DEPTH = 3;
const MAX_PATHS = 8;
/** The server sanitizer drops a longer string attribute outright, so the busiest paths that fit are kept. */
const MAX_PATHS_LENGTH = 128;
/** Ranked by rate, so a busy window drops its quietest rows; the web queue holds 32. */
const MAX_RECORDS = 20;
/**
 * Field names stay; map keys such as session and tool ids collapse to `-`, which keeps ids out of
 * telemetry. Markers use only characters the server's attribute sanitizer keeps.
 */
const FIELD_KEY = /^[A-Za-z_$][A-Za-z0-9_$]{0,23}$/u;
const ANY_KEY = '-';
const SAME_FIELDS = '-same';

interface StoreRow {
  updates: number;
  paths: Map<string, number>;
}
interface RenderRow {
  renders: number;
  timed: number;
  totalMs: number;
  maxMs: number;
}

const storeRows = new Map<string, StoreRow>();
const renderRows = new Map<string, RenderRow>();
let sink: UiTraceSink | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
let windowStart = 0;

function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function changedPaths(previous: unknown, next: unknown, path: string, depth: number, into: string[]): void {
  if (depth === PATH_DEPTH || !isPlain(previous) || !isPlain(next)) {
    into.push(path);
    return;
  }
  const before = into.length;
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)]))
    if (previous[key] !== next[key]) {
      const segment = FIELD_KEY.test(key) ? key : ANY_KEY;
      changedPaths(previous[key], next[key], path ? `${path}.${segment}` : segment, depth + 1, into);
    }
  // A new object with equal fields still wakes every subscriber.
  if (into.length === before) into.push(path ? `${path}.${SAME_FIELDS}` : SAME_FIELDS);
}

/** Counts one store change and the state paths it touched. */
export function noteStoreUpdate(name: string, previous: unknown, next: unknown): void {
  if (sink === undefined) return;
  const row = storeRows.get(name) ?? { updates: 0, paths: new Map<string, number>() };
  storeRows.set(name, row);
  row.updates += 1;
  const paths: string[] = [];
  changedPaths(previous, next, '', 0, paths);
  // Once per update, however many ids collapsed onto the same path.
  for (const path of new Set(paths.map((path) => path || '(value)')))
    row.paths.set(path, (row.paths.get(path) ?? 0) + 1);
}

interface TraceableStore {
  readonly state: unknown;
  subscribe(listener: (value: unknown) => void): unknown;
}

/** Reports every change of `store` under `name`; returns the store so it can wrap the constructor. */
export function traceStore<S extends TraceableStore>(name: string, store: S): S {
  let previous = store.state;
  store.subscribe((next) => {
    noteStoreUpdate(name, previous, next);
    previous = next;
  });
  return store;
}

/** Counts one render of `name`; `ms` is its duration when known. */
export function noteRender(name: string, ms?: number): void {
  if (sink === undefined) return;
  const row = renderRows.get(name) ?? { renders: 0, timed: 0, totalMs: 0, maxMs: 0 };
  renderRows.set(name, row);
  if (ms === undefined) {
    row.renders += 1;
    return;
  }
  row.timed += 1;
  row.totalMs += ms;
  row.maxMs = Math.max(row.maxMs, ms);
}

/**
 * Counts the renders of the calling component, and times render start to layout effect, which
 * includes its children. Works in production builds, unlike `<Profiler>`.
 */
export function useRenderTrace(name: string): void {
  // ponytail: the hook runs only while a sink is bound. Both clients bind it at module load, before
  // the first render, so every mounted component keeps one hook order. Bind later and a component
  // mounted before then changes its hook count; move the bind into a provider if that is ever needed.
  if (sink === undefined) return;
  const started = performance.now();
  noteRender(name);
  // oxlint-disable-next-line react-hooks/rules-of-hooks
  useLayoutEffect(() => noteRender(name, performance.now() - started));
}

/**
 * `<Profiler onRender>` for subtrees the host does not own, such as template screens. React calls
 * it only in development and profiling builds.
 */
export const traceProfilerRender: ProfilerOnRenderCallback = (id, _phase, actualDuration) => {
  noteRender(id);
  noteRender(id, actualDuration);
};

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

function topPaths(paths: Map<string, number>): string {
  let joined = '';
  for (const [path, count] of [...paths].sort((a, b) => b[1] - a[1]).slice(0, MAX_PATHS)) {
    const next = `${joined}${joined ? ' ' : ''}${path}:${String(count)}`;
    if (next.length > MAX_PATHS_LENGTH) break;
    joined = next;
  }
  return joined;
}

/** Hands the current window to the sink and starts the next one. Exported for tests. */
export function flushUiTrace(now = Date.now()): void {
  const seconds = Math.max(1, (now - windowStart) / 1000);
  windowStart = now;
  const window_ms = Math.round(seconds * 1000);
  const ranked: [number, UiTraceRecord][] = [];
  for (const [store, row] of storeRows) {
    const perSecond = row.updates / seconds;
    ranked.push([
      perSecond,
      {
        event: 'ui.store_updates',
        level: perSecond >= STORE_STORM_PER_SECOND ? 'warn' : 'info',
        attributes: {
          store_name: store,
          updates: row.updates,
          per_second: round(perSecond),
          window_ms,
          changed_state: topPaths(row.paths),
        },
      },
    ]);
  }
  for (const [component, row] of renderRows) {
    const count = Math.max(row.renders, row.timed);
    const perSecond = count / seconds;
    ranked.push([
      perSecond,
      {
        event: 'ui.renders',
        level: perSecond >= RENDER_STORM_PER_SECOND ? 'warn' : 'info',
        attributes: {
          component_name: component,
          renders: count,
          per_second: round(perSecond),
          window_ms,
          ...(row.timed === 0
            ? {}
            : { total_ms: round(row.totalMs), avg_ms: round(row.totalMs / row.timed), max_ms: round(row.maxMs) }),
        },
      },
    ]);
  }
  storeRows.clear();
  renderRows.clear();
  if (ranked.length === 0 || sink === undefined) return;
  sink(
    ranked
      .sort((a, b) => b[0] - a[0])
      .slice(0, MAX_RECORDS)
      .map(([, record]) => record),
  );
}

/** Starts the rollups and sends each window to `next`; `undefined` stops them. */
export function setUiTraceSink(next: UiTraceSink | undefined): void {
  sink = next;
  storeRows.clear();
  renderRows.clear();
  if (timer !== undefined) clearInterval(timer);
  timer = undefined;
  if (next === undefined) return;
  windowStart = Date.now();
  timer = setInterval(() => flushUiTrace(), WINDOW_MS);
}
