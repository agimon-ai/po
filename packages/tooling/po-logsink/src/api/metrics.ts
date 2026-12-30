/**
 * Programmatic metrics access for embedding consumers (TUI overlays, dashboards).
 *
 * DESIGN PATTERNS:
 * - Thin factory over the DI container so callers never touch the Effect runtime
 * - Reader owns the database handle for its lifetime, so repeated polls reuse
 *   one connection instead of reopening the file on every refresh
 *
 * AVOID:
 * - Exposing the container or storage service to consumers
 * - Opening the database per call
 */
import { type PoLogLevel, toEffectLogLevel } from '@agimon-ai/po-contract/logging';
import { Context, Effect, Layer, References } from 'effect';

import { createNodeLogSinkHost } from '../bin/nodeHost.js';
import { createNodeWorkerFactory, type LogWorker, type LogWorkerFactory } from '../bin/workerHost.js';
import { createContainer, LogMetricsServiceTag, LogSinkHostTag, LogStorageServiceTag } from '../container/index.js';
import { LogQueryError } from '../dataTypes/LogQueryError.js';
import type { LogStorageHost } from '../services/LogStorageService.js';
import type {
  LogMetricsBucket,
  LogMetricsFilters,
  LogMetricsGroupBy,
  LogMetricsPeriod,
  LogMetricsReport,
  LogMetricsSort,
  ToolMetricsSort,
} from '../types/log.types.js';
import { resolveLogSinkMinimumLogLevel } from '../utils/logger.js';
import { type LogSinkConfigHost, resolveLogSinkInstance } from '../utils/logSinkConfig.js';

export interface LogMetricsReaderOptions {
  /**
   * Explicit database file. When omitted the sink instance is resolved from
   * `cwd`, matching what the `logs` CLI reads; pass LOG_SINK_GLOBAL_DB_PATH to
   * force the global sink.
   */
  dbPath?: string;
  /** Directory used to resolve the sink instance. Defaults to process.cwd(). */
  cwd?: string;
  host?: LogSinkConfigHost;
  storageHost?: LogStorageHost;
  inMemory?: boolean;
  minimumLogLevel?: PoLogLevel;
}

export interface LogMetricsQueryOptions {
  groupBy?: LogMetricsGroupBy;
  sort?: LogMetricsSort;
  toolSort?: ToolMetricsSort;
  limit?: number;
  toolLimit?: number;
  period?: LogMetricsPeriod;
  bucket?: LogMetricsBucket;
}

export interface LogMetricsReader {
  /** Absolute path of the database being read. */
  readonly dbPath: string;
  getMetrics(filters?: LogMetricsFilters, options?: LogMetricsQueryOptions): Promise<LogMetricsReport>;
  close(): Promise<void>;
}

/**
 * Opens a metrics reader over an existing log-sink database.
 *
 * The database is opened lazily on the first `getMetrics` call, so constructing
 * a reader for a sink that has never run does not create an empty file.
 */
export function createLogMetricsReader(options: LogMetricsReaderOptions = {}): LogMetricsReader {
  const dbPath = options.dbPath ?? resolveLogSinkInstance({ cwd: options.cwd, host: options.host }).dbPath;
  const nodeHost = createNodeLogSinkHost();
  const container = createContainer(
    Layer.succeed(LogSinkHostTag, options.storageHost ? { ...nodeHost, storage: options.storageHost } : nodeHost),
  );
  const storage = container.get(LogStorageServiceTag);
  const metrics = container.get(LogMetricsServiceTag);
  let opened = false;

  return {
    dbPath,
    async getMetrics(filters = {}, queryOptions = {}) {
      if (!opened) {
        await storage.initializeDatabase(dbPath, options.inMemory ?? false);
        opened = true;
      }
      return metrics.getMetrics(filters, queryOptions);
    },
    async close() {
      if (!opened) return;
      opened = false;
      await storage.disconnect();
    },
  };
}

/** One-shot convenience for callers that do not poll. */
export async function readLogMetrics(
  readerOptions: LogMetricsReaderOptions = {},
  filters: LogMetricsFilters = {},
  queryOptions: LogMetricsQueryOptions = {},
): Promise<LogMetricsReport> {
  const reader = createLogMetricsReader(readerOptions);
  try {
    return await reader.getMetrics(filters, queryOptions);
  } finally {
    await reader.close();
  }
}

export interface AsyncLogMetricsReaderOptions extends LogMetricsReaderOptions {
  /** Advanced override for hosts and tests. Defaults to a dedicated Node worker. */
  workerFactory?: LogWorkerFactory;
  /** Optional host-injected Effect runner for bridging worker callbacks to Promises. */
  readonly runEffect?: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
}

export interface AsyncLogMetricsReader {
  /** Absolute path of the database being read. */
  readonly dbPath: string;
  getMetrics(filters?: LogMetricsFilters, options?: LogMetricsQueryOptions): Promise<LogMetricsReport>;
  close(): Promise<void>;
}

export interface LogMetricsWorkerOptions {
  dbPath: string;
  inMemory: boolean;
  minimumLogLevel?: PoLogLevel;
}

export type LogMetricsWorkerRequest =
  | {
      id: number;
      kind: 'metrics';
      filters: LogMetricsFilters;
      options: LogMetricsQueryOptions;
    }
  | { id: number; kind: 'close' };

export type LogMetricsWorkerResponse =
  | { id: number; kind: 'metrics'; ok: true; report: LogMetricsReport }
  | { id: number; kind: 'metrics'; ok: false; error: string }
  | { id: number; kind: 'closed'; ok: true }
  | { id: number; kind: 'closed'; ok: false; error: string };

interface PendingMetricsRequest {
  resolve(report: LogMetricsReport): void;
  reject(error: LogQueryError): void;
}

function isWorkerResponse(value: unknown): value is LogMetricsWorkerResponse {
  if (!value || typeof value !== 'object') return false;
  const response = value as Record<string, unknown>;
  return typeof response.id === 'number' && typeof response.kind === 'string' && typeof response.ok === 'boolean';
}

function toLogQueryError(error: unknown): LogQueryError {
  if (error instanceof LogQueryError) return error;
  const cause = error instanceof Error ? error : new Error(String(error));
  return new LogQueryError({ code: 'query-error', message: cause.message, cause });
}

/**
 * Opens a lazy metrics reader whose SQLite work runs in a dedicated worker.
 * Repeated calls reuse both the worker and its database connection.
 */
export function createAsyncLogMetricsReader(options: AsyncLogMetricsReaderOptions = {}): AsyncLogMetricsReader {
  const dbPath = options.dbPath ?? resolveLogSinkInstance({ cwd: options.cwd, host: options.host }).dbPath;
  const minimumLogLevel = resolveLogSinkMinimumLogLevel({
    minimumLogLevel: options.minimumLogLevel,
    env: options.host?.env,
  });
  const workerFactory = options.workerFactory ?? createNodeWorkerFactory();
  const runEffect =
    options.runEffect ??
    Effect.runPromiseWith(Context.make(References.MinimumLogLevel, toEffectLogLevel(minimumLogLevel)));
  const pending = new Map<number, PendingMetricsRequest>();
  const closeWaiters = new Map<number, { resolve(): void; reject(error: LogQueryError): void }>();
  let worker: LogWorker | undefined;
  let nextRequestId = 1;
  let closed = false;
  let workerFailure: LogQueryError | undefined;

  const rejectPending = (error: LogQueryError): void => {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    for (const waiter of closeWaiters.values()) waiter.reject(error);
    closeWaiters.clear();
  };

  const getWorker = (): LogWorker => {
    if (closed) throw new LogQueryError({ code: 'query-error', message: 'Async log metrics reader is closed.' });
    if (workerFailure) throw workerFailure;
    if (worker) return worker;

    const created = workerFactory(new URL('./api/metricsWorker.mjs', import.meta.url), {
      workerData: {
        dbPath,
        inMemory: options.inMemory ?? false,
        minimumLogLevel,
      } satisfies LogMetricsWorkerOptions,
    });
    created.on('message', (message: unknown) => {
      if (!isWorkerResponse(message)) return;
      if (message.kind === 'closed') {
        const waiter = closeWaiters.get(message.id);
        if (!waiter) return;
        closeWaiters.delete(message.id);
        if (message.ok) waiter.resolve();
        else waiter.reject(new LogQueryError({ code: 'query-error', message: message.error }));
        return;
      }
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      if (message.ok) request.resolve(message.report);
      else request.reject(new LogQueryError({ code: 'query-error', message: message.error }));
    });
    created.once('error', (cause) => {
      const error = toLogQueryError(cause);
      workerFailure = error;
      worker = undefined;
      rejectPending(error);
    });
    created.once('exit', (code) => {
      if (closed || workerFailure) return;
      const error = new LogQueryError({
        code: 'query-error',
        message: `Log metrics worker exited unexpectedly with code ${code}.`,
      });
      workerFailure = error;
      worker = undefined;
      rejectPending(error);
    });
    worker = created;
    return created;
  };

  return {
    dbPath,
    getMetrics(filters = {}, queryOptions = {}) {
      return runEffect(
        Effect.callback<LogMetricsReport, LogQueryError>((resume) => {
          let activeWorker: LogWorker;
          try {
            activeWorker = getWorker();
          } catch (error) {
            resume(Effect.fail(toLogQueryError(error)));
            return;
          }
          const id = nextRequestId++;
          pending.set(id, {
            resolve: (value) => resume(Effect.succeed(value)),
            reject: (error) => resume(Effect.fail(error)),
          });
          try {
            activeWorker.postMessage({
              id,
              kind: 'metrics',
              filters,
              options: queryOptions,
            } satisfies LogMetricsWorkerRequest);
          } catch (error) {
            pending.delete(id);
            resume(Effect.fail(toLogQueryError(error)));
          }
          return Effect.sync(() => {
            pending.delete(id);
          });
        }),
      );
    },
    async close() {
      if (closed) return;
      closed = true;
      rejectPending(new LogQueryError({ code: 'query-error', message: 'Async log metrics reader was closed.' }));
      const activeWorker = worker;
      worker = undefined;
      if (!activeWorker) return;

      const id = nextRequestId++;
      await runEffect(
        Effect.callback<void, LogQueryError>((resume) => {
          closeWaiters.set(id, {
            resolve: () => resume(Effect.void),
            reject: (error) => resume(Effect.fail(error)),
          });
          try {
            activeWorker.postMessage({ id, kind: 'close' } satisfies LogMetricsWorkerRequest);
          } catch (error) {
            closeWaiters.delete(id);
            resume(Effect.fail(toLogQueryError(error)));
          }
          return Effect.sync(() => {
            closeWaiters.delete(id);
          });
        }).pipe(Effect.ensuring(Effect.promise(() => activeWorker.terminate()))),
      );
    },
  };
}

/** One-shot worker-backed convenience for callers that do not poll. */
export async function readLogMetricsAsync(
  readerOptions: AsyncLogMetricsReaderOptions = {},
  filters: LogMetricsFilters = {},
  queryOptions: LogMetricsQueryOptions = {},
): Promise<LogMetricsReport> {
  const reader = createAsyncLogMetricsReader(readerOptions);
  try {
    return await reader.getMetrics(filters, queryOptions);
  } finally {
    await reader.close();
  }
}
