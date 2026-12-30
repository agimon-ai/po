import type { PoLogger } from '@agimon-ai/po-contract/observability';
import { Hono } from 'hono';

import { type Container, LogMetricsServiceTag, LogQueryServiceTag } from '../../../container/index.js';
import { LogLevel } from '../../../types/log.types.js';
import { createLogSinkLogger } from '../../../utils/logger.js';
import { Dashboard } from '../components/Dashboard.js';
import { Layout } from '../components/Layout.js';
import { dashboardCopy, negotiateDashboardLocale } from '../locale.js';
import type { DashboardServices } from './api.js';
/**
 * Create dashboard router for server-side rendered UI
 *
 * @param container - service container
 * @returns Hono router with dashboard routes
 */
export function createDashboardRouter(
  container: Container,
  logger: PoLogger = createLogSinkLogger(),
  services?: DashboardServices,
): Hono {
  const app = new Hono();

  // Get services from container
  const logQueryService = services?.query ?? container.get(LogQueryServiceTag);
  const logMetricsService = services?.metrics ?? container.get(LogMetricsServiceTag);

  /**
   * GET / - Dashboard home page with SSR
   *
   * Renders the dashboard UI with initial server-side data
   */
  app.get('/', async (c) => {
    const locale = negotiateDashboardLocale(c.req.header('Accept-Language'));
    const copy = dashboardCopy[locale];
    c.header('Vary', 'Accept-Language');
    c.header('Content-Language', locale);
    try {
      // Fetch initial data for dashboard
      const services = await logQueryService.getActiveServices();
      const statsData = await logQueryService.getStatistics();
      const metrics = await logMetricsService.getMetrics({}, { limit: 10, toolLimit: 10 });
      const recent = await logQueryService.queryLogs({
        level: [LogLevel.INFO, LogLevel.WARN, LogLevel.ERROR, LogLevel.FATAL],
        limit: 25,
        includeTotal: false,
      });

      // Calculate stats
      const totalLogs = statsData.reduce((sum, s) => sum + s.count, 0);
      const errors = statsData
        .filter((s) => s.level === 'error' || s.level === 'fatal')
        .reduce((sum, s) => sum + s.count, 0);
      const servicesCount = new Set(statsData.map((s) => s.service)).size;

      const stats = {
        totalLogs,
        errors,
        services: servicesCount,
      };

      // Render dashboard with Layout wrapper
      return c.html(
        <Layout locale={locale} title={copy.title}>
          <Dashboard
            locale={locale}
            initialLogs={recent.logs}
            initialWindow={recent.window}
            initialPagination={recent.pagination}
            services={services}
            stats={stats}
            metrics={metrics}
          />
        </Layout>,
      );
    } catch (error) {
      logger.error('Failed to render dashboard', { error });

      return c.html(
        <Layout locale={locale} title={copy.errorTitle}>
          <div style="padding: 2rem; text-align: center;">
            <h1>{copy.loadFailed}</h1>
            <p>{error instanceof Error ? error.message : String(error)}</p>
            <a href="/" style="color: #2196f3; text-decoration: underline;">
              {copy.retry}
            </a>
          </div>
        </Layout>,
        500,
      );
    }
  });

  return app;
}
