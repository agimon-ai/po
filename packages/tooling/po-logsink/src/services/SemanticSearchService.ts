/**
 * SemanticSearchService
 *
 * Hybrid semantic search on logs using local embeddings and sqlite-vec.
 */

import type { PoLogger } from '@agimon-ai/po-contract/observability';

import type { Log } from '../models/schema.js';
import type { SearchOptions } from '../types/log.types.js';
import { createLogSinkLogger } from '../utils/logger.js';
import type { EmbeddingService } from './EmbeddingService.js';
import type { LogSearchService } from './LogSearchService.js';
import type { LogStorageService } from './LogStorageService.js';
export interface SemanticSearchResult extends Log {
  distance: number;
  score: number;
}

interface SemanticSearchFilters extends Omit<SearchOptions, 'query'> {
  offset?: number;
}

interface SemanticSearchRow {
  id: string;
  timestamp: number;
  level: string;
  message: string;
  traceId: string | null;
  spanId: string | null;
  parentSpanId: string | null;
  service: string;
  hostname: string | null;
  pid: number | null;
  metadata: string | null;
  errorType: string | null;
  errorMessage: string | null;
  errorStack: string | null;
  sessionId: string | null;
  workflowRunId: string | null;
  workflowName: string | null;
  jobName: string | null;
  jobId: string | null;
  agentName: string | null;
  parentSessionId: string | null;
  workflowRunKey: string | null;
  workflowId: string | null;
  workflowWorkspace: string | null;
  stepName: string | null;
  phase: string | null;
  signalType: string | null;
  durationMs: number | null;
  createdAt: number;
  distance: number;
}

function asRows<T>(rows: unknown): T[] {
  return rows as unknown as T[];
}

function addEqualsFilter(
  filters: SemanticSearchFilters,
  key: keyof SemanticSearchFilters,
  column: string,
  whereParts: string[],
  params: Array<string | number>,
): void {
  const value = filters[key];
  if (typeof value !== 'string') {
    return;
  }

  whereParts.push(`${column} = ?`);
  params.push(value);
}

export class SemanticSearchService {
  private readonly logger: PoLogger;

  constructor(
    private storage: LogStorageService,
    private searchService: LogSearchService,
    private embeddings: EmbeddingService,
    logger?: PoLogger,
  ) {
    this.logger = logger ?? createLogSinkLogger();
  }

  async isAvailable(): Promise<boolean> {
    return this.embeddings.isAvailable();
  }

  private mapRow(row: SemanticSearchRow): SemanticSearchResult {
    const score = 1 / (1 + row.distance);

    return {
      id: row.id,
      timestamp: new Date(row.timestamp),
      level: row.level,
      message: row.message,
      traceId: row.traceId,
      spanId: row.spanId,
      parentSpanId: row.parentSpanId,
      service: row.service,
      hostname: row.hostname,
      pid: row.pid,
      metadata: row.metadata ? JSON.parse(row.metadata) : null,
      errorType: row.errorType,
      errorMessage: row.errorMessage,
      errorStack: row.errorStack,
      sessionId: row.sessionId,
      workflowRunId: row.workflowRunId,
      workflowName: row.workflowName,
      jobName: row.jobName,
      jobId: row.jobId,
      agentName: row.agentName,
      parentSessionId: row.parentSessionId,
      workflowRunKey: row.workflowRunKey,
      workflowId: row.workflowId,
      workflowWorkspace: row.workflowWorkspace,
      stepName: row.stepName,
      phase: row.phase,
      signalType: row.signalType ?? 'log',
      durationMs: row.durationMs,
      createdAt: new Date(row.createdAt),
      distance: row.distance,
      score,
    };
  }

  private mapFallbackRow(
    row: Awaited<ReturnType<LogSearchService['searchLogsPaginated']>>['results'][number],
  ): SemanticSearchResult {
    if (row.rank === undefined) throw new Error('Missing relevance rank');
    return {
      ...row,
      distance: Number.POSITIVE_INFINITY,
      score: 1 / (1 + Math.max(0, Math.abs(row.rank))),
    };
  }

  private buildFilterSql(filters: SemanticSearchFilters = {}) {
    const whereParts = ['1 = 1'];
    const params: Array<string | number> = [];

    if (filters.service) {
      const services = Array.isArray(filters.service) ? filters.service : [filters.service];
      whereParts.push(`logs.service IN (${services.map(() => '?').join(',')})`);
      params.push(...services);
    }

    if (filters.level) {
      const levels = Array.isArray(filters.level) ? filters.level : [filters.level];
      whereParts.push(`logs.level IN (${levels.map(() => '?').join(',')})`);
      params.push(...levels);
    }

    addEqualsFilter(filters, 'traceId', 'logs.trace_id', whereParts, params);
    addEqualsFilter(filters, 'spanId', 'logs.span_id', whereParts, params);
    addEqualsFilter(filters, 'errorType', 'logs.error_type', whereParts, params);
    addEqualsFilter(filters, 'sessionId', 'logs.session_id', whereParts, params);
    addEqualsFilter(filters, 'workflowRunId', 'logs.workflow_run_id', whereParts, params);
    addEqualsFilter(filters, 'workflowName', 'logs.workflow_name', whereParts, params);
    addEqualsFilter(filters, 'jobName', 'logs.job_name', whereParts, params);
    addEqualsFilter(filters, 'jobId', 'logs.job_id', whereParts, params);
    addEqualsFilter(filters, 'agentName', 'logs.agent_name', whereParts, params);
    addEqualsFilter(filters, 'parentSessionId', 'logs.parent_session_id', whereParts, params);
    addEqualsFilter(filters, 'workflowRunKey', 'logs.workflow_run_key', whereParts, params);
    addEqualsFilter(filters, 'workflowId', 'logs.workflow_id', whereParts, params);
    addEqualsFilter(filters, 'workflowWorkspace', 'logs.workflow_workspace', whereParts, params);
    addEqualsFilter(filters, 'stepName', 'logs.step_name', whereParts, params);
    addEqualsFilter(filters, 'phase', 'logs.phase', whereParts, params);
    addEqualsFilter(filters, 'signalType', "COALESCE(logs.signal_type, 'log')", whereParts, params);

    if (filters.startTime) {
      whereParts.push('logs.timestamp >= ?');
      params.push(filters.startTime.getTime());
    }

    if (filters.endTime) {
      whereParts.push('logs.timestamp <= ?');
      params.push(filters.endTime.getTime());
    }

    const whereSql = `WHERE ${whereParts.join(' AND ')}`;
    return { whereSql, params };
  }

  async indexMissingLogs(filters: Omit<SemanticSearchFilters, 'offset'> = {}, batchSize = 100): Promise<number> {
    const sqlite = this.storage.getSqliteClient();
    let indexed = 0;

    while (true) {
      const { whereSql, params } = this.buildFilterSql(filters);
      const rows = asRows<Omit<SemanticSearchRow, 'distance'>>(
        sqlite
          .prepare(
            `
          SELECT
            logs.id as id,
            logs.timestamp as timestamp,
            logs.level as level,
            logs.message as message,
            logs.trace_id as traceId,
            logs.span_id as spanId,
            logs.parent_span_id as parentSpanId,
            logs.service as service,
            logs.hostname as hostname,
            logs.pid as pid,
            logs.metadata as metadata,
            logs.error_type as errorType,
            logs.error_message as errorMessage,
            logs.error_stack as errorStack,
            logs.session_id as sessionId,
            logs.workflow_run_id as workflowRunId,
            logs.workflow_name as workflowName,
            logs.job_name as jobName,
            logs.job_id as jobId,
            logs.agent_name as agentName,
            logs.parent_session_id as parentSessionId,
            logs.workflow_run_key as workflowRunKey,
            logs.workflow_id as workflowId,
            logs.workflow_workspace as workflowWorkspace,
            logs.step_name as stepName,
            logs.phase as phase,
            logs.signal_type as signalType,
            logs.duration_ms as durationMs,
            logs.created_at as createdAt
          FROM logs
          LEFT JOIN log_embeddings ON log_embeddings.log_id = logs.id
          ${whereSql}
            AND log_embeddings.log_id IS NULL
          ORDER BY logs.timestamp ASC
          LIMIT ?
        `,
          )
          .all(...params, batchSize),
      );

      if (rows.length === 0) {
        return indexed;
      }

      await this.embeddings.indexLogs(
        rows.map((row) => ({
          id: row.id,
          timestamp: new Date(row.timestamp),
          level: row.level,
          message: row.message,
          traceId: row.traceId,
          spanId: row.spanId,
          parentSpanId: row.parentSpanId,
          service: row.service,
          hostname: row.hostname,
          pid: row.pid,
          metadata: row.metadata ? JSON.parse(row.metadata) : null,
          errorType: row.errorType,
          errorMessage: row.errorMessage,
          errorStack: row.errorStack,
          sessionId: row.sessionId,
          workflowRunId: row.workflowRunId,
          workflowName: row.workflowName,
          jobName: row.jobName,
          jobId: row.jobId,
          agentName: row.agentName,
          parentSessionId: row.parentSessionId,
          workflowRunKey: row.workflowRunKey,
          workflowId: row.workflowId,
          workflowWorkspace: row.workflowWorkspace,
          stepName: row.stepName,
          phase: row.phase,
          signalType: row.signalType ?? 'log',
          durationMs: row.durationMs,
          createdAt: new Date(row.createdAt),
        })),
      );

      indexed += rows.length;
    }
  }

  async searchLogs(
    query: string,
    filters: Omit<SemanticSearchFilters, 'query'> = {},
    limit = 100,
  ): Promise<SemanticSearchResult[]> {
    const { results } = await this.searchLogsPaginated(query, { ...filters, offset: 0 }, limit);
    return results;
  }

  async searchLogsPaginated(
    query: string,
    filters: SemanticSearchFilters = {},
    limit = 100,
  ): Promise<{ results: SemanticSearchResult[]; total: number }> {
    try {
      await this.storage.ensureInitialized();
      if (!(await this.embeddings.isAvailable())) {
        const fallback = await this.searchService.searchLogsPaginated(
          query,
          { ...filters, order: 'relevance', includeTotal: true },
          limit,
        );
        if (fallback.total === undefined) throw new Error('Missing exact FTS fallback total');
        return {
          results: fallback.results.map((row) => this.mapFallbackRow(row)),
          total: fallback.total,
        };
      }

      await this.indexMissingLogs(filters);

      const sqlite = this.storage.getSqliteClient();
      const queryEmbedding = await this.embeddings.embedText(query);
      const queryVector = JSON.stringify(queryEmbedding);
      const { whereSql, params } = this.buildFilterSql(filters);
      const offset = filters.offset ?? 0;

      const countSql = `
        SELECT COUNT(*) as total
        FROM log_embeddings
        JOIN logs ON logs.id = log_embeddings.log_id
        ${whereSql}
      `;

      const dataSql = `
        SELECT
          logs.id as id,
          logs.timestamp as timestamp,
          logs.level as level,
          logs.message as message,
          logs.trace_id as traceId,
          logs.span_id as spanId,
          logs.parent_span_id as parentSpanId,
          logs.service as service,
          logs.hostname as hostname,
          logs.pid as pid,
          logs.metadata as metadata,
          logs.error_type as errorType,
          logs.error_message as errorMessage,
          logs.error_stack as errorStack,
          logs.session_id as sessionId,
          logs.workflow_run_id as workflowRunId,
          logs.workflow_name as workflowName,
          logs.job_name as jobName,
          logs.job_id as jobId,
          logs.agent_name as agentName,
          logs.parent_session_id as parentSessionId,
          logs.workflow_run_key as workflowRunKey,
          logs.workflow_id as workflowId,
          logs.workflow_workspace as workflowWorkspace,
          logs.step_name as stepName,
          logs.phase as phase,
          logs.signal_type as signalType,
          logs.duration_ms as durationMs,
          logs.created_at as createdAt,
          vec_distance_cosine(log_embeddings.embedding, vec_f32(?)) as distance
        FROM log_embeddings
        JOIN logs ON logs.id = log_embeddings.log_id
        ${whereSql}
        ORDER BY distance ASC
        LIMIT ?
        OFFSET ?
      `;

      const countResult = sqlite.prepare(countSql).get(...params) as unknown as { total: number };
      const rows = asRows<SemanticSearchRow>(sqlite.prepare(dataSql).all(queryVector, ...params, limit, offset));

      return {
        results: rows.map((row) => this.mapRow(row)),
        total: Number(countResult.total ?? 0),
      };
    } catch (error) {
      const fallback = await this.searchService.searchLogsPaginated(
        query,
        { ...filters, order: 'relevance', includeTotal: true },
        limit,
      );
      if (fallback.total === undefined) throw new Error('Missing exact FTS fallback total');
      this.logger.warn('Semantic search unavailable, falling back to FTS', { error });
      return {
        results: fallback.results.map((row) => this.mapFallbackRow(row)),
        total: fallback.total,
      };
    }
  }
}
