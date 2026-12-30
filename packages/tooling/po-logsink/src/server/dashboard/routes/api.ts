import type { PoLogger } from '@agimon-ai/po-contract/observability';
import { Hono } from 'hono';
import { z } from 'zod';

import { normalizeLogSearch, type LogQueryResults } from '../../../api/queryContracts.js';
import {
  type Container,
  LogMetricsServiceTag,
  LogQueryServiceTag,
  LogSearchServiceTag,
} from '../../../container/index.js';
import type { LogMetricsService } from '../../../services/LogMetricsService.js';
import type { LogQueryService } from '../../../services/LogQueryService.js';
import type { LogSearchService } from '../../../services/LogSearchService.js';
import { LogLevel } from '../../../types/log.types.js';
import { createLogSinkLogger } from '../../../utils/logger.js';
export interface DashboardServices {
  query: Pick<LogQueryService, 'queryLogs' | 'getActiveServices' | 'getStatistics'>;
  search: Pick<LogSearchService, 'searchLogsPaginated'>;
  metrics: Pick<LogMetricsService, 'getMetrics'>;
}
/**
 * Query parameter schema for /api/logs endpoint
 */
const logsQuerySchema = z.object({
  service: z.string().optional(),
  level: z.string().optional(),
  traceId: z.string().optional(),
  search: z.string().optional(),
  includeTotal: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  startTime: z.string().optional(),
  endTime: z.string().optional(),
  limit: z.coerce.number().min(1).max(1000).default(25),
  offset: z.coerce.number().min(0).default(0),
});

const metricsQuerySchema = z.object({
  groupBy: z.enum(['session', 'workflow-run', 'workflow-name', 'job', 'step', 'agent', 'model', 'provider']).optional(),
  startTime: z.string().optional(),
  endTime: z.string().optional(),
  period: z.enum(['day', 'week', 'month', 'all']).optional(),
  bucket: z.enum(['hour', 'day', 'week', 'month']).optional(),
  sessionId: z.string().optional(),
  workflowRunId: z.string().optional(),
  workflowName: z.string().optional(),
  jobName: z.string().optional(),
  stepName: z.string().optional(),
  agentName: z.string().optional(),
  service: z.array(z.string()).optional(),
  model: z.array(z.string()).optional(),
  provider: z.array(z.string()).optional(),
  limit: z.coerce.number().min(1).max(500).optional(),
  sort: z.enum(['last-seen', 'total-tokens', 'issues']).optional(),
  toolLimit: z.coerce.number().min(1).max(500).optional(),
  toolSort: z.enum(['p90-total-tokens', 'avg-total-tokens', 'invocations']).optional(),
  timelineLimit: z.coerce.number().int().min(1).max(1000).optional(),
});

function queryList(
  c: { req: { query(name: string): string | undefined; queries(name: string): string[] | undefined } },
  name: string,
): string[] | undefined {
  const values = c.req.queries(name) ?? [];
  const single = c.req.query(name);
  const all = values.length > 0 ? values : single ? [single] : [];
  const parsed = all
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter((value) => value.length > 0);

  return parsed.length > 0 ? parsed : undefined;
}

/**
 * Create API router for log dashboard
 *
 * @param container - service container
 * @returns Hono router with API endpoints
 */
export function createApiRouter(
  container: Container,
  logger: PoLogger = createLogSinkLogger(),
  services?: DashboardServices,
): Hono {
  const app = new Hono();

  // Get services from container
  const logQueryService = services?.query ?? container.get(LogQueryServiceTag);
  const logSearchService = services?.search ?? container.get(LogSearchServiceTag);
  const logMetricsService = services?.metrics ?? container.get(LogMetricsServiceTag);
  /**
   * GET /api/logs - Query logs with filters
   *
   * Query priority: search > traceId > service > level > default
   */
  app.get('/logs', async (c) => {
    try {
      const { search, level, ...params } = logsQuerySchema.parse(c.req.query());
      const levels = level ? (level.split(',') as LogLevel[]) : undefined;
      const { startTime, endTime, limit, offset, includeTotal, query } = normalizeLogSearch({
        ...params,
        query: search,
        level: levels,
      });
      const filters = {
        ...params,
        limit,
        offset,
        includeTotal,
        order: 'desc' as const,
        level: levels ?? (query ? undefined : [LogLevel.INFO, LogLevel.WARN, LogLevel.ERROR, LogLevel.FATAL]),
        startTime: new Date(startTime),
        endTime: new Date(endTime),
      };
      // Older services return only rows and a numeric total.
      const result = query
        ? await logSearchService.searchLogsPaginated(query, filters, limit)
        : await logQueryService.queryLogs(filters);
      const logs = 'logs' in result ? result.logs : result.results;
      const page: Partial<Pick<LogQueryResults['search'], 'total' | 'window' | 'pagination' | 'truncated'>> = result;
      const hasMore = page.total !== undefined && offset + limit < page.total;
      const pagination = page.pagination ?? { offset, limit, hasMore, nextOffset: hasMore ? offset + limit : null };
      return c.json({
        logs,
        count: logs.length,
        total: page.total,
        window: page.window ?? { startTime, endTime },
        pagination,
        truncated: page.truncated ?? pagination.hasMore,
        hasMore: pagination.hasMore,
      });
    } catch (error) {
      if (error instanceof z.ZodError || error instanceof RangeError)
        return c.json({ error: 'Invalid log filters' }, 400);
      logger.error('Failed to query logs', { error });
      return c.json(
        {
          error: 'Failed to query logs',
          message: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  /**
   * GET /api/services - List active services
   */
  app.get('/services', async (c) => {
    try {
      const services = await logQueryService.getActiveServices();

      return c.json({
        services,
        total: services.length,
      });
    } catch (error) {
      logger.error('Failed to get services', { error });
      return c.json(
        {
          error: 'Failed to get services',
          message: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  /**
   * GET /api/stats - Get log statistics
   */
  app.get('/stats', async (c) => {
    try {
      const stats = await logQueryService.getStatistics();

      // Calculate totals
      const totalLogs = stats.reduce((sum, s) => sum + s.count, 0);
      const errors = stats
        .filter((s) => s.level === 'error' || s.level === 'fatal')
        .reduce((sum, s) => sum + s.count, 0);
      const services = new Set(stats.map((s) => s.service)).size;

      return c.json({
        totalLogs,
        errors,
        services,
        breakdown: stats,
      });
    } catch (error) {
      logger.error('Failed to get statistics', { error });
      return c.json(
        {
          error: 'Failed to get statistics',
          message: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  /**
   * GET /api/metrics - Get workflow/token/failure/tool metrics
   */
  app.get('/metrics', async (c) => {
    try {
      const queryParams = metricsQuerySchema.parse({
        groupBy: c.req.query('groupBy'),
        startTime: c.req.query('startTime'),
        endTime: c.req.query('endTime'),
        period: c.req.query('period'),
        bucket: c.req.query('bucket'),
        sessionId: c.req.query('sessionId'),
        workflowRunId: c.req.query('workflowRunId'),
        workflowName: c.req.query('workflowName'),
        jobName: c.req.query('jobName'),
        stepName: c.req.query('stepName'),
        agentName: c.req.query('agentName'),
        service: queryList(c, 'service'),
        model: queryList(c, 'model'),
        provider: queryList(c, 'provider'),
        limit: c.req.query('limit'),
        sort: c.req.query('sort'),
        toolLimit: c.req.query('toolLimit'),
        toolSort: c.req.query('toolSort'),
        timelineLimit: c.req.query('timelineLimit'),
      });

      const report = await logMetricsService.getMetrics(
        {
          sessionId: queryParams.sessionId,
          workflowRunId: queryParams.workflowRunId,
          workflowName: queryParams.workflowName,
          jobName: queryParams.jobName,
          stepName: queryParams.stepName,
          agentName: queryParams.agentName,
          service: queryParams.service,
          model: queryParams.model,
          provider: queryParams.provider,
          startTime: queryParams.startTime ? new Date(queryParams.startTime) : undefined,
          endTime: queryParams.endTime ? new Date(queryParams.endTime) : undefined,
        },
        {
          groupBy: queryParams.groupBy,
          sort: queryParams.sort,
          toolSort: queryParams.toolSort,
          limit: queryParams.limit,
          toolLimit: queryParams.toolLimit,
          timelineLimit: queryParams.timelineLimit,
          period: queryParams.period,
          bucket: queryParams.bucket,
        },
      );

      return c.json(report);
    } catch (error) {
      logger.error('Failed to get metrics', { error });
      return c.json(
        {
          error: 'Failed to get metrics',
          message: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  return app;
}
