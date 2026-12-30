/**
 * LogSearchService
 *
 * Service for full-text search on logs using SQLite FTS5.
 * Provides search capabilities with ranking and filtering.
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Single responsibility principle
 * - Dependency injection via Effect composition root
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 * - Document complex logic with comments
 *
 * AVOID:
 * - Mixing concerns (keep focused on single domain)
 * - Direct tool implementation (services should be tool-agnostic)
 */

import { normalizeLogSearch } from '../api/queryContracts.js';
import type { Log } from '../models/schema.js';
import type { SearchOptions } from '../types/log.types.js';
import { boundedFts } from './boundedFts.js';
import type { LogStorageService } from './LogStorageService.js';
import { checkQueryAbort } from './queryCancellation.js';

/**
 * Search result with relevance score
 */
export interface SearchResult extends Log {
  rank?: number;
  snippet: string;
}

interface SearchQueryFilters extends Omit<SearchOptions, 'query'> {
  offset?: number;
}

interface SearchResultRow {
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
  rank?: number;
  snippet: string;
}

const FTS_BOOLEAN_OPERATORS: readonly string[] = Object.freeze(['AND', 'OR', 'NOT']);
const SAFE_FTS_TERM_PATTERN = /^[A-Za-z0-9_]+\*?$/;

interface SearchQueryToken {
  value: string;
  quoted: boolean;
}

function replaceControlChars(value: string, replacement: string): string {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    result += char.charCodeAt(0) <= 0x1f ? replacement : char;
  }

  return result;
}

function quoteFtsPhrase(value: string): string {
  const phrase = replaceControlChars(value, ' ').trim();
  return phrase ? `"${phrase.replace(/"/g, '""')}"` : '';
}

function tokenizeSearchQuery(query: string): SearchQueryToken[] {
  const tokens: SearchQueryToken[] = [];
  let text = '';
  let phrase = '';
  let inPhrase = false;

  const flushText = (): void => {
    const trimmed = text.trim();
    if (trimmed) {
      for (const value of trimmed.split(/\s+/)) {
        tokens.push({ value, quoted: false });
      }
    }
    text = '';
  };

  const flushPhrase = (): void => {
    tokens.push({ value: phrase, quoted: true });
    phrase = '';
  };

  for (const char of query) {
    if (char === '"') {
      if (inPhrase) {
        flushPhrase();
      } else {
        flushText();
      }
      inPhrase = !inPhrase;
      continue;
    }

    if (inPhrase) {
      phrase += char;
    } else {
      text += char;
    }
  }

  if (inPhrase) {
    flushPhrase();
  } else {
    flushText();
  }

  return tokens;
}

function normalizeSearchQuery(query: string): string {
  const normalizedTokens = tokenizeSearchQuery(query)
    .map((token) => {
      if (token.quoted) {
        return quoteFtsPhrase(token.value);
      }

      const value = replaceControlChars(token.value, '').trim();
      if (!value) {
        return '';
      }

      if (FTS_BOOLEAN_OPERATORS.includes(value) || SAFE_FTS_TERM_PATTERN.test(value)) {
        return value;
      }

      return quoteFtsPhrase(value);
    })
    .filter(Boolean);

  return normalizedTokens.join(' ').trim();
}

function addEqualsFilter(
  filters: ReturnType<typeof normalizeLogSearch>,
  key: keyof ReturnType<typeof normalizeLogSearch>,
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

export class LogSearchService {
  constructor(private storage: LogStorageService) {}

  /**
   * Get raw SQLite connection for FTS5 queries, ensuring initialization
   */
  private async getSqlite() {
    await this.storage.ensureInitialized();
    return this.storage.getSqliteClient();
  }

  private buildSearchSql(query: string, filters: ReturnType<typeof normalizeLogSearch>) {
    const sanitizedQuery = normalizeSearchQuery(query);
    if (!sanitizedQuery) {
      throw new Error('Search query is empty after sanitization');
    }

    const whereParts: string[] = [];
    const params: Array<string | number> = [sanitizedQuery];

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

    const whereSql = whereParts.map((part) => ' AND ' + part).join('');
    return { whereSql, params };
  }

  private mapSearchRow(row: SearchResultRow): SearchResult {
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
      ...(row.rank === undefined ? {} : { rank: row.rank }),
      snippet: row.snippet,
    };
  }

  /**
   * Search logs using FTS5 full-text search
   *
   * @param query - FTS5 search query (supports phrase queries, prefix matching, boolean operators)
   * @param filters - Optional filters to apply
   * @param limit - Maximum number of results
   * @returns Matching logs, with rank only in relevance order
   */
  async searchLogs(query: string, filters: Omit<SearchOptions, 'query'> = {}, limit = 100): Promise<SearchResult[]> {
    const { results } = await this.searchLogsPaginated(query, { ...filters, offset: 0 }, limit);
    return results;
  }

  /**
   * Search by event time, or rank across the entire normalized window when requested.
   */
  async searchLogsPaginated(query: string, filters: SearchQueryFilters = {}, limit = filters.limit ?? 100) {
    const options = normalizeLogSearch({
      ...filters,
      query,
      limit,
      startTime: filters.startTime?.toISOString(),
      endTime: filters.endTime?.toISOString(),
    });
    const { offset, startTime, endTime } = options;
    const { whereSql, params } = this.buildSearchSql(query, options);
    const sqlite = await this.getSqlite();
    sqlite.exec('BEGIN DEFERRED');
    try {
      const { page, total } = boundedFts(sqlite, options, this.storage.canReadRollups(), whereSql, params);
      // node:sqlite binds numbers as REAL. FTS5 needs an INTEGER seek for per-row snippet.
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

          snippet(logs_search,-1,'<mark>','</mark>','...',24) as snippet
        FROM logs_search CROSS JOIN logs ON logs.rowid = logs_search.rowid
        WHERE logs_search MATCH ? AND logs_search.rowid=CAST(? AS INTEGER)
      `;
      const hydrate = page.length ? sqlite.prepare(dataSql) : null;
      const results = page.map(({ idRow, score }) => {
        checkQueryAbort(sqlite);
        const row = hydrate?.all(params[0], idRow)[0];
        if (!row) throw new Error('Missing FTS search result');
        // BM25 computes corpus statistics. Only the explicit relevance pass pays that cost.
        if (options.order === 'relevance') row.rank = score;
        return this.mapSearchRow(row as unknown as SearchResultRow);
      });
      const hasMore = total > offset + limit;
      checkQueryAbort(sqlite);
      sqlite.exec('COMMIT');
      return {
        results,
        ...(options.includeTotal ? { total } : {}),
        window: { startTime, endTime },
        pagination: { offset, limit, hasMore, nextOffset: hasMore ? offset + limit : null },
        truncated: hasMore || (offset > 0 && total > 0),
      };
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Rank search results by relevance
   *
   * @param results - Search results to rank
   * @returns Results sorted by rank (best match first)
   */
  rankResults(results: SearchResult[]): SearchResult[] {
    // FTS5 already provides ranking via the rank column
    // Lower rank values = better matches (negative numbers)
    return results.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity));
  }
}
