/**
 * Historical metrics access for the host API and the `SPC h l` overlay.
 *
 * Two modes:
 * - Admitted-read mode (`homeDirectory` or `dbPath` supplied): pure global HTTP discovery
 *   (`resolveGlobalLogSinkPort` checking the health response dbPath),
 *   falling back to a per-request read-only `createAsyncLogQueryReader({ dbPath })` closed in
 *   `finally` with a 25s timeout ceiling. Zero config walks, zero directory creation, and an
 *   aborted or timed-out read never poisons subsequent requests.
 * - Legacy mode (neither `homeDirectory` nor `dbPath` supplied): preserves the published
 *   `MetricsSource` contract and `cwd` default for TUI/CLI callers.
 */
import {
  createAsyncLogMetricsReader,
  createAsyncLogQueryReader,
  resolveGlobalLogQueryDbPath,
  resolveLogStoreId,
  resolveGlobalLogSinkPort,
  resolveLogSinkInstance,
  resolveLogSinkPort,
  type LogMetricsReport,
} from '@agimon-ai/po-logsink';

import type {
  MetricsInstance,
  MetricsQueryParams,
  MetricsSource,
  MetricsSourceOptions,
  MetricsTransport,
} from '../../types/metricsSource';
import { DEFAULT_TOOL_LIMIT, queryHttp, TOKEN_SORT } from './http';

const WORKER_TIMEOUT_MS = 25_000;
const DEFAULT_TIMELINE_LIMIT = 1000;

interface ResolveIdentity {
  env?: Record<string, string | undefined>;
  cwd?: string;
  packageName?: string;
  serviceName?: string;
}

export async function resolveMetricsEndpoint(options: MetricsSourceOptions = {}): Promise<string | undefined> {
  // An admitted caller relays only to the daemon serving its own database, never one found from `cwd`.
  if (options.homeDirectory !== undefined || options.dbPath !== undefined) {
    if (options.homeDirectory === undefined) return undefined;
    const resolved = await resolveGlobalLogSinkPort({
      homeDirectory: options.homeDirectory,
      env: options.env,
      healthCheck: true,
      expectedDbPath: options.dbPath ?? resolveGlobalLogQueryDbPath(options.homeDirectory),
      ...(options.path === undefined ? {} : { path: options.path }),
    });
    return resolved?.endpoint;
  }
  return (await resolveLogSinkPort({ ...options, healthCheck: true }))?.endpoint;
}

function resolveInstance(
  identity: ResolveIdentity,
  onFallback: MetricsSourceOptions['onFallback'],
): MetricsInstance | undefined {
  try {
    const resolved = resolveLogSinkInstance(identity);
    return {
      scope: resolved.scope,
      dbPath: resolved.dbPath,
      ...(resolved.registeredName === undefined ? {} : { registeredName: resolved.registeredName }),
    };
  } catch {
    onFallback?.('instance');
    return undefined;
  }
}

function toQueryMetricsInput(params: MetricsQueryParams) {
  return {
    groupBy: params.groupBy,
    period: params.period,
    sort: TOKEN_SORT as 'total-tokens',
    limit: params.limit,
    toolLimit: params.toolLimit ?? DEFAULT_TOOL_LIMIT,
    timelineLimit: params.timelineLimit ?? DEFAULT_TIMELINE_LIMIT,
    ...(params.filter?.sessionId ? { sessionId: params.filter.sessionId } : {}),
    ...(params.filter?.agentName ? { agentName: params.filter.agentName } : {}),
    ...(params.filter?.model ? { model: params.filter.model } : {}),
    ...(params.filter?.provider ? { provider: params.filter.provider } : {}),
  };
}

function createAdmittedMetricsSource(options: MetricsSourceOptions): MetricsSource {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const expectedDbPath =
    options.dbPath ??
    (options.homeDirectory !== undefined ? resolveGlobalLogQueryDbPath(options.homeDirectory) : undefined);
  if (expectedDbPath === undefined) {
    throw new Error('Metrics source requires homeDirectory or dbPath in admitted-read mode.');
  }
  const instance: MetricsInstance = { scope: 'global', dbPath: expectedDbPath };

  let transport: MetricsTransport | undefined;
  // Let LogSink own discovery caching. The collector may start after the first read.
  const resolveEndpoint = async () => {
    try {
      return await resolveMetricsEndpoint(options);
    } catch {
      options.onFallback?.('discovery');
      return undefined;
    }
  };

  return {
    lastTransport: () => transport,
    instance: () => instance,
    storeId: () => resolveLogStoreId(expectedDbPath),
    async query(params, signal) {
      signal?.throwIfAborted();
      const httpEndpoint = await resolveEndpoint();
      if (httpEndpoint && fetchImpl) {
        try {
          const report = await queryHttp(
            httpEndpoint,
            { ...params, timelineLimit: params.timelineLimit ?? DEFAULT_TIMELINE_LIMIT },
            fetchImpl,
            signal,
          );
          transport = 'http';
          return report;
        } catch (error) {
          if (signal?.aborted) {
            throw error instanceof Error ? error : new Error(String(error), { cause: error });
          }
          options.onFallback?.('http');
        }
      }

      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(WORKER_TIMEOUT_MS);
      const combinedSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
      const reader =
        options.queryReaderFactory?.(expectedDbPath) ?? createAsyncLogQueryReader({ dbPath: expectedDbPath });
      try {
        const report = await reader.metrics(toQueryMetricsInput(params), combinedSignal);
        transport = 'worker';
        return report as unknown as LogMetricsReport;
      } finally {
        await reader.close();
      }
    },
    async close() {},
  };
}

export function createMetricsSource(options: MetricsSourceOptions = {}): MetricsSource {
  if (options.homeDirectory !== undefined || options.dbPath !== undefined) {
    return createAdmittedMetricsSource(options);
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const identity = {
    env: options.env,
    cwd: options.cwd,
    packageName: options.packageName,
    serviceName: options.serviceName,
  };
  let transport: MetricsTransport | undefined;
  const instance = resolveInstance(identity, options.onFallback);
  let workerReader = options.workerReader;

  const resolveEndpoint = async (): Promise<string | undefined> => {
    try {
      const resolved = await resolveLogSinkPort({
        ...identity,
        healthCheck: true,
        ...(options.path === undefined ? {} : { path: options.path }),
      });
      return resolved?.endpoint;
    } catch {
      options.onFallback?.('discovery');
      // Fall back to the worker reader when sink discovery fails.
      return undefined;
    }
  };

  return {
    lastTransport: () => transport,
    instance: () => instance,
    async query(params, signal) {
      signal?.throwIfAborted();
      const httpEndpoint = await resolveEndpoint();
      signal?.throwIfAborted();
      if (httpEndpoint && fetchImpl) {
        try {
          const report = await queryHttp(httpEndpoint, params, fetchImpl, signal);
          transport = 'http';
          return report;
        } catch {
          signal?.throwIfAborted();
          options.onFallback?.('http');
          // A stale or unhealthy daemon must not hide data the worker can still read.
        }
      }

      workerReader ??= createAsyncLogMetricsReader(
        instance === undefined ? { cwd: options.cwd } : { dbPath: instance.dbPath },
      );
      const report = await workerReader.getMetrics(params.filter, {
        groupBy: params.groupBy,
        period: params.period,
        sort: TOKEN_SORT,
        limit: params.limit,
        toolLimit: params.toolLimit ?? DEFAULT_TOOL_LIMIT,
      });
      transport = 'worker';
      return report;
    },
    async close() {
      await workerReader?.close();
    },
  };
}
