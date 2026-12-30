/**
 * Node worker_threads, query path/stat, and runtime metrics host adapters
 * for @agimon-ai/po-logsink.
 *
 * Isolates Node builtin imports inside src/bin/ so src/api/* stays free of
 * direct Node module imports while preserving existing public signatures,
 * worker lifecycle/termination/timeout/abort semantics, and CJS/ESM bundles.
 */

import { stat, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { constants, monitorEventLoopDelay, performance, PerformanceObserver } from 'node:perf_hooks';
import { getHeapSpaceStatistics, getHeapStatistics } from 'node:v8';
import { parentPort, Worker, workerData } from 'node:worker_threads';

import type { PoRuntimeMetricsService } from '@agimon-ai/po-contract';
import { Data, Effect } from 'effect';

class RuntimeMetricsError extends Data.TaggedError('RuntimeMetricsError')<{ readonly cause: unknown }> {}

export interface LogWorkerOptions {
  workerData?: unknown;
  execArgv?: string[];
}

export interface LogWorker {
  on(event: 'message', listener: (message: unknown) => void): unknown;
  once(event: 'error', listener: (error: unknown) => void): unknown;
  once(event: 'exit', listener: (code: number) => void): unknown;
  postMessage(message: unknown): void;
  terminate(): Promise<number>;
}

export type LogWorkerFactory = (url: URL, options: LogWorkerOptions) => LogWorker;

export interface LogWorkerParentPort {
  on(event: 'message', listener: (message: unknown) => void): unknown;
  once(event: 'close', listener: () => void): unknown;
  postMessage(message: unknown): void;
}

export function createNodeWorkerFactory(): LogWorkerFactory {
  return (url, options) => new Worker(url, options) as unknown as LogWorker;
}

export function getNodeWorkerThread(): { parentPort: LogWorkerParentPort | null; workerData: unknown } {
  return { parentPort, workerData };
}

export const nodeQueryPath = {
  isAbsolute: (filePath: string): boolean => path.isAbsolute(filePath),
  join: (...segments: string[]): string => path.join(...segments),
};

export function nodeQueryStatBigInt(filePath: string): Promise<{ ino: bigint; birthtimeNs: bigint }> {
  return stat(filePath, { bigint: true });
}

const GC_KINDS: Record<number, 'major' | 'minor' | 'incremental' | 'weakcb'> = {
  [constants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
  [constants.NODE_PERFORMANCE_GC_MINOR]: 'minor',
  [constants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental',
  [constants.NODE_PERFORMANCE_GC_WEAKCB]: 'weakcb',
};

export function createNodeRuntimeMetrics(): PoRuntimeMetricsService {
  return {
    cpuUsage: () => process.cpuUsage(),
    activeResources: () => process.getActiveResourcesInfo(),
    listenerCount: () => process.eventNames().reduce<number>((n, event) => n + process.listenerCount(event), 0),
    eventLoopUtilization: (current, previous) => performance.eventLoopUtilization(current, previous),
    observeGc: (onEntry) =>
      Effect.acquireRelease(
        Effect.try({
          try: () => {
            const observer = new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                const { detail } = entry as { detail?: { kind?: number } };
                const kind = detail?.kind === undefined ? undefined : GC_KINDS[detail.kind];
                onEntry({
                  duration: entry.duration,
                  major: detail?.kind === constants.NODE_PERFORMANCE_GC_MAJOR,
                  ...(kind === undefined ? {} : { kind }),
                });
              }
            });
            observer.observe({ entryTypes: ['gc'] });
            return observer;
          },
          catch: (cause) => new RuntimeMetricsError({ cause }),
        }),
        (observer) => Effect.sync(() => observer.disconnect()),
      ).pipe(Effect.asVoid),
    eventLoopDelay: (resolution) =>
      Effect.acquireRelease(
        Effect.try({
          try: () => {
            const histogram = monitorEventLoopDelay({ resolution });
            histogram.enable();
            return histogram;
          },
          catch: (cause) => new RuntimeMetricsError({ cause }),
        }),
        (histogram) => Effect.sync(() => histogram.disable()),
      ),
    heapStats() {
      const stats = getHeapStatistics();
      return {
        largeObjectBytes:
          getHeapSpaceStatistics().find((space) => space.space_name === 'large_object_space')?.space_used_size ?? 0,
        heapSizeLimit: stats.heap_size_limit,
        usedHeapSize: stats.used_heap_size,
        totalHeapSize: stats.total_heap_size,
      };
    },
    memoryUsage: () => process.memoryUsage(),
  };
}

export function createQueryAbortBuffer(): SharedArrayBuffer {
  return new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
}

export function cancelQuery(buffer: SharedArrayBuffer): void {
  Atomics.store(new Int32Array(buffer), 0, 1);
}

export function queryAbortCheck(buffer: SharedArrayBuffer, deadlineAt: number): () => void {
  const flag = new Int32Array(buffer);
  return () => {
    if (Date.now() >= deadlineAt) throw new Error('Log query timed out. Narrow the filters.');
    if (Atomics.load(flag, 0)) throw new Error('Log query aborted.');
  };
}

/** Discover only existing rotation files. Worker reads must never create or retire files. */
export async function rotatedRawPaths(dir: string) {
  if (!path.isAbsolute(dir) || !(await lstat(dir)).isDirectory()) throw new Error('Invalid rotation directory');
  const names = (await readdir(dir))
    .filter((name) => /^po-raw-\d{16}\.sqlite$/.test(name))
    .sort()
    .reverse();
  return names.map((name) => path.join(dir, name));
}
export async function checkRotationFile(file: string) {
  if (!path.isAbsolute(file)) throw new Error('Expected absolute database path');
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1) throw new Error('Invalid rotation file');
}
