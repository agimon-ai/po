import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import type { PoServerResourceKey, PoServerResources } from '@agimon-ai/po-core/serverPlugin';
import { Cause, Effect, Result } from 'effect';

interface Shared {
  readonly value: Promise<unknown>;
  holders: number;
  readonly dispose: ((value: unknown) => void | Promise<void>) | undefined;
}

/** One held share of a pooled value; releasing it twice is a no-op. */
export interface SharedResourceLease<T> {
  readonly value: T;
  release(): Promise<void>;
}

/**
 * Values every session of one build shares (the story browser, warm renderers), reference counted: the
 * last session to release a value disposes it. Held by the host root, so it belongs to one build in one hub.
 */
export interface SharedResourcePool {
  lease<T>(
    key: PoServerResourceKey,
    create: () => T | Promise<T>,
    dispose?: (value: T) => void | Promise<void>,
  ): Promise<SharedResourceLease<T>>;
}

const nameOf = (key: PoServerResourceKey): string => JSON.stringify(typeof key === 'string' ? [key] : key);

export function createSharedResourcePool(): SharedResourcePool {
  const values = new Map<string, Shared>();
  return {
    async lease<T>(
      key: PoServerResourceKey,
      create: () => T | Promise<T>,
      dispose?: (value: T) => void | Promise<void>,
    ): Promise<SharedResourceLease<T>> {
      const name = nameOf(key);
      let shared = values.get(name);
      if (shared === undefined) {
        const created: Shared = {
          value: Promise.resolve().then(create),
          holders: 0,
          dispose: dispose === undefined ? undefined : (value) => dispose(value as T),
        };
        values.set(name, created);
        // A value that could not be created is not kept, so the next lease creates it again; the leasing
        // caller receives the rejection from its own await below.
        created.value.catch(() => {
          if (values.get(name) === created) values.delete(name);
        });
        shared = created;
      }
      const held = shared;
      held.holders += 1;
      let value: T;
      try {
        value = (await held.value) as T;
      } catch (error) {
        held.holders -= 1;
        throw error instanceof Error
          ? error
          : new Error('Style-system resource could not be acquired.', { cause: error });
      }
      let released = false;
      return {
        value,
        release: async () => {
          if (released) return;
          released = true;
          held.holders -= 1;
          if (held.holders > 0 || values.get(name) !== held) return;
          values.delete(name);
          await held.dispose?.(value);
        },
      };
    },
  };
}

function sessionLeases(pool: SharedResourcePool) {
  const leases: SharedResourceLease<unknown>[] = [];
  const closedMessage = 'Style-system session resources are closed.';
  let closed = false;
  const resources: PoServerResources = {
    async acquire(key, create, dispose) {
      if (closed) throw new Error(closedMessage);
      const lease = await pool.lease(key, create, dispose);
      // The mount can retire while an asynchronous lease is still opening.
      if (closed) {
        await lease.release();
        throw new Error(closedMessage);
      }
      leases.push(lease);
      return lease.value;
    },
  };
  return {
    resources,
    drain() {
      closed = true;
      return leases.splice(0).reverse();
    },
  };
}

function checkRelease(failures: unknown[]): void {
  if (failures.length === 1) {
    const [failure] = failures;
    throw failure instanceof Error ? failure : new Error('Style-system resource did not release.', { cause: failure });
  }
  if (failures.length > 1) throw new AggregateError(failures, 'Style-system shared resources did not release.');
}

/** The mount owns all browser and renderer shares, newest released first. */
export const scopedSessionResources = Effect.fn('StyleSystem.sessionResources')(function* (pool: SharedResourcePool) {
  const session = yield* Effect.acquireRelease(
    Effect.sync(() => sessionLeases(pool)),
    (held) =>
      Effect.gen(function* () {
        const failures: unknown[] = [];
        for (const lease of held.drain()) {
          const result = yield* Effect.result(
            Effect.tryPromise({ try: () => lease.release(), catch: (cause) => new Cause.UnknownError(cause) }),
          );
          if (Result.isFailure(result)) failures.push(result.failure.cause);
        }
        checkRelease(failures);
      }),
  );
  return session.resources;
});

/** One session's view of the pool: every value it acquires is released, newest first, by `release`. */
export function sessionResources(pool: SharedResourcePool): {
  readonly resources: PoServerResources;
  release(): Promise<void>;
} {
  const session = sessionLeases(pool);
  return {
    resources: session.resources,
    async release() {
      const failures: unknown[] = [];
      for (const lease of session.drain()) {
        try {
          await lease.release();
        } catch (error) {
          failures.push(error);
        }
      }
      checkRelease(failures);
    },
  };
}

/** Most warm pooled bundler/renderer entries kept across one host by default. */
export const MAX_HOST_POOLED_RESOURCES = 4;
/** Idle duration before an unused pooled entry is disposed by default. */
export const HOST_POOLED_IDLE_MS = 5 * 60_000;

interface BoundedEntry<T> {
  readonly key: string;
  readonly value: Promise<T>;
  resolved?: T;
  active: number;
  lastUsed: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  disposing?: Promise<void>;
  readonly dispose: ((value: T) => void | Promise<void>) | undefined;
}

/**
 * Lazy host-wide bounded pool for keyed resources (for example bundlers isolated by root and
 * environment). Creates entries only on first use, evicts least-recently-used idle entries when at
 * capacity, applies FIFO backpressure with abortable waits when every slot is busy, and disposes
 * idle entries after `idleMs`.
 */
export interface BoundedResourcePool<T> {
  use<R>(
    key: PoServerResourceKey,
    create: () => T | Promise<T>,
    dispose: ((value: T) => void | Promise<void>) | undefined,
    work: (value: T) => Promise<R>,
    signal?: AbortSignal,
  ): Promise<R>;
  readonly size: number;
  close(): Promise<void>;
}

export function createBoundedResourcePool<T>(
  options: {
    readonly maxEntries?: number;
    readonly idleMs?: number;
    readonly maxWaiters?: number;
  } = {},
): BoundedResourcePool<T> {
  const maxEntries = Math.max(1, options.maxEntries ?? MAX_HOST_POOLED_RESOURCES);
  const idleMs = Math.max(0, options.idleMs ?? HOST_POOLED_IDLE_MS);
  const maxWaiters = options.maxWaiters ?? 64;
  const entries = new Map<string, BoundedEntry<T>>();
  const waiters: Array<() => void> = [];
  const activeWork = new Set<Promise<unknown>>();
  let closed = false;
  let closing: Promise<void> | undefined;
  let tick = 0;

  const closedError = () => new Error('Style-system host resource pool is closed.');

  const wakeWaiters = () => {
    while (waiters.length > 0 && hasCapacity()) {
      const next = waiters.shift();
      next?.();
    }
  };

  const hasCapacity = () => {
    if (entries.size < maxEntries) return true;
    for (const entry of entries.values()) {
      if (entry.active === 0) return true;
    }
    return false;
  };

  const clearTimer = (entry: BoundedEntry<T>) => {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
  };

  const disposeEntry = (entry: BoundedEntry<T>): Promise<void> => {
    if (entry.disposing) return entry.disposing;
    clearTimer(entry);
    entry.disposing = (async () => {
      try {
        const value = entry.resolved !== undefined ? entry.resolved : await entry.value;
        await entry.dispose?.(value);
      } catch (error) {
        if (entry.resolved !== undefined) throw error;
      } finally {
        if (entries.get(entry.key) === entry) entries.delete(entry.key);
        wakeWaiters();
      }
    })();
    return entry.disposing;
  };

  const armIdle = (entry: BoundedEntry<T>) => {
    if (entry.active > 0 || closed || entries.get(entry.key) !== entry) return;
    clearTimer(entry);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (entry.active > 0 || closed || entries.get(entry.key) !== entry) return;
      void disposeEntry(entry).catch(() => undefined);
    }, idleMs);
    (entry.timer as { unref?: () => void }).unref?.();
  };

  const evictIdle = (): Promise<void> | undefined => {
    let victim: BoundedEntry<T> | undefined;
    for (const entry of entries.values()) {
      if (entry.active > 0 || entry.disposing) continue;
      if (victim === undefined || entry.lastUsed < victim.lastUsed) victim = entry;
    }
    if (!victim) return undefined;
    return disposeEntry(victim);
  };

  const waitForCapacity = (signal?: AbortSignal): Promise<void> => {
    if (closed) return Promise.reject(closedError());
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (waiters.length >= maxWaiters) {
      return Promise.reject(new Error('Style-system host resource pool queue is full.'));
    }
    return runAtBoundary(
      Effect.callback<void, Cause.UnknownError>((resume) => {
        const cleanup = () => {
          signal?.removeEventListener('abort', onAbort);
          const index = waiters.indexOf(wake);
          if (index !== -1) waiters.splice(index, 1);
        };
        const onAbort = () => {
          cleanup();
          resume(Effect.fail(new Cause.UnknownError(signal!.reason)));
        };
        const wake = () => {
          cleanup();
          if (closed) resume(Effect.fail(new Cause.UnknownError(closedError())));
          else resume(Effect.void);
        };
        waiters.push(wake);
        signal?.addEventListener('abort', onAbort, { once: true });
        return Effect.sync(cleanup);
      }),
    ).catch((error: unknown) => {
      if (signal?.aborted) throw signal.reason;
      throw error;
    });
  };

  const acquire = async (
    name: string,
    create: () => T | Promise<T>,
    dispose: ((value: T) => void | Promise<void>) | undefined,
    signal?: AbortSignal,
  ): Promise<BoundedEntry<T>> => {
    for (;;) {
      if (closed) throw closedError();
      signal?.throwIfAborted();
      const existing = entries.get(name);
      if (existing) {
        if (existing.disposing) {
          await existing.disposing;
          continue;
        }
        clearTimer(existing);
        existing.active += 1;
        existing.lastUsed = ++tick;
        return existing;
      }
      if (entries.size < maxEntries) {
        const created: BoundedEntry<T> = {
          key: name,
          value: Promise.resolve().then(create),
          active: 1,
          lastUsed: ++tick,
          timer: undefined,
          dispose,
        };
        entries.set(name, created);
        created.value.then(
          (value) => {
            created.resolved = value;
          },
          () => {
            if (entries.get(name) === created) {
              entries.delete(name);
              wakeWaiters();
            }
          },
        );
        return created;
      }
      const evicted = evictIdle();
      if (evicted) {
        await evicted;
        continue;
      }
      await waitForCapacity(signal);
    }
  };

  return {
    get size() {
      return entries.size;
    },
    async use<R>(
      key: PoServerResourceKey,
      create: () => T | Promise<T>,
      dispose: ((value: T) => void | Promise<void>) | undefined,
      work: (value: T) => Promise<R>,
      signal?: AbortSignal,
    ): Promise<R> {
      const name = nameOf(key);
      const entry = await acquire(name, create, dispose, signal);
      let value: T;
      try {
        value = await entry.value;
        entry.resolved = value;
      } catch (error) {
        entry.active -= 1;
        if (entries.get(name) === entry) entries.delete(name);
        wakeWaiters();
        throw error instanceof Error
          ? error
          : new Error('Style-system pooled resource could not be acquired.', { cause: error });
      }
      if (closed) {
        entry.active -= 1;
        await disposeEntry(entry).catch(() => undefined);
        throw closedError();
      }
      const task = (async () => {
        try {
          signal?.throwIfAborted();
          return await work(value);
        } finally {
          entry.active -= 1;
          entry.lastUsed = ++tick;
          armIdle(entry);
          wakeWaiters();
        }
      })();
      activeWork.add(task);
      try {
        return await task;
      } finally {
        activeWork.delete(task);
      }
    },
    close(): Promise<void> {
      if (closing) return closing;
      closed = true;
      for (const wake of waiters.splice(0)) wake();
      closing = (async () => {
        await Promise.allSettled(activeWork);
        const failures: unknown[] = [];
        for (const entry of [...entries.values()].reverse()) {
          try {
            await disposeEntry(entry);
          } catch (error) {
            failures.push(error);
          }
        }
        checkRelease(failures);
      })();
      return closing;
    },
  };
}
