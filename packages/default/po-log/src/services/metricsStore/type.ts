import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import type { LogMetricsReport, LogQueryPage } from '@agimon-ai/po-logsink';

import type { MetricsQueryParams } from '../../types/metricsSource';
import type { MetricsDimension } from '../../types/webMetrics';

export type LogMetricsReportWithPagination = LogMetricsReport & {
  pagination?: Partial<Record<'groups' | 'tools' | 'timeline', LogQueryPage>>;
};

export interface LogMetricsStoreError extends Error {
  readonly code: 'unsupported' | 'unsupported-dimension';
  readonly dimensions?: readonly MetricsDimension[];
}

/** The migrated owner connection. Its lifetime belongs to the host. */
export type LogMetricsDatabase = ScopedPoDbNamespace;

export type LogMetricsAttributes = Readonly<Record<string, string | number | boolean>>;

/**
 * One sanitized telemetry record as plain data, so it crosses a Durable Object RPC boundary unchanged.
 * `at` is epoch milliseconds, observed where the record was made.
 */
export interface LogMetricsEntry {
  readonly at: number;
  readonly event: string;
  readonly attributes: LogMetricsAttributes;
}

/**
 * What a host binds under `PO_LOG_METRICS_CONTRACT`: where an organization's session telemetry is kept and
 * read back from. `record` rejects a batch it cannot keep, and `query` rejects instead of answering an
 * empty report for a store it could not read.
 */
export interface LogMetricsService {
  record(entries: readonly LogMetricsEntry[]): Promise<void>;
  query(params: MetricsQueryParams): Promise<LogMetricsReportWithPagination>;
  readonly supportedDimensions?: readonly MetricsDimension[];
}

export interface LogMetricsStoreOptions {
  /** Epoch milliseconds. Injected so report windows are testable; defaults to the host clock. */
  readonly now?: () => number;
}
