import type {
  AsyncLogMetricsReader,
  LogMetricsGroupBy,
  LogMetricsPeriod,
  LogMetricsReport,
  LogQueryReader,
  LogSinkPath,
} from '@agimon-ai/po-logsink';

export interface MetricsSourceOptions {
  /** Report only the failed step, never endpoint, query or filesystem details. */
  onFallback?: (step: 'instance' | 'discovery' | 'http') => void;
  env?: Record<string, string | undefined>;
  cwd?: string;
  /** Admitted host home directory: enables pure global discovery and per-request read-only DB fallback. */
  homeDirectory?: string;
  /** Explicit SQLite database path for admitted read-only fallback. */
  dbPath?: string;
  /** Identity the sink is registered under; must match the telemetry writer's. */
  packageName?: string;
  serviceName?: string;
  /** Overrides HTTP transport discovery in tests. */
  fetchImpl?: typeof fetch;
  /** Overrides the worker-backed reader on Node in tests (legacy mode). */
  workerReader?: Pick<AsyncLogMetricsReader, 'getMetrics' | 'close'>;
  /** Overrides per-request AsyncLogQueryReader construction in tests (admitted-read mode). */
  queryReaderFactory?: (dbPath: string) => Pick<LogQueryReader, 'metrics' | 'close'>;
  /** Native Path implementation forwarded to global log-sink discovery. */
  path?: LogSinkPath;
}

/**
 * Narrowing one query to a single group, for a reader who clicked a row.
 *
 * Every field is optional and callers that pass none behave exactly as before,
 * which is what keeps the TUI overlay unaffected. The sink echoes the filters
 * it actually applied back on the report, so a caller can tell an honoured
 * filter from one an older daemon ignored rather than presenting unfiltered
 * numbers as filtered ones.
 */
export interface MetricsFilter {
  sessionId?: string;
  agentName?: string;
  model?: string;
  provider?: string;
}

export interface MetricsQueryParams {
  groupBy: LogMetricsGroupBy;
  period: LogMetricsPeriod;
  limit: number;
  /** How many tool rows to rank; defaults to the overlay's one. */
  toolLimit?: number;
  /** How many timeline buckets to return; defaults to 1000 in admitted-read mode. */
  timelineLimit?: number;
  filter?: MetricsFilter;
}

export type MetricsQuery = (params: MetricsQueryParams, signal?: AbortSignal) => Promise<LogMetricsReport>;

export type MetricsTransport = 'http' | 'worker';

/**
 * The log-sink instance the history transports read.
 *
 * A local instance is scoped to one repository and a global one is shared, so
 * an empty history panel means something different in each case. The overlay
 * reports this rather than leaving the reader to guess which database answered.
 */
export interface MetricsInstance {
  scope: 'local' | 'global';
  dbPath: string;
  /** The name that selected the scope: the package the sink is registered under. */
  registeredName?: string;
}

export interface MetricsSource {
  query: MetricsQuery;
  lastTransport(): MetricsTransport | undefined;
  /** Undefined when instance resolution failed; the transports still work. */
  instance?(): MetricsInstance | undefined;
  /** Opaque id of the database that answers, shared by every host reading it. Undefined when it cannot be told. */
  storeId?(): Promise<string | undefined>;
  /** Releases a lazily created worker-backed reader. */
  close?(): Promise<void>;
}
