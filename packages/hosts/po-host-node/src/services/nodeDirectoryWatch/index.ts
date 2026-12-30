import { stat } from 'node:fs/promises';
import { parse, resolve, sep } from 'node:path';

import type { PoLogLevel } from '@agimon-ai/po-contract/observability';

import {
  createDarwinDriver,
  createNativeDriver,
  type PhysicalWatchDriver,
  type PhysicalWatchRequest,
  type PhysicalWatchSink,
  type PhysicalWatchHandle,
  type PhysicalEvent,
} from './physicalWatchDriver';
import type { DirectoryWatch } from './type';

export type { DirectoryChange, DirectoryWatch, DirectoryWatchOptions } from './type';

interface Options {
  minimumLogLevel?: PoLogLevel;
  driver?: PhysicalWatchDriver;
  platform?: NodeJS.Platform;
  idleMs?: number;
  shutdownMs?: number;
  stat?: (path: string) => Promise<{ dev: number | bigint; ino: number | bigint; isDirectory(): boolean }>;
  clock?: {
    now(): number;
    setTimeout(callback: () => void, ms: number): NodeJS.Timeout;
    clearTimeout(timer: NodeJS.Timeout): void;
  };
}
interface Subscriber {
  entry?: Entry;
  recursive: boolean;
  ready(): void;
  fail(error: NodeJS.ErrnoException): void;
  deliver(event: PhysicalEvent): void;
}
interface Entry extends PhysicalWatchRequest {
  identity: string;
  subscribers: Set<Subscriber>;
  handle?: PhysicalWatchHandle;
  retired: boolean;
  timer?: NodeJS.Timeout;
  expires?: number;
}
const overflow = { eventType: 'overflow', filename: null };
function asError(error: unknown): NodeJS.ErrnoException {
  return error instanceof Error ? error : new Error(String(error));
}
function aborted() {
  return Object.assign(new Error('Directory watch aborted'), { name: 'AbortError' });
}
export type NodePhysicalWatchRegistry = ReturnType<typeof createNodePhysicalWatchRegistry>;
export function createNodePhysicalWatchRegistry(options: Options = {}) {
  const darwin = (options.platform ?? process.platform) === 'darwin';
  const idleMs = darwin ? (options.idleMs ?? 5000) : 0;
  const clock = options.clock ?? { now: Date.now, setTimeout, clearTimeout };
  const inspect = options.stat ?? ((path: string) => stat(path, { bigint: true }));
  const counts = {
    opens: 0,
    acknowledgedCloses: 0,
    sharedHits: 0,
    idleHits: 0,
    evictions: 0,
    upgradeFailures: 0,
    errors: 0,
    workerRestarts: 0,
  };
  const driver =
    options.driver ??
    (darwin
      ? createDarwinDriver(options.minimumLogLevel, () => {
          counts.workerRestarts++;
        })
      : createNativeDriver());
  const entries = new Map<string, Set<Entry>>();
  const idle = new Set<Entry>();
  const subscribers = new Set<Subscriber>();
  const opening = new Set<Promise<void>>();
  const closing = new Set<Promise<void>>();
  let closeFailure: Error | undefined;
  let stopped = false;
  let shutdownPromise: Promise<void> | undefined;
  function unpark(entry: Entry) {
    idle.delete(entry);
    if (entry.timer) clock.clearTimeout(entry.timer);
    delete entry.timer;
    delete entry.expires;
  }
  function close(handle: PhysicalWatchHandle) {
    const task = handle.close().then(
      () => {
        counts.acknowledgedCloses++;
      },
      (error) => {
        counts.errors++;
        closeFailure ??= asError(error);
      },
    );
    closing.add(task);
    void task.then(() => closing.delete(task));
  }
  function retire(entry: Entry, error?: NodeJS.ErrnoException) {
    if (entry.retired) return;
    entry.retired = true;
    unpark(entry);
    const group = entries.get(entry.path);
    group?.delete(entry);
    if (!group?.size) entries.delete(entry.path);
    if (entry.handle) close(entry.handle);
    if (error) {
      counts.errors++;
      for (const sub of entry.subscribers) sub.fail(error);
    }
  }
  function evict(entry: Entry) {
    counts.evictions++;
    retire(entry);
  }
  function unused(entry: Entry) {
    if (entry.retired || entry.subscribers.size) return;
    if (!entry.handle || idleMs <= 0 || stopped) {
      retire(entry);
      return;
    }
    idle.add(entry);
    entry.expires = clock.now() + idleMs;
    entry.timer = clock.setTimeout(() => evict(entry), idleMs);
    entry.timer.unref();
    if (idle.size > 64)
      for (const oldest of idle) {
        evict(oldest);
        break;
      }
  }
  function attach(entry: Entry, sub: Subscriber) {
    sub.entry = entry;
    entry.subscribers.add(sub);
    if (entry.handle) sub.ready();
  }
  async function open(entry: Entry) {
    const { path, recursive } = entry;
    const sink: PhysicalWatchSink = {
      onEvent(event) {
        for (const sub of entry.subscribers) {
          if (!sub.recursive && recursive && event.filename?.includes(sep)) continue;
          sub.deliver(event);
        }
      },
      onError(error) {
        retire(entry, error);
      },
    };
    try {
      let handle: PhysicalWatchHandle;
      try {
        handle = await driver.open({ path, recursive }, sink);
      } catch (error) {
        const { code } = asError(error);
        if (entry.retired || (code !== 'EMFILE' && code !== 'ENOSPC')) throw error;
        for (const parked of idle) evict(parked);
        await Promise.all(closing);
        if (entry.retired) return;
        handle = await driver.open({ path, recursive }, sink);
      }
      counts.opens++;
      if (entry.retired) {
        close(handle);
        return;
      }
      entry.handle = handle;
      for (const sub of entry.subscribers) sub.ready();
      if (recursive)
        for (const previous of entries.get(path) ?? []) {
          if (previous === entry) continue;
          for (const sub of previous.subscribers) {
            attach(entry, sub);
            sub.deliver(overflow);
          }
          previous.subscribers.clear();
          retire(previous);
        }
    } catch (error) {
      if (recursive && !entry.retired && entries.get(path)?.size === 2) counts.upgradeFailures++;
      retire(entry, asError(error));
    }
  }
  async function join(request: PhysicalWatchRequest, sub: Subscriber) {
    const path = resolve(request.path);
    const { recursive } = request;
    if (recursive && path === parse(path).root) throw new Error('Recursive root watch refused');
    let identity: string;
    try {
      const info = await inspect(path);
      identity = [info.dev, info.ino, info.isDirectory()].join(':');
    } catch (error) {
      if (subscribers.has(sub)) for (const previous of entries.get(path) ?? []) retire(previous, asError(error));
      throw error;
    }
    if (!subscribers.has(sub)) return;
    const group = entries.get(path) ?? new Set<Entry>();
    for (const entry of group) {
      if (entry.identity !== identity) retire(entry, new Error('Watch target replaced'));
      else if (entry.expires !== undefined && entry.expires <= clock.now()) evict(entry);
    }
    const shared = [...group].find((entry) => entry.recursive === recursive || (!recursive && entry.handle));
    const compatible = shared ?? (!recursive ? [...group][0] : undefined);
    if (compatible) {
      if (idle.has(compatible)) {
        counts.idleHits++;
        unpark(compatible);
      } else counts.sharedHits++;
      attach(compatible, sub);
      return;
    }
    const entry: Entry = { path, recursive, identity, subscribers: new Set(), retired: false };
    entries.set(path, group);
    group.add(entry);
    attach(entry, sub);
    const task = open(entry);
    opening.add(task);
    void task.then(() => opening.delete(task));
  }
  function acquire(
    request: PhysicalWatchRequest,
    sink: PhysicalWatchSink,
    signal?: AbortSignal,
  ): Promise<{ release(): void }> {
    return new Promise((resolve, reject) => {
      if (stopped) throw new Error('Watch registry shut down');
      if (signal?.aborted) throw aborted();
      let ready = false;
      const queue: PhysicalEvent[] = [];
      let draining = false;
      async function drain() {
        while (queue.length) {
          try {
            await Promise.resolve(sink.onEvent(queue.shift()!));
          } catch {
            counts.errors++;
          }
        }
        draining = false;
      }
      function release() {
        if (!subscribers.delete(sub)) return;
        signal?.removeEventListener('abort', abort);
        queue.length = 0;
        if (sub.entry) {
          sub.entry.subscribers.delete(sub);
          unused(sub.entry);
          delete sub.entry;
        }
      }
      function abort() {
        sub.fail(aborted());
      }
      const sub: Subscriber = {
        recursive: request.recursive,
        ready() {
          ready = true;
          resolve({ release });
        },
        fail(error) {
          if (!subscribers.has(sub)) return;
          release();
          if (!ready) reject(error);
          else
            void Promise.resolve()
              .then(() => sink.onError(error))
              .catch(() => {
                counts.errors++;
              });
        },
        deliver(event) {
          if (queue.length >= 256) queue.splice(0, queue.length, overflow);
          else queue.push(event);
          if (!draining) {
            draining = true;
            queueMicrotask(() => void drain());
          }
        },
      };
      subscribers.add(sub);
      signal?.addEventListener('abort', abort, { once: true });
      void join(request, sub).catch((error) => sub.fail(asError(error)));
    });
  }
  const directoryWatch: DirectoryWatch = async function* (path, { recursive = false, signal }) {
    let next = Promise.withResolvers<PhysicalEvent>();
    let consumed = Promise.withResolvers<void>();
    let failure: Error | undefined;
    const lease = await acquire(
      { path, recursive },
      {
        onEvent(event) {
          next.resolve(event);
          return consumed.promise;
        },
        onError(error) {
          failure = error;
          next.resolve(overflow);
        },
      },
      signal,
    );
    try {
      while (true) {
        const event = await next.promise;
        if (failure) throw failure;
        yield { filename: event.filename };
        if (failure) throw failure;
        next = Promise.withResolvers<PhysicalEvent>();
        consumed.resolve();
        consumed = Promise.withResolvers<void>();
      }
    } finally {
      lease.release();
      consumed.resolve();
    }
  };
  async function shutdown() {
    stopped = true;
    for (const sub of subscribers) sub.fail(aborted());
    for (const entry of idle) retire(entry);
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = clock.setTimeout(
        () => reject(new Error('Directory watch shutdown timed out')),
        options.shutdownMs ?? 5000,
      );
    });
    const drain = async () => {
      await Promise.all(opening);
      await Promise.all(closing);
    };
    try {
      await Promise.race([drain(), deadline]);
    } finally {
      try {
        await Promise.race([driver.shutdown(), deadline]);
      } finally {
        if (timer) clock.clearTimeout(timer);
      }
    }
    if (closeFailure) throw closeFailure;
  }
  return {
    acquire,
    directoryWatch,
    shutdown: () => (shutdownPromise ??= shutdown()),
    stats() {
      let physicalActive = 0;
      for (const group of entries.values())
        for (const entry of group) if (entry.handle && entry.subscribers.size) physicalActive++;
      return {
        ...counts,
        logicalSubscriptions: subscribers.size,
        pendingOpens: opening.size,
        physicalActive,
        physicalIdle: idle.size,
        physicalClosing: closing.size,
      };
    },
  };
}
