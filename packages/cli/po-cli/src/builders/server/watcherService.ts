import type { PoLogLevel } from '@agimon-ai/po-contract/observability';

import { type DirectoryWatch, path } from '../../bin/hostBootstrap';
import type { ScopePackageIdentity } from './packageReloadCheck';
import { effectiveBuildIdentity } from './packageUrl';

/** Classify only effective inputs. A fallback identity is never an approval revision. */
export function classifyPackageChange(
  before: ScopePackageIdentity | undefined,
  next: ScopePackageIdentity | undefined,
) {
  if (before && next && before.authority !== next.authority) {
    return ((before.authority ?? 0) & ~(next.authority ?? 0)) !== 0 ? 'revoke' : 'authority';
  }
  if (!before || !next || before.packageName !== next.packageName || before.eligible !== next.eligible)
    return 'membership';
  const identity = (entry: ScopePackageIdentity) => effectiveBuildIdentity({ ...entry, moduleUrl: entry.url });
  if (identity(before) !== identity(next) || before.structural !== next.structural) return 'structural';
  const election = before.election !== next.election;
  if (
    election &&
    before.selection === next.selection &&
    before.reactive === next.reactive &&
    before.presentation === next.presentation
  )
    return 'election';
  if (before.selection !== next.selection) return 'selection';
  if (before.reactive !== next.reactive) return 'reactive';
  if (before.presentation !== next.presentation) return 'presentation';
  return 'unchanged';
}

/** Quiet time after the last event before a change is reported, so a build in progress reports once. */
const SETTLE_MS = 300;
/** How often directories that are not watched yet (missing, or dropped after an error) are retried. */
const REVALIDATE_MS = 60_000;

export interface WatchTarget {
  /** A directory to watch. A missing one is retried on the revalidation tick until it appears. */
  readonly path: string;
  readonly recursive?: boolean;
  /** Which changed paths, relative to `path`, count. Every path counts when omitted. */
  readonly include?: (relative: string) => boolean;
  /** Classifies a known path; unknown paths always report an ordinary watch change. */
  readonly source?: (relative: string) => WatchChangeSource;
}

/** `watch` is a settled burst of events; `revalidate` is a tick that attached a directory it could not watch before. */
export type WatchChangeSource = 'watch' | 'revalidate' | 'sync-pointer';

export interface WatcherServiceOptions {
  readonly onChange: (source: WatchChangeSource) => void;
  readonly onNotice: (message: string) => void;
  /** Whether a directory exists now, answered by the host's shared file system. */
  readonly exists: (directory: string) => Promise<boolean>;
  readonly watch: DirectoryWatch;
  readonly settleMs?: number;
  readonly revalidateMs?: number;
  readonly minimumLogLevel?: PoLogLevel;
}

/**
 * Debounced file watching over directories, with a periodic tick that attaches directories it
 * could not watch before. It knows nothing about what the paths mean; the caller decides what a
 * change invalidates. Watchers are not persistent, so they never keep the process alive.
 *
 * ponytail: a healthy watch is trusted. The tick no longer reports a change on its own, because
 * that rebuilt every scope each minute and stalled the event loop for about a second. An event a
 * live watch drops is caught by the next real change, a sync or an upm install; add a cheap
 * fingerprint of the watched roots here if dropped events ever show up.
 */
export function createWatcherService(options: WatcherServiceOptions) {
  const settleMs = options.settleMs ?? SETTLE_MS;
  type Root = { readonly target: WatchTarget; count: number };
  const targets = new Map<string, Root>();
  const running = new Set<Promise<void>>();
  const sources = new Map<Root, WatchChangeSource>();
  const watching = new Map<string, AbortController>();
  let pending: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const changed = (root: Root, source: WatchChangeSource) => {
    if (targets.get(root.target.path) !== root) return;
    // A burst containing a real edit must not be reduced to a pointer-only notification.
    if (!sources.has(root) || source !== 'sync-pointer') sources.set(root, source);
    if (pending !== undefined) clearTimeout(pending);
    pending = setTimeout(() => {
      pending = undefined;
      if (!sources.size) return;
      const source = [...sources.values()].includes('watch') ? 'watch' : 'sync-pointer';
      sources.clear();
      options.onChange(source);
    }, settleMs);
    pending.unref();
  };
  /** Starts watching `target` when it is not watched and exists; true when it attached. */
  const attach = async (root: Root): Promise<boolean> => {
    const { target } = root;
    if (
      closed ||
      targets.get(target.path) !== root ||
      watching.has(target.path) ||
      !(await options.exists(target.path))
    )
      return false;
    if (closed || targets.get(target.path) !== root || watching.has(target.path)) return false;
    const controller = new AbortController();
    watching.set(target.path, controller);
    const task = (async () => {
      try {
        const events = options.watch(target.path, {
          recursive: target.recursive === true,
          signal: controller.signal,
          ...(options.minimumLogLevel === undefined ? {} : { minimumLogLevel: options.minimumLogLevel }),
        });
        for await (const { filename } of events) {
          if (controller.signal.aborted) break;
          if (filename === null || target.include === undefined || target.include(filename))
            changed(root, filename === null ? 'watch' : (target.source?.(filename) ?? 'watch'));
        }
      } catch (error) {
        // A failed watch (removed directory, descriptor limit) is dropped; the tick attaches it again.
        if (!controller.signal.aborted)
          options.onNotice(
            `Stopped watching ${target.path}: ${error instanceof Error ? error.message : String(error)}`,
          );
      } finally {
        if (watching.get(target.path) === controller) watching.delete(target.path);
      }
    })();
    running.add(task);
    void task.then(
      () => running.delete(task),
      () => running.delete(task),
    );
    return true;
  };
  const report = (error: unknown) =>
    options.onNotice(`Could not watch a directory: ${error instanceof Error ? error.message : String(error)}`);
  let tick: ReturnType<typeof setInterval> | undefined;
  let revalidating = false;
  const stopTick = () => {
    if (tick !== undefined) {
      clearInterval(tick);
      tick = undefined;
    }
  };
  const ensureTick = () => {
    if (closed || tick !== undefined) return;
    tick = setInterval(() => {
      if (closed || revalidating) return;
      revalidating = true;
      void (async () => {
        try {
          const attached: Root[] = [];
          for (const root of targets.values()) if (await attach(root)) attached.push(root);
          // What happened in a directory before it was watched is unknown, so the caller rechecks once.
          if (!closed && attached.some((root) => targets.get(root.target.path) === root))
            options.onChange('revalidate');
        } finally {
          revalidating = false;
        }
      })().catch(report);
    }, options.revalidateMs ?? REVALIDATE_MS);
    tick.unref();
  };

  return {
    /** Watches a directory with reference counting; duplicate adds increment the root's ref count. */
    add(target: WatchTarget): void {
      if (closed) return;
      const existing = targets.get(target.path);
      if (existing !== undefined) {
        existing.count += 1;
        return;
      }
      const root = { target, count: 1 };
      targets.set(target.path, root);
      ensureTick();
      void attach(root).catch(report);
    },
    /** Decrements a directory's ref count; stops its watch handle and stops the tick when no targets remain. */
    remove(targetPath: string): void {
      if (closed) return;
      const existing = targets.get(targetPath);
      if (existing === undefined) return;
      existing.count -= 1;
      if (existing.count > 0) return;
      targets.delete(targetPath);
      sources.delete(existing);
      const controller = watching.get(targetPath);
      if (controller !== undefined) {
        watching.delete(targetPath);
        controller.abort();
      }
      if (targets.size === 0) stopTick();
    },
    async close(): Promise<void> {
      closed = true;
      stopTick();
      if (pending !== undefined) clearTimeout(pending);
      for (const controller of watching.values()) controller.abort();
      watching.clear();
      targets.clear();
      sources.clear();
      await Promise.allSettled(running);
    },
  };
}

/** Changes under a package root that matter: anything outside its `node_modules` (snapshots live there). */
export const outsideNodeModules = (relative: string): boolean => relative.split(path.sep)[0] !== 'node_modules';

export type WatcherService = ReturnType<typeof createWatcherService>;
