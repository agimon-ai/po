import { type PoLogLevel, toEffectLogLevel } from '@agimon-ai/po-contract/logging';
import { Context, Effect, References, Schema } from 'effect';

import { createNodeLogStorageHost } from '../bin/nodeHost.js';
import {
  cancelQuery,
  createQueryAbortBuffer,
  createNodeWorkerFactory,
  nodeQueryPath,
  nodeQueryStatBigInt,
  type LogWorker,
  type LogWorkerFactory,
} from '../bin/workerHost.js';
import { LogQueryError } from '../dataTypes/LogQueryError.js';
import { LogMetricsService } from '../services/LogMetricsService.js';
import { LogQueryService } from '../services/LogQueryService.js';
import { LogSearchService } from '../services/LogSearchService.js';
import { type LogStorageHost, LogStorageService } from '../services/LogStorageService.js';
import { LogUsageService } from '../services/LogUsageService.js';
import type { LogQueryPage, QueryFilters } from '../types/log.types.js';
import { resolveLogSinkMinimumLogLevel } from '../utils/logger.js';
import {
  normalizeLogSearch,
  parseLogQueryInput,
  type LogQueryInputs,
  type LogQueryJson,
  type LogQueryMethod,
  type LogQueryResults,
} from './queryContracts.js';

const QUERY_TIMEOUT_MS = 30_000;
const OUTER_TIMEOUT_MS = 25_000;
const MAX_RESULT_CHARACTERS = 1_000_000;
const DEFAULT_PAGE_LIMIT = 100;
const READER_CLOSED = 'Log query reader is closed.';
const STORE_ID_LENGTH = 32;

/** Pure identity resolution. Unlike collector resolution, this never creates a global directory. */
export function resolveGlobalLogQueryDbPath(homeDirectory: string): string {
  if (!nodeQueryPath.isAbsolute(homeDirectory)) throw new Error('Log query homeDirectory must be an absolute path.');
  return nodeQueryPath.join(homeDirectory, '.po-logsink', 'global', 'session.db');
}

/**
 * An opaque id for one database file, so two hosts reading the same file can be recognized as one store.
 *
 * Derived from the file's own identity rather than its path or contents: a path repeats across machines, and an
 * id kept in or beside the database would follow a copied home directory to another machine. Never writes, and
 * answers undefined when there is no database to identify.
 */
export async function resolveLogStoreId(dbPath: string): Promise<string | undefined> {
  if (!nodeQueryPath.isAbsolute(dbPath)) throw new Error('Log store dbPath must be an absolute path.');
  const stat = await nodeQueryStatBigInt(dbPath).catch((error: unknown) => {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!stat) return undefined;
  const { ino, birthtimeNs } = stat;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`po-log-store:${ino}:${birthtimeNs}`));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return hex.slice(0, STORE_ID_LENGTH);
}

export interface LogQueryReader {
  status(signal?: AbortSignal): Promise<LogQueryResults['status']>;
  search(input: LogQueryInputs['search'], signal?: AbortSignal): Promise<LogQueryResults['search']>;
  agentIssues(input: LogQueryInputs['agentIssues'], signal?: AbortSignal): Promise<LogQueryResults['agentIssues']>;
  trace(input: LogQueryInputs['trace'], signal?: AbortSignal): Promise<LogQueryResults['trace']>;
  stats(input: LogQueryInputs['stats'], signal?: AbortSignal): Promise<LogQueryResults['stats']>;
  services(input: LogQueryInputs['services'], signal?: AbortSignal): Promise<LogQueryResults['services']>;
  metrics(input: LogQueryInputs['metrics'], signal?: AbortSignal): Promise<LogQueryResults['metrics']>;
  usage(input: LogQueryInputs['usage'], signal?: AbortSignal): Promise<LogQueryResults['usage']>;
  close(): Promise<void>;
}

export interface AsyncLogQueryReaderOptions {
  readonly rotation?: { shardDirectory: string; metricsPath: string };
  /** Opt in only after the collector has verified coverage. Never migrates the database. */
  readonly readRollups?: boolean;
  dbPath: string;
  minimumLogLevel?: PoLogLevel;
  workerFactory?: LogWorkerFactory;
  /** Optional host-injected Effect runner for bridging worker callbacks to Promises. */
  readonly runEffect?: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
}

const jsonStringCodec = Schema.fromJsonString(Schema.Unknown);
const encodeJsonString = Schema.encodeSync(jsonStringCodec);
const decodeJsonString = Schema.decodeSync(jsonStringCodec);
const decodeDateFromString = Schema.decodeSync(Schema.DateFromString);

function jsonResult<T>(value: T): LogQueryJson<T> {
  const json = encodeJsonString(value);
  if (json.length > MAX_RESULT_CHARACTERS)
    throw new LogQueryError({
      code: 'query-error',
      message: 'Log query result is too large. Narrow the filters or lower the limit.',
    });
  return decodeJsonString(json) as LogQueryJson<T>;
}

function dateFilters<T extends { startTime?: string; endTime?: string }>(input: T) {
  const { startTime, endTime, ...rest } = input;
  return {
    ...rest,
    ...(startTime ? { startTime: decodeDateFromString(startTime) } : {}),
    ...(endTime ? { endTime: decodeDateFromString(endTime) } : {}),
  };
}

// NOTE: Live offsets can shift under ingestion. Use snapshot-backed cursors if stable traversal becomes required.
function pagination(offset: number, limit: number, hasMore: boolean): LogQueryPage {
  return { offset, limit, hasMore, nextOffset: hasMore ? offset + limit : null };
}

/** Direct reader for the worker and embedded consumers. Agent hosts should use the asynchronous factory. */
export function createLogQueryReader(options: { dbPath: string; storageHost?: LogStorageHost }): LogQueryReader {
  if (!nodeQueryPath.isAbsolute(options.dbPath)) throw new Error('Log query dbPath must be an absolute path.');
  const storage = new LogStorageService(options.storageHost ?? createNodeLogStorageHost());
  const query = new LogQueryService(storage);
  const search = new LogSearchService(storage);
  const metrics = new LogMetricsService(storage);
  const usage = new LogUsageService(storage);
  let opening: Promise<void> | undefined;
  let closed = false;

  const available = async (signal?: AbortSignal): Promise<void> => {
    signal?.throwIfAborted();
    if (closed) throw new LogQueryError({ code: 'query-error', message: READER_CLOSED });
    opening ??= storage.openReadOnlyDatabase(options.dbPath).catch((error: unknown) => {
      opening = undefined;
      const missing = typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
      throw new LogQueryError({
        code: missing ? 'missing-database' : 'query-error',
        message: missing
          ? 'No retained log database is available.'
          : `Cannot read log database: ${error instanceof Error ? error.message : String(error)}`,
        cause: error,
      });
    });
    await opening;
    signal?.throwIfAborted();
    if (closed) throw new LogQueryError({ code: 'query-error', message: READER_CLOSED });
  };
  const execute = async <K extends LogQueryMethod>(
    method: K,
    raw: unknown,
    signal: AbortSignal | undefined,
    read: (input: LogQueryInputs[K]) => Promise<LogQueryResults[K]>,
  ): Promise<LogQueryResults[K]> => {
    const input = parseLogQueryInput(method, raw);
    await available(signal);
    const result = await read(input);
    signal?.throwIfAborted();
    if (closed) throw new LogQueryError({ code: 'query-error', message: READER_CLOSED });
    return result;
  };

  return {
    async status(signal) {
      try {
        await available(signal);
        return { available: true };
      } catch (error) {
        if (error instanceof LogQueryError && error.code === 'missing-database')
          return { available: false, reason: 'missing-database' };
        throw error;
      }
    },
    search: (input, signal) =>
      execute('search', input, signal, async (parsed) => {
        const { query: text, mode: _mode, order, ...filters } = dateFilters(normalizeLogSearch(parsed));
        const options = filters as QueryFilters & { includeTotal: boolean };
        if (text) {
          const result = await search.searchLogsPaginated(text, { ...options, order }, filters.limit);
          return { ...result, mode: 'fts', count: result.results.length, results: jsonResult(result.results) };
        }
        if (order === 'relevance') throw new Error('Relevance requires a text query.');
        const { logs, ...page } = await query.queryLogs({ ...options, order });
        return { ...page, mode: 'filter', count: logs.length, results: jsonResult(logs) };
      }),
    agentIssues: (input, signal) =>
      execute('agentIssues', input, signal, async (parsed) => {
        const { limit = DEFAULT_PAGE_LIMIT, offset = 0, scanLimit = 50_000, ...filters } = dateFilters(parsed);
        const report = await query.analyzeAgentIssues(filters, { sampleLimit: limit, sampleOffset: offset, scanLimit });
        return jsonResult({
          ...report,
          pagination: pagination(offset, limit, offset + report.issues.length < report.uniqueIncidents),
        });
      }),
    trace: (input, signal) =>
      execute('trace', input, signal, async (parsed) => {
        const { traceId, limit = DEFAULT_PAGE_LIMIT, offset = 0, ...filters } = dateFilters(parsed);
        const timeline = await query.getTraceTimeline(traceId, { ...filters, offset }, limit + 1);
        return {
          traceId,
          count: Math.min(timeline.length, limit),
          truncated: timeline.length > limit,
          timeline: jsonResult(timeline.slice(0, limit)),
          pagination: pagination(offset, limit, timeline.length > limit),
        };
      }),
    stats: (input, signal) =>
      execute('stats', input, signal, async (parsed) => {
        const {
          groupBy = 'both',
          signalType = 'log',
          limit = DEFAULT_PAGE_LIMIT,
          offset = 0,
          ...filters
        } = dateFilters(parsed);
        const statistics = await query.getStatistics(undefined, groupBy, signalType, filters);
        return jsonResult({
          groupBy,
          signalType,
          totalEntries: statistics.reduce((total, row) => total + row.count, 0),
          statistics: statistics.slice(offset, offset + limit),
          pagination: pagination(offset, limit, offset + limit < statistics.length),
        });
      }),
    services: (input, signal) =>
      execute('services', input, signal, async (parsed) => {
        const { limit = DEFAULT_PAGE_LIMIT, offset = 0, ...filters } = dateFilters(parsed);
        const services = await query.getActiveServices({ ...filters, offset }, limit + 1);
        return jsonResult({
          count: Math.min(services.length, limit),
          truncated: services.length > limit,
          services: services.slice(0, limit),
          pagination: pagination(offset, limit, services.length > limit),
        });
      }),
    metrics: (input, signal) =>
      execute('metrics', input, signal, async (parsed) => {
        const {
          groupBy,
          sort,
          toolSort,
          limit,
          offset,
          toolLimit,
          toolOffset,
          timelineLimit = DEFAULT_PAGE_LIMIT,
          timelineOffset,
          period,
          bucket,
          ...filters
        } = dateFilters(parsed);
        return jsonResult(
          await metrics.getMetrics(filters, {
            groupBy,
            sort,
            toolSort,
            limit,
            offset,
            toolLimit,
            toolOffset,
            timelineLimit,
            timelineOffset,
            period,
            bucket,
          }),
        );
      }),
    usage: (input, signal) =>
      execute('usage', input, signal, async (parsed) => {
        const { sort, order, limit = DEFAULT_PAGE_LIMIT, offset = 0, ...filters } = dateFilters(parsed);
        return jsonResult(await usage.getUsage(filters, { sort, order, limit, offset }));
      }),
    async close() {
      if (closed) return;
      closed = true;
      try {
        await opening;
      } finally {
        await storage.disconnect();
      }
    },
  };
}

export interface LogQueryWorkerRequest {
  abortBuffer: SharedArrayBuffer;
  deadlineAt: number;
  id: number;
  method: LogQueryMethod;
  input: unknown;
}
export type LogQueryWorkerResponse =
  | { id: number; ok: true; result: LogQueryResults[LogQueryMethod] }
  | { id: number; ok: false; error: string; code: 'missing-database' | 'query-error' };

function isLogQueryWorkerResponse(value: unknown): value is LogQueryWorkerResponse {
  if (typeof value !== 'object' || value === null) return false;
  const response = value as Record<string, unknown>;
  if (typeof response.id !== 'number' || !Number.isSafeInteger(response.id)) return false;
  if (response.ok === true) return 'result' in response;
  if (response.ok === false) {
    return (
      typeof response.error === 'string' && (response.code === 'missing-database' || response.code === 'query-error')
    );
  }
  return false;
}

/** Lazy worker-backed reader. Keep queued work on the host so a quarantined worker never owns unrelated requests. */
export function createAsyncLogQueryReader(options: AsyncLogQueryReaderOptions): LogQueryReader {
  if (!nodeQueryPath.isAbsolute(options.dbPath)) throw new Error('Log query dbPath must be an absolute path.');
  const minimumLogLevel = resolveLogSinkMinimumLogLevel({ minimumLogLevel: options.minimumLogLevel });
  const runEffect =
    options.runEffect ??
    Effect.runPromiseWith(Context.make(References.MinimumLogLevel, toEffectLogLevel(minimumLogLevel)));
  let worker: LogWorker | undefined;
  let closed = false;
  let nextId = 1;
  interface Pending {
    message: LogQueryWorkerRequest;
    resolve(value: LogQueryResults[LogQueryMethod]): void;
    reject(error: unknown): void;
    cleanup(): void;
  }
  const pending = new Map<number, Pending>();
  let active: Pending | undefined;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const terminating = new Set<Promise<number>>();
  const retire = (): void => {
    clearTimeout(grace);
    active = undefined;
    const old = worker;
    worker = undefined;
    if (!old) return;
    const termination = old.terminate();
    terminating.add(termination);
    void termination.then(() => {
      terminating.delete(termination);
      dispatch();
    }, stop);
  };
  function stop(error: unknown): void {
    closed = true;
    for (const request of pending.values()) {
      cancelQuery(request.message.abortBuffer);
      request.cleanup();
      request.reject(error);
    }
    pending.clear();
    retire();
  }
  function dispatch(): void {
    // At most one replacement alongside an unresponsive native call.
    if (active || closed || terminating.size >= 2) return;
    const request = pending.values().next().value;
    if (!request) return;
    active = request;
    try {
      if (!worker) {
        const instance = (options.workerFactory ?? createNodeWorkerFactory())(
          new URL('./api/queryWorker.mjs', import.meta.url),
          {
            workerData: {
              dbPath: options.dbPath,
              ...(options.rotation ? { rotation: options.rotation } : {}),
              minimumLogLevel,
              ...(options.readRollups ? { readRollups: true } : {}),
            },
            execArgv: [],
          },
        );
        worker = instance;
        instance.on('message', (response) => {
          if (
            instance !== worker ||
            !active ||
            !isLogQueryWorkerResponse(response) ||
            response.id !== active.message.id
          )
            return;
          const finished = active;
          active = undefined;
          clearTimeout(grace);
          if (pending.delete(response.id)) {
            finished.cleanup();
            if (Date.now() >= finished.message.deadlineAt) {
              cancelQuery(finished.message.abortBuffer);
              finished.reject(timeoutError());
            } else if (response.ok) finished.resolve(response.result);
            else finished.reject(new LogQueryError({ code: response.code, message: response.error }));
          }
          dispatch();
        });
        instance.once('error', (error) => {
          if (instance === worker) stop(error);
        });
        instance.once('exit', (code) => {
          if (instance === worker)
            stop(
              new LogQueryError({
                code: 'query-error',
                message: 'Log query worker exited unexpectedly (' + code + ').',
              }),
            );
        });
      }
      worker.postMessage(request.message);
    } catch (error) {
      stop(error);
    }
  }
  const timeoutError = () =>
    new LogQueryError({ code: 'query-error', message: 'Log query timed out. Narrow the filters.' });
  const read = <K extends LogQueryMethod>(
    method: K,
    raw: unknown,
    signal?: AbortSignal,
  ): Promise<LogQueryResults[K]> => {
    const callerDeadline = (signal as (AbortSignal & { deadlineAt?: number }) | undefined)?.deadlineAt;
    const deadlineAt = Math.min(Date.now() + Math.min(QUERY_TIMEOUT_MS, OUTER_TIMEOUT_MS), callerDeadline ?? Infinity);
    return runEffect(
      Effect.callback<LogQueryResults[K], LogQueryError>((resume) => {
        const input = parseLogQueryInput(method, raw);
        signal?.throwIfAborted();
        if (closed) return resume(Effect.fail(new LogQueryError({ code: 'query-error', message: READER_CLOSED })));
        if (!(deadlineAt > Date.now())) return resume(Effect.fail(timeoutError()));
        const id = nextId++;
        const abortBuffer = createQueryAbortBuffer();
        const cancel = (error?: unknown): void => {
          const request = pending.get(id);
          if (!request) return;
          pending.delete(id);
          cancelQuery(abortBuffer);
          request.cleanup();
          if (active === request)
            grace = setTimeout(() => {
              retire();
              dispatch();
            }, 250);
          if (error !== undefined) request.reject(error);
        };
        const aborted = () => cancel(signal?.reason ?? new Error('Log query aborted.'));
        const timer = setTimeout(() => cancel(timeoutError()), deadlineAt - Date.now());
        pending.set(id, {
          message: { id, method, input, deadlineAt, abortBuffer },
          resolve: (value) => resume(Effect.succeed(value as LogQueryResults[K])),
          reject: (error) => resume(error instanceof LogQueryError ? Effect.fail(error) : Effect.die(error)),
          cleanup() {
            clearTimeout(timer);
            signal?.removeEventListener('abort', aborted);
          },
        });
        signal?.addEventListener('abort', aborted, { once: true });
        dispatch();
        return Effect.sync(() => cancel());
      }),
    );
  };
  return {
    status: (signal) => read('status', {}, signal),
    search: (input, signal) => read('search', input, signal),
    agentIssues: (input, signal) => read('agentIssues', input, signal),
    trace: (input, signal) => read('trace', input, signal),
    stats: (input, signal) => read('stats', input, signal),
    services: (input, signal) => read('services', input, signal),
    metrics: (input, signal) => read('metrics', input, signal),
    usage: (input, signal) => read('usage', input, signal),
    async close() {
      stop(new LogQueryError({ code: 'query-error', message: READER_CLOSED }));
      await Promise.all(terminating);
    },
  };
}
