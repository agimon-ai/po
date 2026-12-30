import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { LogMetricsService } from '../services/metricsStore/type';
import type { HostUsageService } from '../types/webMetrics';

export const PO_LOG_METRICS_SERVICE = 'po/log-metrics';

/**
 * Bound by a host that keeps its own metrics, such as a hosted organization, and read by this package's
 * session telemetry (to record) and its log API (to query). A host that binds nothing keeps using the log sink.
 */
export const PO_LOG_METRICS_CONTRACT = defineServiceContract<LogMetricsService>(PO_LOG_METRICS_SERVICE, {
  scope: 'host',
  description: "Records sanitized session telemetry and answers metrics reports for the host's own organization.",
});

export const PO_LOG_HOST_USAGE_SERVICE = 'po/log-host-usage';

/** Bound by a host that meters resources for its account. The log API reads it; an unbound host reports none. */
export const PO_LOG_HOST_USAGE_CONTRACT = defineServiceContract<HostUsageService>(PO_LOG_HOST_USAGE_SERVICE, {
  scope: 'host',
  description: 'Reports the resources the host meters for its own account, with their limits.',
});
