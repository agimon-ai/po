import type { LogMetricsReport } from '@agimon-ai/po-logsink';

import type { MetricsQueryParams } from '../../types/metricsSource';

export const DEFAULT_TOOL_LIMIT = 1;
export const TOKEN_SORT = 'total-tokens';

/** HTTP is the common transport for local and remote collectors. */
export async function queryHttp(
  endpoint: string,
  params: MetricsQueryParams,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<LogMetricsReport> {
  const search = new URLSearchParams({
    groupBy: params.groupBy,
    period: params.period,
    sort: TOKEN_SORT,
    limit: String(params.limit),
    toolLimit: String(params.toolLimit ?? DEFAULT_TOOL_LIMIT),
    ...(params.timelineLimit === undefined ? {} : { timelineLimit: String(params.timelineLimit) }),
  });
  for (const key of ['sessionId', 'agentName', 'model', 'provider'] as const) {
    const value = params.filter?.[key];
    if (value !== undefined && value !== '') search.set(key, value);
  }
  const timeout = AbortSignal.timeout(5000);
  const response = await fetchImpl(`${endpoint}/api/metrics?${search.toString()}`, {
    signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
  });
  if (!response.ok) throw new Error(`sink responded ${response.status}`);
  const body = (await response.json()) as LogMetricsReport & { error?: string };
  if (body.error || !Array.isArray(body.timeline)) throw new Error(body.error ?? 'sink is an older version');
  return body;
}
