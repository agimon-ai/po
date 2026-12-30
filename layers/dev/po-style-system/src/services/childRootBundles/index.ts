import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoServerResources } from '@agimon-ai/po-core/serverPlugin';

import { sessionResources, type SharedResourceLease, type SharedResourcePool } from '../sharedResources';
import type { StyleSystemPath } from '../stylePath';

/** Most per-root bundles one session keeps warm for its subagents at once. */
export const MAX_CHILD_ROOT_BUNDLES = 4;
/** A child-root bundle unused this long is released. */
export const CHILD_ROOT_IDLE_MS = 5 * 60_000;

export type ChildEnvironment = Readonly<Record<string, string | undefined>>;

interface Held<T> {
  readonly lease: SharedResourceLease<T>;
  active: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export interface ChildRootBundles<T> {
  /**
   * Runs work with the warm bundle for one child root and environment. The lease outlives the call and is
   * released after the idle TTL, or when the session closes.
   */
  use<R>(
    childRoot: string,
    environment: ChildEnvironment,
    signal: AbortSignal,
    work: (bundle: T) => Promise<R>,
  ): Promise<R>;
  /** Number of bundles this session holds. */
  readonly size: number;
  /** Releases every held bundle; later uses refuse. Idempotent session backstop. */
  close(): Promise<void>;
}

const contained = (root: string, candidate: string, path: StyleSystemPath) => {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
};

/**
 * The root a child's design calls resolve against: the parent root when the child's cwd lies inside it,
 * otherwise the nearest enclosing git worktree or checkout (a directory holding .git).
 */
export async function resolveChildRoot(
  fs: FileSystem,
  parentRoot: string,
  cwd: string,
  path: StyleSystemPath,
): Promise<string> {
  const canonical = await fs.canonicalPath(cwd, BACKGROUND_CONTEXT);
  if (!canonical.ok) throw new Error('design: the subagent working directory does not exist.');
  if (contained(parentRoot, canonical.value, path)) return parentRoot;
  for (let directory = canonical.value; ; directory = path.dirname(directory)) {
    const marker = await fs.canonicalPath(path.join(directory, '.git'), BACKGROUND_CONTEXT);
    if (marker.ok) return directory;
    if (path.dirname(directory) === directory) break;
  }
  throw new Error('design: the subagent working directory is not inside the workspace or a git worktree.');
}

/** Session-owned, capped set of pooled per-root bundles for subagent design calls. */
export function createChildRootBundles<T>(options: {
  readonly pool: SharedResourcePool;
  readonly environmentKey: (environment: ChildEnvironment) => string;
  readonly create: (
    childRoot: string,
    environment: ChildEnvironment,
    resources: PoServerResources,
    environmentKey: string,
  ) => T | Promise<T>;
  readonly dispose: (bundle: T) => void | Promise<void>;
  readonly limit?: number;
  readonly idleMs?: number;
}): ChildRootBundles<T> {
  const limit = options.limit ?? MAX_CHILD_ROOT_BUNDLES;
  const idleMs = options.idleMs ?? CHILD_ROOT_IDLE_MS;
  const held = new Map<string, Held<T>>();
  const opening = new Map<string, Promise<Held<T>>>();
  let closed = false;
  const closedError = () => new Error('design: style-system session is disposed.');
  const drop = async (name: string, entry: Held<T>) => {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    if (held.get(name) !== entry) return;
    held.delete(name);
    await entry.lease.release();
  };
  const idle = (name: string, entry: Held<T>) => {
    if (entry.active > 0 || closed) return;
    entry.timer = setTimeout(() => void drop(name, entry).catch(() => undefined), idleMs);
    (entry.timer as { unref?: () => void }).unref?.();
  };
  const open = async (name: string, environmentKey: string, childRoot: string, environment: ChildEnvironment) => {
    if (held.size + opening.size >= limit)
      throw new Error(
        'design: at most ' + limit + ' subagent checkouts can render at once; finish another subagent first.',
      );
    // Each checkout owns a resource scope so idle eviction releases its renderer before session close.
    const owner = sessionResources(options.pool);
    let lease: SharedResourceLease<T>;
    try {
      const value = await owner.resources.acquire(
        ['po-style-system/child-root', childRoot, environmentKey],
        () => options.create(childRoot, environment, owner.resources, environmentKey),
        options.dispose,
      );
      lease = { value, release: () => owner.release() };
    } catch (error) {
      await owner.release();
      throw error;
    }
    // The session can close while the lease is still opening.
    if (closed) {
      await lease.release();
      throw closedError();
    }
    const entry: Held<T> = { lease, active: 0, timer: undefined };
    held.set(name, entry);
    return entry;
  };
  return {
    get size() {
      return held.size;
    },
    async use(childRoot, environment, signal, work) {
      if (closed) throw closedError();
      signal.throwIfAborted();
      const environmentKey = options.environmentKey(environment);
      const name = JSON.stringify([childRoot, environmentKey]);
      let entry = held.get(name);
      if (!entry) {
        let pending = opening.get(name);
        if (!pending) {
          pending = open(name, environmentKey, childRoot, environment).finally(() => opening.delete(name));
          opening.set(name, pending);
        }
        entry = await pending;
      }
      if (closed) throw closedError();
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = undefined;
      entry.active += 1;
      try {
        signal.throwIfAborted();
        return await work(entry.lease.value);
      } finally {
        entry.active -= 1;
        idle(name, entry);
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      await Promise.allSettled(opening.values());
      const failures: unknown[] = [];
      for (const [name, entry] of [...held].reverse()) {
        try {
          await drop(name, entry);
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, 'Style-system child bundles did not release.');
    },
  };
}
