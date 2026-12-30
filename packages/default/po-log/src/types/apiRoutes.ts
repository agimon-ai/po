import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import { METRICS_QUERY_PARAMS, type HostUsageResponse, type IssuesResponse, type MetricsResponse } from './webMetrics';

const response = <T>(): ApiResponseOf<T> => undefined as unknown as ApiResponseOf<T>;

/**
 * This package's routes, as data.
 *
 * No scope and no base path. The build reads both off
 * `src/extensions/(backend)/api/log/`, so the mount is stated once, by the
 * folder that creates it. They used to be written here, in the contract, and
 * again inside every URL the page built, and the copies were free to disagree.
 *
 * This is the one file the routes, the Hono app and the browser all read, so a
 * path cannot move on one side alone.
 */
export const routes = {
  metrics: {
    method: 'GET',
    path: '/metrics',
    query: [METRICS_QUERY_PARAMS.dimension, METRICS_QUERY_PARAMS.period, METRICS_QUERY_PARAMS.focus],
    response: response<MetricsResponse>(),
  },
  /**
   * Separate from the report because the hub answers it from an on-demand query:
   * the running daemon exposes no issues route, so folding it in would make every
   * refresh wait on the slower transport.
   */
  issues: {
    method: 'GET',
    path: '/issues',
    query: [METRICS_QUERY_PARAMS.focus, 'startTime', 'endTime'],
    response: response<IssuesResponse>(),
  },
  /** The resources the host meters for its own account. Empty on a host that meters none. */
  usage: {
    method: 'GET',
    path: '/usage',
    response: response<HostUsageResponse>(),
  },
  /**
   * OTLP/JSON logs from clients that run no collector of their own, such as the
   * native app. Forwarded unchanged to the sink, which validates and redacts.
   */
  ingestLogs: {
    method: 'POST',
    path: '/v1/logs',
    response: response<{ ok: true }>(),
  },
} as const satisfies ApiRoutes;
