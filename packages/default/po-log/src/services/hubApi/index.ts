import type { PoApi, PoApiContext, PoApiHandler, PoApiScope } from '@agimon-ai/po-core/packageApi';
import type { LogMetricGroupRow, LogSinkPath, ToolMetricRow } from '@agimon-ai/po-logsink';
import { Hono } from 'hono';

import { PACKAGE_NAME, SERVICE_NAME } from '../../constants/telemetry';
import { createIssuesSource, ISSUES_SOURCE_SUPPORTED } from '../../services/issuesSource';
import { createMetricsSource, resolveMetricsEndpoint } from '../../services/metricsSource';
import { HOST_STORE_DIMENSIONS, isLogMetricsStoreError } from '../../services/metricsStore';
import type { LogMetricsReportWithPagination, LogMetricsService } from '../../services/metricsStore/type';
import { routes } from '../../types/apiRoutes';
import type { IssuesSource } from '../../types/issuesSource';
import type { MetricsFilter, MetricsSource } from '../../types/metricsSource';
import {
  isMetricsDimension,
  isMetricsPeriod,
  LOG_API_BASE_PATH,
  ISSUE_SAMPLE_LIMIT,
  METRICS_DIMENSIONS,
  METRICS_GROUP_LIMIT,
  METRICS_QUERY_PARAMS,
  METRICS_TOOL_LIMIT,
  type HostUsageResponse,
  type HostUsageService,
  type MetricsBucket,
  type MetricsDimension,
  type MetricsGroup,
  type MetricsPagination,
  type MetricsPeriod,
  type MetricsReport,
  type MetricsSourceKind,
  type MetricsTool,
  type MetricsTransport,
  type MetricsUnavailable,
  type IssuesView,
} from '../../types/webMetrics';

/**
 * The cockpit's half of this package's metrics access.
 *
 * Hub-scoped rather than session-scoped: the questions this answers, where the
 * tokens went and which agents failed, are about the machine over time, and a
 * session server can only see itself. The sink is already machine-wide, so the
 * hub is the only place the two agree.
 *
 * The query path is not reimplemented here. `createMetricsSource` already owns
 * the sink's two transports and its fallback order, and the TUI overlay reads
 * through the same source, so both surfaces answer from one implementation.
 */

const DEFAULT_DIMENSION: MetricsDimension = 'model';
const DEFAULT_PERIOD: MetricsPeriod = 'week';
/** A client batch is a few dozen truncated records; the sink's own 5 MiB cap is for local exporters. */
const MAX_INGEST_BYTES = 1024 * 1024;
const FORWARD_TIMEOUT_MS = 5000;

/** The sink groups sessions under a different name than the page's dimension. */
const SINK_GROUP_BY = {
  session: 'session',
  agent: 'agent',
  model: 'model',
  provider: 'provider',
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function parseIsoInstant(value: unknown): string | undefined {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : undefined;
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

function readErrorCode(error: unknown): string | undefined {
  if (!isRecord(error) && !(error instanceof Error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function toBucket(raw: unknown): MetricsBucket {
  if (!isRecord(raw)) throw new Error('The metrics source returned an invalid timeline bucket.');
  if (
    typeof raw.label !== 'string' ||
    raw.label === '' ||
    !isNonNegativeInt(raw.totalTokens) ||
    !isNonNegativeInt(raw.inputTokens) ||
    !isNonNegativeInt(raw.outputTokens)
  ) {
    throw new Error('The metrics source returned an invalid timeline bucket.');
  }
  return {
    label: raw.label,
    totalTokens: raw.totalTokens,
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
  };
}

function toGroup(raw: unknown): MetricsGroup {
  if (!isRecord(raw)) throw new Error('The metrics source returned an invalid group row.');
  const row = raw as Partial<LogMetricGroupRow>;
  if (
    typeof row.key !== 'string' ||
    !isNonNegativeInt(row.totalTokens) ||
    !isNonNegativeInt(row.inputTokens) ||
    !isNonNegativeInt(row.outputTokens) ||
    !isNonNegativeInt(row.issueCount) ||
    typeof row.failed !== 'boolean'
  ) {
    throw new Error('The metrics source returned an invalid group row.');
  }
  return {
    key: row.key,
    totalTokens: row.totalTokens,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    issueCount: row.issueCount,
    failed: row.failed,
  };
}

/**
 * The turn's p90 rather than a sum: the sink attributes a whole turn's tokens
 * to every tool that ran in it, so adding them across calls would multiply the
 * same tokens by however many tools shared the turn.
 */
function toTool(raw: unknown): MetricsTool {
  if (!isRecord(raw)) throw new Error('The metrics source returned an invalid tool row.');
  const row = raw as Partial<ToolMetricRow>;
  if (
    typeof row.toolName !== 'string' ||
    !isNonNegativeInt(row.invocationCount) ||
    !isRecord(row.toolCallTurn) ||
    !isNonNegativeNumber(row.toolCallTurn.p90TotalTokens)
  ) {
    throw new Error('The metrics source returned an invalid tool row.');
  }
  return {
    name: row.toolName,
    calls: row.invocationCount,
    p90TotalTokens: row.toolCallTurn.p90TotalTokens,
  };
}

/** Which filter field carries a focus value, per dimension. */
const FOCUS_FIELD: Record<MetricsDimension, keyof MetricsFilter> = {
  session: 'sessionId',
  agent: 'agentName',
  model: 'model',
  provider: 'provider',
};

/**
 * Validates and extracts the focus the backend actually applied from its filter echo.
 *
 * - `model: []` / `provider: []` is treated as no applied filter (valid unfiltered response).
 * - Omitted/empty echo when a focus was requested is a refused filter (`undefined`, valid).
 * - Multi-value arrays (`[a, b]`) or echoes that contradict the requested focus are rejected.
 */
function resolveAppliedFocus(
  filters: Record<string, unknown> | undefined,
  dimension: MetricsDimension,
  requestedFocus: string | undefined,
): string | undefined {
  if (filters === undefined) return undefined;
  const echo =
    dimension === 'session'
      ? filters.sessionId
      : dimension === 'agent'
        ? filters.agentName
        : dimension === 'model'
          ? filters.model
          : filters.provider;

  if (echo === undefined) return undefined;

  let applied: string | undefined;
  if (dimension === 'model' || dimension === 'provider') {
    if (Array.isArray(echo)) {
      if (echo.length === 0) return undefined;
      if (echo.length !== 1 || typeof echo[0] !== 'string' || echo[0] === '') {
        throw new Error('The metrics source returned a contradictory filter echo.');
      }
      applied = echo[0];
    } else if (typeof echo === 'string') {
      if (echo === '') return undefined;
      applied = echo;
    } else {
      throw new Error('The metrics source returned an invalid filter echo.');
    }
  } else {
    if (typeof echo !== 'string') {
      throw new Error('The metrics source returned an invalid filter echo.');
    }
    if (echo === '') return undefined;
    applied = echo;
  }

  if (requestedFocus === undefined || applied !== requestedFocus) {
    throw new Error('The metrics source returned a filter echo that does not match the request.');
  }
  return applied;
}

function toPagination(raw: unknown): MetricsPagination | undefined {
  if (!isRecord(raw)) return undefined;
  const groupsHasMore =
    isRecord(raw.groups) && typeof raw.groups.hasMore === 'boolean' ? raw.groups.hasMore : undefined;
  const toolsHasMore = isRecord(raw.tools) && typeof raw.tools.hasMore === 'boolean' ? raw.tools.hasMore : undefined;
  const timelineHasMore =
    isRecord(raw.timeline) && typeof raw.timeline.hasMore === 'boolean' ? raw.timeline.hasMore : undefined;
  if (groupsHasMore === undefined && toolsHasMore === undefined && timelineHasMore === undefined) return undefined;
  return {
    ...(groupsHasMore === undefined ? {} : { groupsHasMore }),
    ...(toolsHasMore === undefined ? {} : { toolsHasMore }),
    ...(timelineHasMore === undefined ? {} : { timelineHasMore }),
  };
}

interface ReportMetadata {
  readonly requestedDimension: MetricsDimension;
  readonly requestedFocus: string | undefined;
  readonly source: MetricsSourceKind;
  readonly transport: MetricsTransport | undefined;
  readonly dimensions: readonly MetricsDimension[];
  readonly issuesAvailable: boolean;
  readonly storeId: string | undefined;
}

function toReport(raw: LogMetricsReportWithPagination, meta: ReportMetadata): MetricsReport {
  if (!isRecord(raw)) throw new Error('The metrics source returned a malformed report.');

  const generatedAt = parseIsoInstant(raw.generatedAt);
  if (generatedAt === undefined) throw new Error('The metrics source returned an invalid generatedAt timestamp.');

  let filters: Record<string, unknown> | undefined;
  if (raw.filters !== undefined) {
    if (!isRecord(raw.filters)) throw new Error('The metrics source returned invalid filter metadata.');
    filters = raw.filters;
  }

  let startTime: string | undefined;
  if (filters?.startTime !== undefined) {
    startTime = parseIsoInstant(filters.startTime);
    if (startTime === undefined) throw new Error('The metrics source returned an invalid startTime bound.');
  }

  let endTime: string;
  if (filters?.endTime !== undefined) {
    const parsedEnd = parseIsoInstant(filters.endTime);
    if (parsedEnd === undefined) throw new Error('The metrics source returned an invalid endTime bound.');
    endTime = parsedEnd;
  } else {
    endTime = generatedAt;
  }

  if (startTime !== undefined && Date.parse(startTime) > Date.parse(endTime)) {
    throw new Error('The metrics source returned non-chronological time bounds.');
  }

  const dimension = typeof raw.groupBy === 'string' && isMetricsDimension(raw.groupBy) ? raw.groupBy : undefined;
  if (dimension === undefined) throw new Error('The metrics source returned an unsupported dimension.');
  const period = typeof raw.period === 'string' && isMetricsPeriod(raw.period) ? raw.period : undefined;
  if (period === undefined) throw new Error('The metrics source returned an unsupported period.');
  const bucketUnit: string = typeof raw.bucket === 'string' ? raw.bucket : '';
  if (bucketUnit === '') {
    throw new Error('The metrics source returned an invalid bucket unit.');
  }

  const focus = resolveAppliedFocus(filters, meta.requestedDimension, meta.requestedFocus);

  if (!isRecord(raw.totals)) throw new Error('The metrics source returned missing totals.');
  const totals = raw.totals;
  if (
    !isNonNegativeInt(totals.totalTokens) ||
    !isNonNegativeInt(totals.inputTokens) ||
    !isNonNegativeInt(totals.outputTokens) ||
    !isNonNegativeInt(totals.groupCount) ||
    !isNonNegativeInt(totals.failedGroups) ||
    !isNonNegativeInt(totals.issueCount) ||
    (totals.usageEventCount !== undefined && !isNonNegativeInt(totals.usageEventCount)) ||
    (totals.totalRecords !== undefined && !isNonNegativeInt(totals.totalRecords)) ||
    (totals.cachedInputTokens !== undefined && !isNonNegativeInt(totals.cachedInputTokens)) ||
    (totals.reasoningOutputTokens !== undefined && !isNonNegativeInt(totals.reasoningOutputTokens))
  ) {
    throw new Error('The metrics source returned invalid totals.');
  }

  if (
    !Array.isArray(raw.timeline) ||
    !Array.isArray(raw.groups) ||
    !isRecord(raw.tools) ||
    !Array.isArray(raw.tools.rows)
  ) {
    throw new Error('The metrics source returned invalid report collections.');
  }

  const pagination = toPagination(raw.pagination);

  return {
    generatedAt,
    ...(startTime === undefined ? {} : { startTime }),
    endTime,
    dimension,
    period,
    bucketUnit: raw.bucket,
    ...(meta.transport === undefined ? {} : { transport: meta.transport }),
    source: meta.source,
    ...(meta.storeId === undefined ? {} : { storeId: meta.storeId }),
    dimensions: [...meta.dimensions],
    issuesAvailable: meta.issuesAvailable,
    ...(pagination === undefined ? {} : { pagination }),
    ...(focus === undefined ? {} : { focus }),
    totals: {
      ...(totals.usageEventCount === undefined ? {} : { usageEventCount: totals.usageEventCount }),
      ...(totals.totalRecords === undefined ? {} : { totalRecords: totals.totalRecords }),
      totalTokens: totals.totalTokens,
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      ...(totals.cachedInputTokens === undefined ? {} : { cachedTokens: totals.cachedInputTokens }),
      ...(totals.reasoningOutputTokens === undefined ? {} : { reasoningTokens: totals.reasoningOutputTokens }),
      groupCount: totals.groupCount,
      failedGroups: totals.failedGroups,
      issueCount: totals.issueCount,
    },
    timeline: raw.timeline.map(toBucket),
    groups: raw.groups.map(toGroup),
    tools: raw.tools.rows.map(toTool),
  };
}

/**
 * A report with nothing in it reads as "no data", not as an empty chart. The
 * reader may have used the HTTP sink or a worker against an empty history, so
 * the empty-state detail must not claim the sink is running.
 */
function isEmpty(report: MetricsReport): boolean {
  return report.totals.totalTokens === 0 && report.groups.length === 0 && report.tools.length === 0;
}

export interface HubApiDiagnostic {
  readonly operation: 'metrics' | 'issues' | 'usage' | 'ingestLogs';
  readonly scope: PoApiScope;
  readonly outcome: string;
  readonly source: 'host-store' | 'log-sink' | 'usage' | 'scope-guard';
  readonly durationMs: number;
}

export interface HubApiOptions {
  /** Scope this API is mounted at. Defaults to 'host' for direct unit tests. */
  scope?: PoApiScope;
  /** Admitted host home directory for global log-sink resolution. */
  homeDirectory?: string;
  /** Injected by tests; production resolves the machine's sink lazily on host-scope reads. */
  source?: MetricsSource;
  /** The metrics a host keeps itself, such as a hosted organization's. When one is bound it answers instead of a sink. */
  metrics?: () => LogMetricsService | undefined;
  /** The resources a host meters for its account. A host that binds none reports none. */
  usage?: () => HostUsageService | undefined;
  issues?: IssuesSource;
  env?: Record<string, string | undefined>;
  /** Injected by tests; production resolves the running sink's HTTP endpoint. */
  sinkEndpoint?: () => Promise<string | undefined>;
  fetchImpl?: typeof fetch;
  /** Redacted diagnostic sink: receives only operation, scope, outcome, source, and durationMs. */
  onDiagnostic?: (event: HubApiDiagnostic) => void;
  /** Native Path implementation forwarded to log-sink discovery. */
  path?: LogSinkPath;
}

interface HubApiRuntime {
  readonly app: Hono;
  close(): Promise<void>;
}

function buildLogHubApi(options: HubApiOptions = {}): HubApiRuntime {
  const app = new Hono();
  const scope: PoApiScope = options.scope ?? 'host';
  const identity = {
    packageName: PACKAGE_NAME,
    serviceName: SERVICE_NAME,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.homeDirectory === undefined ? {} : { homeDirectory: options.homeDirectory }),
    ...(options.path === undefined ? {} : { path: options.path }),
  };

  let lazySink: MetricsSource | undefined;
  let lazyIssues: IssuesSource | undefined;
  const getSink = (): MetricsSource =>
    options.source ??
    (lazySink ??= createMetricsSource(
      options.onDiagnostic
        ? { ...identity, onFallback: (step) => emitDiagnostic('metrics', `${step}-fallback`, 'log-sink', Date.now()) }
        : identity,
    ));
  const getIssues = (): IssuesSource => options.issues ?? (lazyIssues ??= createIssuesSource(identity));
  const issuesSupportedForSink = (): boolean =>
    options.issues !== undefined ? (options.issues.supported ?? true) : ISSUES_SOURCE_SUPPORTED;

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  // resolveLogSinkPort caches with a TTL, so asking per batch does not re-probe the daemon each time.
  const sinkEndpoint = options.sinkEndpoint ?? (() => resolveMetricsEndpoint(identity));

  const emitDiagnostic = (
    operation: HubApiDiagnostic['operation'],
    outcome: string,
    source: HubApiDiagnostic['source'],
    startedAt: number,
  ): void => {
    options.onDiagnostic?.({
      operation,
      scope,
      outcome,
      source,
      durationMs: Math.max(0, Date.now() - startedAt),
    });
  };

  app.get(routes.metrics.path, async (context) => {
    const startedAt = Date.now();
    if (scope !== 'host') {
      emitDiagnostic('metrics', 'unsupported-scope', 'scope-guard', startedAt);
      const unavailable: MetricsUnavailable = {
        unavailable: 'unsupported-scope',
        detail: 'Usage metrics are only available at host scope.',
      };
      return context.json(unavailable);
    }

    const requestedDimension = context.req.query(METRICS_QUERY_PARAMS.dimension) ?? DEFAULT_DIMENSION;
    const requestedPeriod = context.req.query(METRICS_QUERY_PARAMS.period) ?? DEFAULT_PERIOD;
    if (!isMetricsDimension(requestedDimension)) {
      emitDiagnostic('metrics', 'invalid-request', 'scope-guard', startedAt);
      return context.json({ error: `Unknown dimension '${requestedDimension}'.` }, 400);
    }
    if (!isMetricsPeriod(requestedPeriod)) {
      emitDiagnostic('metrics', 'invalid-request', 'scope-guard', startedAt);
      return context.json({ error: `Unknown period '${requestedPeriod}'.` }, 400);
    }

    const rawFocus = context.req.query(METRICS_QUERY_PARAMS.focus);
    const requestedFocus = rawFocus === undefined || rawFocus === '' ? undefined : rawFocus;
    const filter: MetricsFilter | undefined =
      requestedFocus === undefined ? undefined : { [FOCUS_FIELD[requestedDimension]]: requestedFocus };

    const boundStore = options.metrics?.();
    const isHostedStore = boundStore !== undefined;
    const queryParams = {
      groupBy: SINK_GROUP_BY[requestedDimension],
      period: requestedPeriod,
      limit: METRICS_GROUP_LIMIT,
      toolLimit: METRICS_TOOL_LIMIT,
      timelineLimit: 1000,
      ...(filter === undefined ? {} : { filter }),
    };

    let report: LogMetricsReportWithPagination;
    let transport: MetricsTransport | undefined;
    let storeId: string | undefined;
    try {
      if (isHostedStore) {
        report = await boundStore.query(queryParams);
      } else {
        const sink = getSink();
        report = await sink.query(queryParams, context.req.raw.signal);
        transport = sink.lastTransport();
        storeId = await sink.storeId?.();
      }
    } catch (error) {
      if (isHostedStore && isLogMetricsStoreError(error)) {
        emitDiagnostic('metrics', error.code, 'host-store', startedAt);
        const unavailable: MetricsUnavailable = {
          unavailable: error.code,
          detail: error.message,
          ...(error.dimensions === undefined ? {} : { dimensions: [...error.dimensions] }),
        };
        return context.json(unavailable);
      }
      if (!isHostedStore && readErrorCode(error) === 'missing-database') {
        emitDiagnostic('metrics', 'no-data', 'log-sink', startedAt);
        const unavailable: MetricsUnavailable = {
          unavailable: 'no-data',
          detail: 'No recorded usage was found for this period.',
        };
        return context.json(unavailable);
      }
      emitDiagnostic('metrics', 'query-error', isHostedStore ? 'host-store' : 'log-sink', startedAt);
      const unavailable: MetricsUnavailable = {
        unavailable: 'query-error',
        detail: error instanceof Error ? error.message : 'The metrics query failed.',
      };
      return context.json(unavailable);
    }

    const supportedDimensions = isHostedStore
      ? (boundStore.supportedDimensions ?? HOST_STORE_DIMENSIONS)
      : METRICS_DIMENSIONS;

    let body: MetricsReport;
    try {
      body = toReport(report, {
        requestedDimension,
        requestedFocus,
        source: isHostedStore ? 'host-store' : 'log-sink',
        transport,
        dimensions: supportedDimensions,
        issuesAvailable: isHostedStore ? false : issuesSupportedForSink(),
        storeId,
      });
    } catch (error) {
      emitDiagnostic('metrics', 'validation-error', isHostedStore ? 'host-store' : 'log-sink', startedAt);
      const unavailable: MetricsUnavailable = {
        unavailable: 'query-error',
        detail: error instanceof Error ? error.message : 'The metrics report failed validation.',
      };
      return context.json(unavailable);
    }

    if (isEmpty(body)) {
      emitDiagnostic('metrics', 'no-data', isHostedStore ? 'host-store' : 'log-sink', startedAt);
      const unavailable: MetricsUnavailable = {
        unavailable: 'no-data',
        detail: 'No recorded usage was found for this period.',
        ...(storeId === undefined ? {} : { storeId }),
        ...(isHostedStore ? { dimensions: [...supportedDimensions] } : {}),
      };
      return context.json(unavailable);
    }
    emitDiagnostic('metrics', 'ok', isHostedStore ? 'host-store' : 'log-sink', startedAt);
    return context.json(body);
  });

  /**
   * The detail behind the count the report carries. Separate from /metrics
   * because the running daemon has no issues route, so folding it into every
   * report would make the whole page wait on the slower transport.
   */
  app.get(routes.issues.path, async (context) => {
    const startedAt = Date.now();
    if (scope !== 'host') {
      emitDiagnostic('issues', 'unsupported-scope', 'scope-guard', startedAt);
      const unavailable: MetricsUnavailable = {
        unavailable: 'unsupported-scope',
        detail: 'Issue details are only available at host scope.',
      };
      return context.json(unavailable);
    }

    const focus = context.req.query(METRICS_QUERY_PARAMS.focus);
    const startTime = context.req.query('startTime');
    const endTime = context.req.query('endTime');
    // Only ISO instants are accepted at this boundary, not locale-dependent dates.
    const validTime = (value: string | undefined): boolean =>
      value === undefined ||
      (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
        Number.isFinite(Date.parse(value)));
    if (
      !validTime(startTime) ||
      !validTime(endTime) ||
      (startTime !== undefined && endTime !== undefined && Date.parse(startTime) > Date.parse(endTime))
    ) {
      emitDiagnostic('issues', 'invalid-request', 'scope-guard', startedAt);
      return context.json({ error: 'Issue time bounds must be valid ISO instants in chronological order.' }, 400);
    }

    if (options.metrics?.() !== undefined) {
      emitDiagnostic('issues', 'unsupported', 'host-store', startedAt);
      const unavailable: MetricsUnavailable = {
        unavailable: 'unsupported',
        detail: 'Detailed issue records are not available on this host.',
      };
      return context.json(unavailable);
    }

    const issues = getIssues();
    if (issues.supported === false) {
      emitDiagnostic('issues', 'unsupported', 'log-sink', startedAt);
      const unavailable: MetricsUnavailable = {
        unavailable: 'unsupported',
        detail: 'Detailed issue records are not available on this host.',
      };
      return context.json(unavailable);
    }

    try {
      const report = await issues.query(
        {
          limit: ISSUE_SAMPLE_LIMIT,
          ...(startTime === undefined ? {} : { startTime }),
          ...(endTime === undefined ? {} : { endTime }),
          ...(focus === undefined || focus === '' ? {} : { sessionId: focus }),
        },
        context.req.raw.signal,
      );
      emitDiagnostic('issues', 'ok', 'log-sink', startedAt);
      return context.json(report satisfies IssuesView);
    } catch (error) {
      if (readErrorCode(error) === 'missing-database') {
        emitDiagnostic('issues', 'no-data', 'log-sink', startedAt);
        const unavailable: MetricsUnavailable = {
          unavailable: 'no-data',
          detail: 'No recorded log database was found on this host.',
        };
        return context.json(unavailable);
      }
      emitDiagnostic('issues', 'query-error', 'log-sink', startedAt);
      const unavailable: MetricsUnavailable = {
        unavailable: 'query-error',
        detail: error instanceof Error ? error.message : 'The issues query failed.',
      };
      return context.json(unavailable);
    }
  });

  app.get(routes.usage.path, async (context) => {
    const startedAt = Date.now();
    if (scope !== 'host') {
      emitDiagnostic('usage', 'unsupported-scope', 'scope-guard', startedAt);
      return context.json({ error: 'Host account usage is only available at host scope.' }, 400);
    }
    try {
      const rows = (await options.usage?.()?.read()) ?? [];
      emitDiagnostic('usage', 'ok', 'usage', startedAt);
      return context.json({ rows } satisfies HostUsageResponse);
    } catch (error) {
      emitDiagnostic('usage', 'error', 'usage', startedAt);
      return context.json({ error: error instanceof Error ? error.message : 'The usage read failed.' }, 502);
    }
  });

  /**
   * Logs from clients with no collector of their own. The sink validates,
   * redacts and rate-limits OTLP itself, so this only bounds the size and
   * forwards; it never parses or rewrites records.
   */
  app.post(routes.ingestLogs.path, async (context) => {
    const startedAt = Date.now();
    const declared = Number(context.req.header('content-length') ?? 0);
    if (declared > MAX_INGEST_BYTES) {
      emitDiagnostic('ingestLogs', 'payload-too-large', 'log-sink', startedAt);
      return context.json({ error: 'Log batch is too large.' }, 413);
    }
    const body = await context.req.text();
    if (new TextEncoder().encode(body).byteLength > MAX_INGEST_BYTES) {
      emitDiagnostic('ingestLogs', 'payload-too-large', 'log-sink', startedAt);
      return context.json({ error: 'Log batch is too large.' }, 413);
    }
    let response: Response;
    try {
      const endpoint = await sinkEndpoint();
      if (endpoint === undefined) {
        emitDiagnostic('ingestLogs', 'no-sink', 'log-sink', startedAt);
        return context.json({ error: 'The log sink is not running.' }, 503);
      }
      response = await fetchImpl(`${endpoint}/v1/logs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
      });
    } catch (error) {
      emitDiagnostic('ingestLogs', 'unreachable', 'log-sink', startedAt);
      return context.json({ error: error instanceof Error ? error.message : 'The log sink did not answer.' }, 503);
    }
    if (response.ok) {
      emitDiagnostic('ingestLogs', 'ok', 'log-sink', startedAt);
      return context.json({ ok: true as const });
    }
    emitDiagnostic('ingestLogs', `status-${response.status}`, 'log-sink', startedAt);
    const error = `The log sink refused the batch (${response.status}).`;
    if (response.status === 413) return context.json({ error }, 413);
    return context.json({ error }, response.status >= 500 ? 502 : 400);
  });

  return {
    app,
    async close() {
      await (options.source ?? lazySink)?.close?.();
    },
  };
}

export function createLogHubApi(options: HubApiOptions = {}): Hono {
  return buildLogHubApi(options).app;
}

/**
 * The package's API for a host. `metrics` resolves the store the host bound, if any, so a host that keeps its
 * own metrics answers from them and every other host keeps answering from the log sink.
 */
export function createLogApi(
  metrics?: () => LogMetricsService | undefined,
  usage?: () => HostUsageService | undefined,
  path?: LogSinkPath,
): PoApi {
  return {
    basePath: LOG_API_BASE_PATH,
    start(context: PoApiContext): PoApiHandler {
      const env = { ...context.environment };
      const runtime = buildLogHubApi({
        scope: context.scope,
        env,
        ...(context.homeDirectory === undefined ? {} : { homeDirectory: context.homeDirectory }),
        ...(metrics === undefined ? {} : { metrics }),
        ...(usage === undefined ? {} : { usage }),
        ...(path === undefined ? {} : { path }),
      });
      return {
        fetch: (request) => runtime.app.fetch(request),
        close: () => runtime.close(),
      };
    },
  };
}

/** The named export a host imports from this package's built hub entry. */
export const api: PoApi = createLogApi();
