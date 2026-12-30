/**
 * MetricPointService
 *
 * DESIGN PATTERNS:
 * - Service pattern over the `metric_points` time series
 * - Hand-written SQL through node:sqlite, matching LogQueryService
 * - Aggregation in SQL, not in JS, so a long window stays cheap
 *
 * CODING STANDARDS:
 * - Keep tools and commands thin and delegate the query shape here
 * - Bound every query by a time window
 *
 * AVOID:
 * - Confusing this with LogMetricsService, which derives token usage from logs
 * - Returning raw points to a caller that only needs a summary
 */

import { ulid } from 'ulidx';

import type { LogStorageService } from './LogStorageService.js';

/** SQLite has no boolean, and STRICT tables reject an undefined bind. */
const NULL_VALUE = null;
const DEFAULT_SUMMARY_LIMIT = 50;

export interface MetricPointInput {
  timestamp?: Date;
  service: string;
  metric: string;
  value: number;
  unit?: string;
  pid?: number;
  hostname?: string;
  attributes?: Record<string, unknown>;
}

export interface MetricPointQuery {
  since?: Date;
  until?: Date;
  metrics?: string[];
  excludeMetrics?: string[];
  services?: string[];
  pid?: number;
  limit?: number;
}

export interface MetricSummaryRow {
  service: string;
  metric: string;
  pid: number | null;
  hostname: string | null;
  unit: string | null;
  samples: number;
  min: number;
  max: number;
  avg: number;
  latest: number;
  latestAt: string;
  /** Merged from the newest sample's attributes; a bare pid is not identifiable. */
  attributes: Record<string, unknown> | null;
}

interface RawSummaryRow {
  service: string;
  metric: string;
  pid: number | null;
  hostname: string | null;
  unit: string | null;
  samples: number | bigint;
  min_value: number;
  max_value: number;
  avg_value: number;
  latest_value: number;
  latest_at: number | bigint;
  latest_attributes: string | null;
}

/** Attributes are stored as JSON text; a malformed row must not fail the query. */
function parseAttributes(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export class MetricPointService {
  constructor(private storage: LogStorageService) {}

  private async getSqlite() {
    await this.storage.ensureInitialized();
    return this.storage.getSqliteClient();
  }

  /**
   * Append a batch of points.
   *
   * Wrapped in one transaction because the host sampler writes every tracked
   * process per tick, and a partial tick would skew any rate computed from it.
   */
  async record(points: MetricPointInput[]): Promise<number> {
    if (points.length === 0) return 0;

    const sqlite = await this.getSqlite();
    const statement = sqlite.prepare(
      `INSERT INTO metric_points (id, timestamp, service, metric, value, unit, pid, hostname, attributes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    sqlite.exec('BEGIN');
    try {
      for (const point of points) {
        statement.run(
          ulid(),
          (point.timestamp ?? new Date()).getTime(),
          point.service,
          point.metric,
          point.value,
          point.unit ?? NULL_VALUE,
          point.pid ?? NULL_VALUE,
          point.hostname ?? NULL_VALUE,
          point.attributes ? JSON.stringify(point.attributes) : NULL_VALUE,
        );
      }
      sqlite.exec('COMMIT');
      return points.length;
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw new Error(`Failed to record metric points: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  /**
   * Collapse a window into one row per series, grouped by metric and ranked by
   * peak within each.
   *
   * Ranking by max rather than average is deliberate: a process that pegs a
   * core for thirty seconds of a five minute window is exactly what someone
   * chasing a spinning fan is looking for, and an average would bury it.
   */
  async summarize(query: MetricPointQuery = {}): Promise<MetricSummaryRow[]> {
    const sqlite = await this.getSqlite();
    const conditions: string[] = [];
    const parameters: Array<string | number> = [];

    if (query.since) {
      conditions.push('timestamp >= ?');
      parameters.push(query.since.getTime());
    }
    if (query.until) {
      conditions.push('timestamp <= ?');
      parameters.push(query.until.getTime());
    }
    if (query.metrics?.length) {
      conditions.push(`metric IN (${query.metrics.map(() => '?').join(', ')})`);
      parameters.push(...query.metrics);
    }
    if (query.excludeMetrics?.length) {
      conditions.push(`metric NOT IN (${query.excludeMetrics.map(() => '?').join(', ')})`);
      parameters.push(...query.excludeMetrics);
    }
    if (query.services?.length) {
      conditions.push(`service IN (${query.services.map(() => '?').join(', ')})`);
      parameters.push(...query.services);
    }
    if (query.pid !== undefined) {
      conditions.push('pid = ?');
      parameters.push(query.pid);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = query.limit ?? DEFAULT_SUMMARY_LIMIT;

    // Rank independently within each metric because bytes and percentages are
    // incomparable. Process start identity keeps a recycled pid from merging two
    // different processes into one series.
    const rows = sqlite
      .prepare(
        `WITH filtered AS (
           SELECT
             service,
             metric,
             pid,
             hostname,
             unit,
             value,
             timestamp,
             attributes,
             CASE
               WHEN json_valid(attributes)
                 THEN COALESCE(CAST(json_extract(attributes, '$.processStartedAt') AS TEXT), '')
               ELSE ''
             END AS process_instance
           FROM metric_points
           ${where}
         ),
         series AS (
           SELECT
             service,
             metric,
             pid,
             process_instance,
             MAX(hostname) AS hostname,
             MAX(unit) AS unit,
             COUNT(*) AS samples,
             MIN(value) AS min_value,
             MAX(value) AS max_value,
             AVG(value) AS avg_value,
             MAX(timestamp) AS latest_at
           FROM filtered
           GROUP BY service, metric, pid, process_instance
         ),
         ranked AS (
           SELECT
             *,
             ROW_NUMBER() OVER (
               PARTITION BY metric
               ORDER BY max_value DESC, latest_at DESC, service ASC, pid ASC
             ) AS metric_rank
           FROM series
         )
         SELECT
           ranked.service,
           ranked.metric,
           ranked.pid,
           ranked.hostname,
           ranked.unit,
           ranked.samples,
           ranked.min_value,
           ranked.max_value,
           ranked.avg_value,
           ranked.latest_at,
           (SELECT newest.value
              FROM filtered AS newest
             WHERE newest.service = ranked.service
               AND newest.metric = ranked.metric
               AND newest.pid IS ranked.pid
               AND newest.process_instance = ranked.process_instance
             ORDER BY newest.timestamp DESC
             LIMIT 1) AS latest_value,
           (SELECT newest.attributes
              FROM filtered AS newest
             WHERE newest.service = ranked.service
               AND newest.metric = ranked.metric
               AND newest.pid IS ranked.pid
               AND newest.process_instance = ranked.process_instance
             ORDER BY newest.timestamp DESC
             LIMIT 1) AS latest_attributes
         FROM ranked
         WHERE metric_rank <= ?
         ORDER BY metric ASC, max_value DESC, latest_at DESC`,
      )
      .all(...parameters, limit) as unknown as RawSummaryRow[];

    return rows.map((row) => ({
      service: row.service,
      metric: row.metric,
      pid: row.pid,
      hostname: row.hostname,
      unit: row.unit,
      samples: Number(row.samples),
      min: row.min_value,
      max: row.max_value,
      avg: row.avg_value,
      latest: row.latest_value,
      latestAt: new Date(Number(row.latest_at)).toISOString(),
      attributes: parseAttributes(row.latest_attributes),
    }));
  }

  /** Distinct metric names present in the store, for CLI discoverability. */
  async listMetrics(): Promise<string[]> {
    const sqlite = await this.getSqlite();
    const rows = sqlite
      .prepare('SELECT DISTINCT metric FROM metric_points ORDER BY metric ASC')
      .all() as unknown as Array<{
      metric: string;
    }>;
    return rows.map((row) => row.metric);
  }
}
