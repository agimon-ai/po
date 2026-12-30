import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { normalizeLogSearch } from '../api/queryContracts.js';
import { type Container, LogQueryServiceTag } from '../container/index.js';
import type { LogQueryService } from '../services/LogQueryService.js';
import type { Tool, ToolDefinition } from '../types/index.js';
import { LogLevel } from '../types/log.types.js';

const LogLevelSchema = z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);

export const QueryLogsToolInputSchema = z.object({
  level: z
    .union([LogLevelSchema, z.array(LogLevelSchema)])
    .optional()
    .describe('Log level(s) to filter by'),
  traceId: z.string().optional().describe('Trace ID to filter by (OTEL format: 32 hex characters)'),
  service: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe('Service name(s) to filter by (e.g. agent name: claude-code, codex)'),
  sessionId: z.string().optional().describe('Agent session id to filter by (one agent launch end-to-end)'),
  workflowRunId: z.string().optional().describe('Workflow run id to filter by (all jobs of one workflow run)'),
  workflowName: z
    .string()
    .optional()
    .describe('Workflow name to filter by (all runs of a workflow type, e.g. "Development")'),
  jobName: z.string().optional().describe('Workflow job name to filter by (a single job within a run)'),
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
  order: z.enum(['desc', 'asc']).optional(),
  limit: z.number().int().min(1).max(1000).optional().default(100).describe('Maximum number of log entries to return'),
});

type QueryLogsToolInput = z.infer<typeof QueryLogsToolInputSchema>;

export class QueryLogsTool implements Tool<QueryLogsToolInput> {
  static readonly TOOL_NAME = 'query_logs';

  private queryService: LogQueryService;

  constructor(container: Container) {
    this.queryService = container.get(LogQueryServiceTag);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return QueryLogsToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: QueryLogsTool.TOOL_NAME,
      description:
        'Query and filter log entries by level, trace ID, time range, service, or other criteria. Returns filtered log entries with full metadata.',
      inputSchema: z.toJSONSchema(QueryLogsToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(rawInput: Record<string, unknown>): Promise<CallToolResult> {
    try {
      const input = QueryLogsToolInputSchema.parse(rawInput);
      const { limit, offset, includeTotal, startTime, endTime } = normalizeLogSearch({
        limit: input.limit,
        offset: input.offset,
        includeTotal: input.includeTotal,
        startTime: input.startTime,
        endTime: input.endTime,
      });
      const hasExplicitFilter = Boolean(
        input.sessionId ||
        input.workflowRunId ||
        input.workflowName ||
        input.jobName ||
        input.traceId ||
        input.level ||
        input.service,
      );
      const queryResult = await this.queryService.queryLogs({
        level: hasExplicitFilter
          ? (input.level as LogLevel | LogLevel[] | undefined)
          : [LogLevel.INFO, LogLevel.WARN, LogLevel.ERROR, LogLevel.FATAL],
        service: input.service,
        traceId: input.traceId,
        sessionId: input.sessionId,
        workflowRunId: input.workflowRunId,
        workflowName: input.workflowName,
        jobName: input.jobName,
        startTime: new Date(startTime),
        endTime: new Date(endTime),
        offset,
        includeTotal,
        order: input.order ?? 'desc',
        limit,
      });
      const { logs, ...page } = queryResult;

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ...page,
                count: logs.length,
                logs: logs.map((log) => ({
                  id: log.id,
                  timestamp: log.timestamp.toISOString(),
                  level: log.level,
                  message: log.message,
                  service: log.service,
                  traceId: log.traceId,
                  spanId: log.spanId,
                  parentSpanId: log.parentSpanId,
                  hostname: log.hostname,
                  pid: log.pid,
                  metadata: log.metadata,
                  errorType: log.errorType,
                  errorMessage: log.errorMessage,
                  errorStack: log.errorStack,
                  sessionId: log.sessionId,
                  workflowRunId: log.workflowRunId,
                  workflowName: log.workflowName,
                  jobName: log.jobName,
                  jobId: log.jobId,
                })),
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
            text: `Error querying logs: ${error instanceof Error ? error.message : 'Unknown error'}`,
          },
        ],
        isError: true,
      };
    }
  }
}
