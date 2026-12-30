import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { normalizeLogSearch } from '../api/queryContracts.js';
import {
  type Container,
  LogQueryServiceTag,
  LogSearchServiceTag,
  SemanticSearchServiceTag,
} from '../container/index.js';
import type { Log } from '../models/schema.js';
import type { LogQueryService } from '../services/LogQueryService.js';
import type { LogSearchService } from '../services/LogSearchService.js';
import type { SemanticSearchService } from '../services/SemanticSearchService.js';
import type { Tool, ToolDefinition } from '../types/index.js';
import { LogLevel, type QueryFilters } from '../types/log.types.js';

const LogLevelSchema = z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);
const SearchModeSchema = z.enum(['fts', 'semantic', 'hybrid']);

export const SearchLogsToolInputSchema = z.object({
  searchQuery: z
    .string()
    .optional()
    .describe(
      'Text to search for. Common punctuation such as hyphens is escaped safely; quoted phrases, prefix matching with *, and boolean operators AND/OR/NOT are supported.',
    ),
  query: z
    .string()
    .optional()
    .describe('Alias for searchQuery. Use this for full-text search while also applying structured filters.'),
  mode: SearchModeSchema.optional()
    .default('fts')
    .describe('Semantic and hybrid return ranked top hits only, without pagination or exact totals.'),
  service: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe('Service name(s) to filter by'),
  level: z
    .union([LogLevelSchema, z.array(LogLevelSchema)])
    .optional()
    .describe('Log level(s) to filter by'),
  traceId: z.string().optional().describe('Trace ID to filter by (OTEL format: 32 hex characters)'),
  spanId: z.string().optional().describe('Span ID to filter by'),
  errorType: z.string().optional().describe('Error type to filter by'),
  sessionId: z.string().optional().describe('Agent session id to filter by'),
  workflowRunId: z.string().optional().describe('Workflow run id to filter by'),
  workflowName: z.string().optional().describe('Workflow name to filter by'),
  jobName: z.string().optional().describe('Workflow job name to filter by'),
  jobId: z.string().optional().describe('Workflow job execution id to filter by'),
  agentName: z.string().optional().describe('Agent name to filter by'),
  parentSessionId: z.string().optional().describe('Parent agent session id to filter by'),
  workflowRunKey: z.string().optional().describe('Stable workflow run key to filter by'),
  workflowId: z.string().optional().describe('Workflow file id to filter by'),
  workflowWorkspace: z.string().optional().describe('Workflow workspace to filter by'),
  stepName: z.string().optional().describe('Workflow step name to filter by'),
  phase: z.string().optional().describe('Workflow phase to filter by'),
  signalType: z.enum(['log', 'span']).optional().describe('Telemetry signal type to filter by'),
  startTime: z.string().optional().describe('Start time for log range (ISO 8601 format)'),
  endTime: z.string().optional().describe('End time for log range (ISO 8601 format)'),
  offset: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER - 1000)
    .optional()
    .describe('Continue with nextOffset and the same window.'),
  includeTotal: z.boolean().optional().describe('Request the exact total across the window.'),
  order: z.enum(['desc', 'asc', 'relevance']).optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .optional()
    .default(100)
    .describe('Maximum number of search results to return'),
});

type SearchLogsToolInput = z.infer<typeof SearchLogsToolInputSchema>;

type SearchableLog = Log & {
  rank?: number;
  score?: number;
  distance?: number;
  sources?: string[];
};

export class SearchLogsTool implements Tool<SearchLogsToolInput> {
  static readonly TOOL_NAME = 'search_logs';

  private queryService: LogQueryService;
  private searchService: LogSearchService;
  private semanticSearchService: SemanticSearchService;

  constructor(container: Container) {
    this.queryService = container.get(LogQueryServiceTag);
    this.searchService = container.get(LogSearchServiceTag);
    this.semanticSearchService = container.get(SemanticSearchServiceTag);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return SearchLogsToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: SearchLogsTool.TOOL_NAME,
      description:
        'Search newest first over the last 24 hours by default. Supports structured filters such as level, service, trace/session/workflow fields, time range, and optional full-text query using FTS5, local semantic embeddings, or both.',
      inputSchema: z.toJSONSchema(SearchLogsToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(rawInput: Record<string, unknown>): Promise<CallToolResult> {
    try {
      const input = SearchLogsToolInputSchema.parse(rawInput);
      const filters = this.buildFilters(input);
      const query = (input.searchQuery ?? input.query)?.trim();
      const { results, ...page } = await this.search(input, filters, query);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ...page,
                count: results.length,
                query,
                filters: Object.keys(filters).length > 0 ? this.serializeFilters(filters) : undefined,
                results: results.map((result) => this.serializeResult(result, Boolean(query))),
              },
              null,
              2,
            ),
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: 'text',
            text: `Error searching logs: ${error instanceof Error ? error.message : 'Unknown error'}`,
          },
        ],
        isError: true,
      };
    }
  }

  private buildFilters(input: SearchLogsToolInput): QueryFilters {
    const filters: QueryFilters = {};

    if (input.service) filters.service = input.service;
    if (input.level) filters.level = input.level as LogLevel | LogLevel[];
    if (input.traceId) filters.traceId = input.traceId;
    if (input.spanId) filters.spanId = input.spanId;
    if (input.errorType) filters.errorType = input.errorType;
    if (input.sessionId) filters.sessionId = input.sessionId;
    if (input.workflowRunId) filters.workflowRunId = input.workflowRunId;
    if (input.workflowName) filters.workflowName = input.workflowName;
    if (input.jobName) filters.jobName = input.jobName;
    if (input.jobId) filters.jobId = input.jobId;
    if (input.agentName) filters.agentName = input.agentName;
    if (input.parentSessionId) filters.parentSessionId = input.parentSessionId;
    if (input.workflowRunKey) filters.workflowRunKey = input.workflowRunKey;
    if (input.workflowId) filters.workflowId = input.workflowId;
    if (input.workflowWorkspace) filters.workflowWorkspace = input.workflowWorkspace;
    if (input.stepName) filters.stepName = input.stepName;
    if (input.phase) filters.phase = input.phase;
    if (input.signalType) filters.signalType = input.signalType;
    return filters;
  }

  private async search(input: SearchLogsToolInput, filters: QueryFilters, query?: string) {
    const { startTime, endTime, order, limit, offset, includeTotal } = normalizeLogSearch({
      query,
      startTime: input.startTime,
      endTime: input.endTime,
      order: input.order,
      limit: input.limit,
      offset: input.offset,
      includeTotal: input.includeTotal,
    });
    const bounded = { ...filters, startTime: new Date(startTime), endTime: new Date(endTime) };
    if (!query) {
      if (input.mode !== 'fts' || order === 'relevance') throw new Error('This mode requires a text query');
      const hasFilter = Object.keys(filters).length > 0;
      const { logs, ...page } = await this.queryService.queryLogs({
        ...bounded,
        level: hasFilter ? filters.level : [LogLevel.INFO, LogLevel.WARN, LogLevel.ERROR, LogLevel.FATAL],
        order,
        limit,
        offset,
        includeTotal,
      });
      return { mode: 'filter', results: logs, ...page };
    }
    if (input.mode !== 'fts') {
      if (input.order !== undefined || input.offset !== undefined || includeTotal)
        throw new Error('Semantic and hybrid search do not support order, offset or exact totals');
      if (await this.semanticSearchService.isAvailable()) {
        const results =
          input.mode === 'semantic'
            ? await this.semanticSearchService.searchLogs(query, bounded, limit)
            : await this.searchHybrid(query, bounded, limit);
        // SemanticSearchService marks its own FTS fallback with infinite distance.
        if (!results.some((row) => row.distance === Number.POSITIVE_INFINITY)) {
          return { mode: input.mode, results, window: { startTime, endTime }, paginationSupported: false };
        }
      }
    }
    const page = await this.searchService.searchLogsPaginated(
      query,
      { ...bounded, order, offset, includeTotal },
      limit,
    );
    return { mode: 'fts', ...page };
  }

  private serializeFilters(filters: QueryFilters): Record<string, unknown> {
    return Object.fromEntries(
      Object.entries(filters).map(([key, value]) => [key, value instanceof Date ? value.toISOString() : value]),
    );
  }

  private serializeResult(result: SearchableLog, includeSearchFields: boolean): Record<string, unknown> {
    const score =
      typeof result.score === 'number'
        ? result.score
        : typeof result.rank === 'number'
          ? this.getFallbackScore(result.rank)
          : undefined;

    return {
      ...(includeSearchFields
        ? {
            score,
            rank: result.rank,
            distance: result.distance,
            sources: result.sources,
          }
        : {}),
      id: result.id,
      timestamp: result.timestamp.toISOString(),
      level: result.level,
      message: result.message,
      service: result.service,
      traceId: result.traceId,
      spanId: result.spanId,
      parentSpanId: result.parentSpanId,
      hostname: result.hostname,
      pid: result.pid,
      metadata: result.metadata,
      errorType: result.errorType,
      errorMessage: result.errorMessage,
      errorStack: result.errorStack,
      sessionId: result.sessionId,
      workflowRunId: result.workflowRunId,
      workflowName: result.workflowName,
      jobName: result.jobName,
      jobId: result.jobId,
      agentName: result.agentName,
      parentSessionId: result.parentSessionId,
      workflowRunKey: result.workflowRunKey,
      workflowId: result.workflowId,
      workflowWorkspace: result.workflowWorkspace,
      stepName: result.stepName,
      phase: result.phase,
      signalType: result.signalType,
      durationMs: result.durationMs,
    };
  }

  private getFallbackScore(rank: number): number {
    return 1 / (1 + Math.max(0, Math.abs(rank)));
  }

  private async searchHybrid(query: string, filters: QueryFilters, limit: number): Promise<SearchableLog[]> {
    const searchWindow = Math.min(1000, Math.max(limit * 2, 50));
    const ftsResults = await this.searchService.searchLogs(query, { ...filters, order: 'relevance' }, searchWindow);
    const semanticResults = await this.semanticSearchService.searchLogs(query, filters, searchWindow);

    if (semanticResults.some((row) => row.distance === Number.POSITIVE_INFINITY)) return semanticResults;

    type HybridRow = {
      result: SearchableLog;
      score: number;
      rank?: number;
      distance?: number;
      sources: Set<'fts' | 'semantic'>;
    };

    const merged = new Map<string, HybridRow>();

    ftsResults.forEach((result, index) => {
      merged.set(result.id, {
        result,
        score: 0.65 * (1 / (1 + index)),
        rank: result.rank,
        sources: new Set(['fts']),
      });
    });

    semanticResults.forEach((result, index) => {
      const current = merged.get(result.id);
      const semanticScore = 0.35 * (1 / (1 + index));

      if (current) {
        current.score += semanticScore;
        current.sources.add('semantic');
        current.distance = result.distance;
        current.result = { ...current.result, ...result };
      } else {
        merged.set(result.id, {
          result,
          score: semanticScore,
          distance: result.distance,
          sources: new Set(['semantic']),
        });
      }
    });

    return Array.from(merged.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((entry) => ({
        ...entry.result,
        score: entry.score,
        sources: Array.from(entry.sources),
        rank: entry.rank,
        distance: entry.distance,
      }));
  }
}
