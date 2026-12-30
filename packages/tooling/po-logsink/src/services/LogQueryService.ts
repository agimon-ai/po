/**
 * LogQueryService
 *
 * Service for advanced log querying, filtering, and aggregation.
 * Provides specialized query methods for log analysis and statistics.
 */

import { normalizeLogSearch } from '../api/queryContracts.js';
import type { Log } from '../models/schema.js';
import type {
  AgentIssue,
  AgentIssueCategory,
  AgentIssueFilters,
  AgentIssuesReport,
  LogAggregation,
  LogLevel,
  QueryFilters,
  TraceTimelineEntry,
} from '../types/log.types.js';
import { toolFailureCategory } from './LogMetricsService.js';
import { assertRawCoverage, reportSegments, type ReportSegment } from './LogRollupService.js';
import type { LogStorageService, SqliteDatabase } from './LogStorageService.js';
import { checkQueryAbort } from './queryCancellation.js';

interface RawLogRow {
  id: string;
  timestamp: number | bigint;
  level: string;
  message: string;
  trace_id: string | null;
  span_id: string | null;
  parent_span_id: string | null;
  service: string;
  hostname: string | null;
  pid: number | null;
  metadata: string | null;
  error_type: string | null;
  error_message: string | null;
  error_stack: string | null;
  session_id: string | null;
  workflow_run_id: string | null;
  workflow_name: string | null;
  job_name: string | null;
  job_id: string | null;
  agent_name: string | null;
  parent_session_id: string | null;
  workflow_run_key: string | null;
  workflow_id: string | null;
  workflow_workspace: string | null;
  step_name: string | null;
  phase: string | null;
  signal_type: string | null;
  duration_ms: number | null;
  created_at: number | bigint;
}

const LOG_COLUMNS = `
  id, timestamp, level, message, trace_id, span_id, parent_span_id,
  service, hostname, pid, metadata, error_type, error_message, error_stack,
  session_id, workflow_run_id, workflow_name, job_name, job_id, agent_name,
  parent_session_id, workflow_run_key, workflow_id, workflow_workspace,
  step_name, phase, signal_type, duration_ms, created_at
`;

interface RawCountRow {
  count: number | bigint;
}

function asRows<T>(rows: unknown): T[] {
  return rows as unknown as T[];
}

// Positional encoding in rollupFold.classify. Project raw column names for filter parity.
function supportsStatsRollup(filters: QueryFilters): boolean {
  return !(
    filters.traceId ||
    filters.spanId ||
    filters.errorType ||
    filters.sessionId ||
    filters.parentSessionId ||
    filters.workflowRunId ||
    filters.workflowName ||
    filters.workflowRunKey ||
    filters.workflowId ||
    filters.workflowWorkspace ||
    filters.jobName ||
    filters.jobId ||
    filters.agentName ||
    filters.stepName ||
    filters.phase
  );
}

type StatsSource = { sqlite: SqliteDatabase; segment: ReportSegment };

const statsGroups = {
  both: 'service',
  level: "''",
  service: 'service',
  agent: "COALESCE(agent_name, 'unknown')",
  workflow: "COALESCE(workflow_name, workflow_id, 'unknown')",
  job: "COALESCE(job_name, 'unknown')",
  signal: "COALESCE(signal_type, 'log')",
  total: "''",
};

function snapshot<T>(sqlite: SqliteDatabase, read: () => T): T {
  sqlite.exec('SAVEPOINT stats_report');
  try {
    return read();
  } finally {
    sqlite.exec('RELEASE stats_report');
  }
}

// SQLite BINARY sorts UTF-8 by code point, not UTF-16 code unit.
function binaryOrder(a: string, b: string) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const diff = a.codePointAt(i)! - b.codePointAt(i)!;
    if (diff) return diff;
  }
  return a.length - b.length;
}

export class LogQueryService {
  constructor(private storage: LogStorageService) {}

  /**
   * Get SQLite client from storage service, ensuring initialization.
   */
  private async getSqlite() {
    await this.storage.ensureInitialized();
    return this.storage.getSqliteClient();
  }

  private mapRow(row: RawLogRow): Log {
    return {
      id: row.id,
      timestamp: new Date(Number(row.timestamp)),
      level: row.level,
      message: row.message,
      traceId: row.trace_id,
      spanId: row.span_id,
      parentSpanId: row.parent_span_id,
      service: row.service,
      hostname: row.hostname,
      pid: row.pid,
      metadata: row.metadata ? JSON.parse(row.metadata) : null,
      errorType: row.error_type,
      errorMessage: row.error_message,
      errorStack: row.error_stack,
      sessionId: row.session_id,
      workflowRunId: row.workflow_run_id,
      workflowName: row.workflow_name,
      jobName: row.job_name,
      jobId: row.job_id,
      agentName: row.agent_name,
      parentSessionId: row.parent_session_id,
      workflowRunKey: row.workflow_run_key,
      workflowId: row.workflow_id,
      workflowWorkspace: row.workflow_workspace,
      stepName: row.step_name,
      phase: row.phase,
      signalType: row.signal_type ?? 'log',
      durationMs: row.duration_ms,
      createdAt: new Date(Number(row.created_at)),
    };
  }

  private buildWhereClause(filters: Partial<QueryFilters & AgentIssueFilters>) {
    let whereSql = 'WHERE 1 = 1';
    const params: Array<string | number> = [];

    if (filters.level) {
      const levels = Array.isArray(filters.level) ? filters.level : [filters.level];
      whereSql += ` AND level IN (${levels.map(() => '?').join(',')})`;
      params.push(...levels);
    }

    if (filters.service) {
      const services = Array.isArray(filters.service) ? filters.service : [filters.service];
      whereSql += ` AND service IN (${services.map(() => '?').join(',')})`;
      params.push(...services);
    }

    if (filters.traceId) {
      whereSql += ' AND trace_id = ?';
      params.push(filters.traceId);
    }

    if (filters.spanId) {
      whereSql += ' AND span_id = ?';
      params.push(filters.spanId);
    }

    if ('errorType' in filters && filters.errorType) {
      whereSql += ' AND error_type = ?';
      params.push(filters.errorType);
    }

    if (filters.sessionId) {
      whereSql += ' AND session_id = ?';
      params.push(filters.sessionId);
    }

    if (filters.workflowRunId) {
      whereSql += ' AND workflow_run_id = ?';
      params.push(filters.workflowRunId);
    }

    if (filters.workflowName) {
      whereSql += ' AND workflow_name = ?';
      params.push(filters.workflowName);
    }

    if (filters.jobName) {
      whereSql += ' AND job_name = ?';
      params.push(filters.jobName);
    }

    if (filters.jobId) {
      whereSql += ' AND job_id = ?';
      params.push(filters.jobId);
    }

    if (filters.agentName) {
      whereSql += ' AND agent_name = ?';
      params.push(filters.agentName);
    }

    if ('parentSessionId' in filters && filters.parentSessionId) {
      whereSql += ' AND parent_session_id = ?';
      params.push(filters.parentSessionId);
    }

    if (filters.workflowRunKey) {
      whereSql += ' AND workflow_run_key = ?';
      params.push(filters.workflowRunKey);
    }

    if ('workflowId' in filters && filters.workflowId) {
      whereSql += ' AND workflow_id = ?';
      params.push(filters.workflowId);
    }

    if (filters.workflowWorkspace) {
      whereSql += ' AND workflow_workspace = ?';
      params.push(filters.workflowWorkspace);
    }

    if (filters.stepName) {
      whereSql += ' AND step_name = ?';
      params.push(filters.stepName);
    }

    if (filters.phase) {
      whereSql += ' AND phase = ?';
      params.push(filters.phase);
    }

    if ('signalType' in filters && filters.signalType) {
      whereSql += " AND COALESCE(signal_type, 'log') = ?";
      params.push(filters.signalType);
    }

    if (filters.startTime) {
      whereSql += ' AND timestamp >= ?';
      params.push(filters.startTime.getTime());
    }

    if (filters.endTime) {
      whereSql += ' AND timestamp <= ?';
      params.push(filters.endTime.getTime());
    }

    return { whereSql, params };
  }

  async filterByLevel(level: LogLevel | LogLevel[], limit = 100): Promise<Log[]> {
    try {
      const sqlite = await this.getSqlite();
      const { whereSql, params } = this.buildWhereClause({ level });
      const rows = sqlite
        .prepare(
          `
          SELECT ${LOG_COLUMNS}
          FROM logs
          ${whereSql}
          ORDER BY timestamp DESC
          LIMIT ?
        `,
        )
        .all(...params, limit);

      return asRows<RawLogRow>(rows).map((row) => this.mapRow(row));
    } catch (error) {
      throw new Error(`Failed to filter by level: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  async filterByTrace(traceId: string, filters: QueryFilters = {}, limit?: number): Promise<Log[]> {
    try {
      const sqlite = await this.getSqlite();
      const { whereSql, params } = this.buildWhereClause({ ...filters, traceId });
      const rows = sqlite
        .prepare(
          `
          SELECT ${LOG_COLUMNS}
          FROM logs
          ${whereSql}
          ORDER BY timestamp ASC, (parent_span_id IS NOT NULL), rowid
          LIMIT ? OFFSET ?
        `,
        )
        .all(...params, limit ?? -1, filters.offset ?? 0);

      return asRows<RawLogRow>(rows).map((row) => this.mapRow(row));
    } catch (error) {
      throw new Error(`Failed to filter by trace: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  async filterByTimeRange(start: Date, end: Date): Promise<Log[]> {
    try {
      const sqlite = await this.getSqlite();
      const rows = sqlite
        .prepare(
          `
          SELECT ${LOG_COLUMNS}
          FROM logs
          WHERE timestamp >= ? AND timestamp <= ?
          ORDER BY timestamp ASC
        `,
        )
        .all(start.getTime(), end.getTime());

      return asRows<RawLogRow>(rows).map((row) => this.mapRow(row));
    } catch (error) {
      throw new Error(`Failed to filter by time range: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  async filterByService(service: string | string[]): Promise<Log[]> {
    try {
      const sqlite = await this.getSqlite();
      const services = Array.isArray(service) ? service : [service];
      const rows = sqlite
        .prepare(
          `
          SELECT ${LOG_COLUMNS}
          FROM logs
          WHERE service IN (${services.map(() => '?').join(',')})
          ORDER BY timestamp ASC
        `,
        )
        .all(...services);

      return asRows<RawLogRow>(rows).map((row) => this.mapRow(row));
    } catch (error) {
      throw new Error(`Failed to filter by service: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  /**
   * Filter logs by an exact agent-run scoping value (session / workflow run / job).
   * Returns the run's logs in chronological order for review.
   */
  private async filterByColumn(
    column: 'session_id' | 'workflow_run_id' | 'workflow_name' | 'job_name',
    value: string,
    limit = 1000,
  ): Promise<Log[]> {
    try {
      const sqlite = await this.getSqlite();
      const rows = sqlite
        .prepare(
          `
          SELECT ${LOG_COLUMNS}
          FROM logs
          WHERE ${column} = ?
          ORDER BY timestamp ASC
          LIMIT ?
        `,
        )
        .all(value, limit);

      return asRows<RawLogRow>(rows).map((row) => this.mapRow(row));
    } catch (error) {
      throw new Error(`Failed to filter by ${column}: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  async filterBySession(sessionId: string, limit = 1000): Promise<Log[]> {
    return this.filterByColumn('session_id', sessionId, limit);
  }

  async filterByWorkflowRun(workflowRunId: string, limit = 1000): Promise<Log[]> {
    return this.filterByColumn('workflow_run_id', workflowRunId, limit);
  }

  async filterByWorkflowName(workflowName: string, limit = 1000): Promise<Log[]> {
    return this.filterByColumn('workflow_name', workflowName, limit);
  }

  /**
   * Classify a log entry as an agent-run problem, if it is one.
   *
   * Agent problems are detected from event semantics, not just severity: Claude
   * Code emits tool failures as INFO-level `tool_result` events with
   * success=false, so a pure level filter misses them.
   */
  private classifyAgentIssue(log: Log): AgentIssue | null {
    const md = (log.metadata ?? {}) as Record<string, unknown>;
    const message = log.message ?? '';
    // Effect marks failed exec spans as errors. Count the owning terminal tool_result only.
    if (log.signalType === 'span' && message === '[SPAN] codemode.exec') return null;
    const str = (value: unknown): string | null =>
      value == null ? null : typeof value === 'string' ? value : (JSON.stringify(value) ?? null);

    const tool = str(md.tool_name) ?? str(md['tool.name']);
    const errorType = str(md.error_type) ?? log.errorType;
    const statusCode = str(md.status_code);
    const model = str(md.model);
    const success = md.success;
    const toolResultError = md['tool.result.error'];
    const isToolFailure =
      success === false || success === 'false' || toolResultError === true || toolResultError === 'true';
    const decision = str(md.decision);
    const browseToolCategory = str(md['browse_tool.error.category']);

    let category: AgentIssueCategory | null = null;
    let detail: string | null = null;
    let structuredDetail: string | undefined;

    if (browseToolCategory === 'caller_validation' || browseToolCategory === 'caller_execution') {
      category = 'caller_error';
      detail = str(md['error.message']) ?? log.errorMessage;
    } else if (browseToolCategory === 'spec_failure') {
      category = 'expected_failure';
      detail = str(md['error.message']) ?? log.errorMessage;
    } else if (browseToolCategory === 'page_state') {
      category = 'page_state';
      detail = str(md['error.message']) ?? log.errorMessage;
    } else if (browseToolCategory === 'infrastructure_failure') {
      category = 'infrastructure_failure';
      detail = str(md['error.message']) ?? log.errorMessage;
    } else if (message.includes('api_error')) {
      category = 'api_error';
      detail = str(md.error) ?? log.errorMessage;
    } else if (message.includes('api_retries_exhausted')) {
      category = 'api_retries_exhausted';
      detail = str(md.error);
    } else if (message.includes('api_refusal')) {
      category = 'api_refusal';
      detail = str(md.category) ?? str(md.reason);
    } else if ((message.includes('tool_result') || message.includes('tool error')) && isToolFailure) {
      const kind = md['failure.kind'];
      // A tool that rejected its input reports the caller's mistake, not its own failure.
      category = toolFailureCategory(md);
      const reason = md['failure.reason'];
      const exitCode = md.exit_code;
      const components: string[] = [];
      if (
        typeof kind === 'string' &&
        ['timeout', 'exit_code', 'not_found', 'permission', 'validation', 'aborted', 'unknown'].includes(kind)
      )
        components.push(`kind=${kind}`);
      if (typeof reason === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(reason))
        components.push(`reason=${reason}`);
      for (const key of ['origin', 'operation', 'code']) {
        const value = md['failure.' + key];
        if (typeof value === 'string' && /^[a-z][\w./-]{0,159}$/u.test(value)) components.push(key + '=' + value);
      }
      if (typeof exitCode === 'number' && Number.isFinite(exitCode)) components.push(`exit_code=${exitCode}`);
      if (components.length > 0) structuredDetail = components.join(';');
      detail =
        structuredDetail ??
        (tool === 'exec' || tool === 'run_script' || tool === 'discover'
          ? null
          : (str(md.tool_input) ?? str(md.error) ?? log.errorMessage));
    } else if (message.includes('tool_decision') && decision === 'reject') {
      category = 'tool_rejected';
      detail = str(md.source);
    } else if (log.level === 'error' || log.level === 'fatal' || log.errorType) {
      category = 'log_error';
      detail = log.errorMessage ?? message;
    }

    // Classified tool/API outcomes have log records; only bare error spans count here.
    if (!category || (log.signalType === 'span' && category !== 'log_error')) {
      return null;
    }

    const normalizedDetail = (detail ?? message)
      .toLowerCase()
      .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/g, '<id>')
      .replace(/\b\d+\b/g, '<n>')
      .slice(0, 300);
    // Fixed structured causes must retain their exact codes, including distinct numerical exits.
    const fingerprint = [category, log.service, tool ?? '', errorType ?? '', structuredDetail ?? normalizedDetail].join(
      '|',
    );

    return {
      category,
      timestamp: log.timestamp,
      level: log.level,
      message,
      service: log.service,
      sessionId: log.sessionId,
      workflowRunId: log.workflowRunId,
      workflowName: log.workflowName,
      jobName: log.jobName,
      jobId: log.jobId,
      agentName: log.agentName,
      stepName: log.stepName,
      tool,
      errorType,
      statusCode,
      model,
      detail: detail ? detail.slice(0, 500) : null,
      traceId: log.traceId,
      spanId: log.spanId,
      fingerprint,
      occurrenceCount: 1,
    };
  }

  /**
   * Scan telemetry for agent-run problems (tool failures, API errors/refusals,
   * retries exhausted, rejected tools, error logs) and aggregate them for
   * harness review. Filterable by session / workflow run / workflow name / job.
   */
  async analyzeAgentIssues(
    filters: AgentIssueFilters = {},
    options: { scanLimit?: number; sampleLimit?: number; sampleOffset?: number } = {},
  ): Promise<AgentIssuesReport> {
    try {
      const sqlite = await this.getSqlite();
      const scanLimit = options.scanLimit ?? 50000;
      const sampleLimit = options.sampleLimit ?? 100;
      const sampleOffset = options.sampleOffset ?? 0;
      const { whereSql, params } = this.buildWhereClause(filters);

      const { rows, matchingLogs } = snapshot(sqlite, () => {
        const rows = asRows<RawLogRow>(
          sqlite
            .prepare(`SELECT ${LOG_COLUMNS} FROM logs ${whereSql} AND po_check_abort()
          ORDER BY timestamp DESC, rowid DESC LIMIT ?`)
            .all(...params, scanLimit),
        );
        const matchingLogs =
          rows.length < scanLimit
            ? rows.length
            : (this.statsRows(
                reportSegments(this.storage, filters, supportsStatsRollup(filters)).map((segment) => ({
                  sqlite,
                  segment,
                })),
                filters,
                'total',
              )[0]?.count ?? 0);
        return { rows, matchingLogs };
      });

      const byCategory: Record<string, number> = {};
      const byTool: Record<string, number> = {};
      const byErrorType: Record<string, number> = {};
      const bySession: Record<string, number> = {};
      const issues: AgentIssue[] = [];
      const incidents = new Map<string, AgentIssue>();

      const terminal = new Set<string>();
      for (const row of rows) {
        const log = this.mapRow(row);
        const issue = this.classifyAgentIssue(log);
        if (!issue) {
          continue;
        }

        const callId = (log.metadata as Record<string, unknown> | null)?.['tool.call.id'];
        if (
          (issue.tool === 'exec' || issue.tool === 'run_script' || issue.tool === 'discover') &&
          log.message?.includes('tool_result') &&
          issue.sessionId &&
          typeof callId === 'string' &&
          callId
        ) {
          const key = JSON.stringify([issue.sessionId, callId]);
          if (terminal.has(key)) continue;
          terminal.add(key);
        }
        byCategory[issue.category] = (byCategory[issue.category] ?? 0) + 1;
        if (issue.tool) {
          byTool[issue.tool] = (byTool[issue.tool] ?? 0) + 1;
        }
        if (issue.errorType) {
          byErrorType[issue.errorType] = (byErrorType[issue.errorType] ?? 0) + 1;
        }
        if (issue.sessionId) {
          bySession[issue.sessionId] = (bySession[issue.sessionId] ?? 0) + 1;
        }
        issues.push(issue);
        const incidentKey = `${issue.traceId ?? issue.sessionId ?? issue.workflowRunId ?? 'global'}|${issue.fingerprint}`;
        const existing = incidents.get(incidentKey);
        if (existing) {
          existing.occurrenceCount += 1;
        } else {
          incidents.set(incidentKey, issue);
        }
      }

      return {
        scanned: rows.length,
        matchingLogs,
        truncated: rows.length < matchingLogs,
        coveragePercent: matchingLogs === 0 ? 100 : Math.round((rows.length / matchingLogs) * 10000) / 100,
        oldestScannedTimestamp: rows.length > 0 ? new Date(Number(rows[rows.length - 1].timestamp)) : null,
        totalIssues: issues.length,
        uniqueIncidents: incidents.size,
        byCategory,
        byTool,
        byErrorType,
        bySession,
        issues: [...incidents.values()].slice(sampleOffset, sampleOffset + sampleLimit),
      };
    } catch (error) {
      throw new Error(`Failed to analyze agent issues: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  async filterByJob(jobName: string, limit = 1000): Promise<Log[]> {
    return this.filterByColumn('job_name', jobName, limit);
  }

  async getTraceTimeline(traceId: string, filters: QueryFilters = {}, limit?: number): Promise<TraceTimelineEntry[]> {
    try {
      const logEntries = await this.filterByTrace(traceId, filters, limit);
      const timeline: TraceTimelineEntry[] = [];

      for (let i = 0; i < logEntries.length; i += 1) {
        const entry = logEntries[i];
        timeline.push({
          timestamp: entry.timestamp,
          service: entry.service,
          spanId: entry.spanId ?? null,
          parentSpanId: entry.parentSpanId ?? null,
          level: entry.level as LogLevel,
          message: entry.message,
          duration: entry.durationMs ?? undefined,
          signalType: (entry.signalType ?? 'log') as 'log' | 'span',
          errorType: entry.errorType,
          errorMessage: entry.errorMessage,
        });
      }

      return timeline;
    } catch (error) {
      throw new Error(`Failed to get trace timeline: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  private readStats<T>(
    sqlite: SqliteDatabase,
    filters: QueryFilters,
    supported: boolean,
    read: (sources: StatsSource[]) => T,
  ): T | Promise<T> {
    const local = () => read(reportSegments(this.storage, filters, supported).map((segment) => ({ sqlite, segment })));
    if (!this.storage.hasSharedMetrics()) return snapshot(sqlite, local);
    const segments = reportSegments(this.storage, filters, supported);
    if (!segments.some((segment) => segment.kind === 'raw')) return snapshot(sqlite, local);
    return this.storage.withHistory(async (newestFirst) =>
      snapshot(sqlite, () => {
        assertRawCoverage(this.storage, newestFirst, segments);
        return read(
          segments.flatMap((segment) =>
            segment.kind === 'rollup'
              ? [{ sqlite, segment }]
              : newestFirst.map((reader) => ({ sqlite: reader.getSqliteClient(), segment })),
          ),
        );
      }),
    );
  }

  private statsRows(sources: StatsSource[], filters: QueryFilters, group: keyof typeof statsGroups): LogAggregation[] {
    const { whereSql, params } = this.buildWhereClause({ ...filters, startTime: undefined, endTime: undefined });
    const groups = new Map<string, LogAggregation>();
    const levelSql = group === 'both' || group === 'level' ? 'level' : "''";
    for (const { sqlite, segment } of sources) {
      checkQueryAbort(sqlite);
      const rolled = segment.kind === 'rollup';
      const source = rolled ? 'log_stats_15m' : 'logs';
      const rows = sqlite
        .prepare(`SELECT ${statsGroups[group]} AS service, ${levelSql} AS level, ${rolled ? 'SUM(records)' : 'COUNT(*)'} AS count
        FROM ${source} ${whereSql} AND ${rolled ? 'bucket_start' : 'timestamp'} BETWEEN ? AND ? AND po_check_abort()
        ${group === 'total' ? '' : 'GROUP BY 1, 2'}`)
        .iterate(...params, segment.start, segment.end);
      for (const row of rows) {
        const service = String(row.service);
        const level = row.level as LogLevel;
        const key = JSON.stringify([service, level]);
        const existing = groups.get(key);
        if (existing) existing.count += Number(row.count);
        else groups.set(key, { service, level, count: Number(row.count) });
      }
    }
    return [...groups.values()].sort((a, b) => binaryOrder(a.service, b.service) || binaryOrder(a.level, b.level));
  }

  async getStatistics(
    timeRange?: { start: Date; end: Date },
    groupBy: 'level' | 'service' | 'both' | 'agent' | 'workflow' | 'job' | 'signal' = 'both',
    signalType: 'log' | 'span' | 'all' = 'log',
    filters: QueryFilters = {},
  ): Promise<LogAggregation[]> {
    try {
      const sqlite = await this.getSqlite();
      const scope = {
        ...filters,
        ...(timeRange ? { startTime: timeRange.start, endTime: timeRange.end } : {}),
        ...(signalType === 'all' ? {} : { signalType }),
      };
      const supported =
        groupBy !== 'agent' && groupBy !== 'workflow' && groupBy !== 'job' && supportsStatsRollup(scope);
      return await this.readStats(sqlite, scope, supported, (sources) => this.statsRows(sources, scope, groupBy));
    } catch (error) {
      throw new Error(`Failed to get statistics: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  async getActiveServices(filters: QueryFilters = {}, limit?: number): Promise<string[]> {
    try {
      const sqlite = await this.getSqlite();
      const offset = Math.max(0, filters.offset ?? 0);
      return await this.readStats(sqlite, filters, supportsStatsRollup(filters), (sources) => {
        const names = new Set<string>();
        const { whereSql, params } = this.buildWhereClause({ ...filters, startTime: undefined, endTime: undefined });
        for (const { sqlite, segment } of sources) {
          const rolled = segment.kind === 'rollup';
          const source = rolled ? 'log_stats_15m' : 'logs';
          const sql = `SELECT DISTINCT service FROM ${source} ${whereSql} AND ${rolled ? 'bucket_start' : 'timestamp'} BETWEEN ? AND ? AND po_check_abort()`;
          for (const row of sqlite.prepare(sql).iterate(...params, segment.start, segment.end))
            names.add(String(row.service));
        }
        return [...names]
          .sort(binaryOrder)
          .slice(offset, limit === undefined || limit < 0 ? undefined : offset + limit);
      });
    } catch (error) {
      throw new Error(`Failed to get active services: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  async countByLevel(level: LogLevel | LogLevel[]): Promise<number> {
    try {
      const sqlite = await this.getSqlite();
      const levels = Array.isArray(level) ? level : [level];
      const rows = sqlite
        .prepare(
          `
          SELECT COUNT(*) as count
          FROM logs
          WHERE level IN (${levels.map(() => '?').join(',')})
        `,
        )
        .all(...levels);

      return Number(asRows<RawCountRow>(rows)[0]?.count ?? 0);
    } catch (error) {
      throw new Error(`Failed to count by level: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  async countByService(service: string | string[]): Promise<number> {
    try {
      const sqlite = await this.getSqlite();
      const services = Array.isArray(service) ? service : [service];
      const rows = sqlite
        .prepare(
          `
          SELECT COUNT(*) as count
          FROM logs
          WHERE service IN (${services.map(() => '?').join(',')})
        `,
        )
        .all(...services);

      return Number(asRows<RawCountRow>(rows)[0]?.count ?? 0);
    } catch (error) {
      throw new Error(`Failed to count by service: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  async countByTrace(traceId: string): Promise<number> {
    try {
      const sqlite = await this.getSqlite();
      const rows = asRows<RawCountRow>(
        sqlite.prepare('SELECT COUNT(*) as count FROM logs WHERE trace_id = ?').all(traceId),
      );

      return Number(rows[0]?.count ?? 0);
    } catch (error) {
      throw new Error(`Failed to count by trace: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  async queryLogs(options: QueryFilters & { order?: 'asc' | 'desc'; includeTotal?: boolean }) {
    const { startTime, endTime, order, limit, offset, includeTotal } = normalizeLogSearch({
      startTime: options.startTime?.toISOString(),
      endTime: options.endTime?.toISOString(),
      order: options.order,
      limit: options.limit,
      offset: options.offset,
      includeTotal: options.includeTotal,
    });
    const direction = order === 'asc' ? 'ASC' : 'DESC';
    const { whereSql, params } = this.buildWhereClause({
      ...options,
      startTime: new Date(startTime),
      endTime: new Date(endTime),
    });
    const source = `FROM logs ${whereSql} AND po_check_abort()`;
    const sqlite = await this.getSqlite();
    checkQueryAbort(sqlite);
    sqlite.exec('BEGIN DEFERRED');
    try {
      const rows = asRows<RawLogRow>(
        sqlite
          .prepare(
            `SELECT ${LOG_COLUMNS} ${source} ORDER BY timestamp ${direction}, rowid ${direction} LIMIT ? OFFSET ?`,
          )
          .all(...params, limit + 1, offset),
      );
      checkQueryAbort(sqlite);
      const total = includeTotal
        ? Number(sqlite.prepare(`SELECT COUNT(*) AS count ${source}`).get(...params)?.count)
        : undefined;
      const hasMore = rows.length > limit;
      let truncated = hasMore || offset > 0;
      if (offset > 0 && !rows.length) {
        truncated =
          total !== undefined ? total > 0 : Boolean(sqlite.prepare(`SELECT 1 ${source} LIMIT 1`).get(...params));
      }
      checkQueryAbort(sqlite);
      const logs = rows.slice(0, limit).map((row) => this.mapRow(row));
      sqlite.exec('COMMIT');
      return {
        logs,
        ...(total === undefined ? {} : { total }),
        pagination: { offset, limit, hasMore, nextOffset: hasMore ? offset + logs.length : null },
        window: { startTime, endTime },
        truncated,
      };
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw error;
    }
  }
}
