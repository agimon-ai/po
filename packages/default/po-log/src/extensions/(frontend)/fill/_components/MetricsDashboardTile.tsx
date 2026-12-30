import { createApiClient, useLocale, useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Badge, Button } from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import { routes } from '../../../../types/apiRoutes';
import {
  isMetricsUnavailable,
  LOG_API_BASE_PATH,
  METRICS_QUERY_PARAMS,
  type HostUsageRow,
  type MetricsResponse,
  type MetricsReport,
} from '../../../../types/webMetrics';

function formatCompact(value: number, locale: string): string {
  if (!Number.isFinite(value)) return '-';
  if (locale !== 'en') {
    return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(Math.round(value));
  }
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

function formatLocalClock(iso: string | undefined, locale: string): string | undefined {
  if (iso === undefined) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(date);
}

function formatUtcClock(iso: string | undefined): string | undefined {
  if (iso === undefined) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return `${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')} UTC`;
}

type TileState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly report: MetricsReport }
  | { readonly kind: 'unsupported'; readonly detail: string }
  | { readonly kind: 'empty'; readonly detail: string }
  | { readonly kind: 'offline' };

export function MetricsDashboardTile({ dashboardApi, workspaceId, openSettings }: WebPluginSlotProps) {
  const translate = useT();
  const locale = useLocale();
  const [attempt, setAttempt] = useState(0);
  const [tileState, setTileState] = useState<TileState>({ kind: 'loading' });
  const [usage, setUsage] = useState<{ rows: readonly HostUsageRow[]; checkedAt?: string }>({ rows: [] });
  const request = dashboardApi?.request;
  const apiKey = dashboardApi?.key ?? '';
  const isWorkspace = workspaceId !== undefined;

  useEffect(() => {
    if (request === undefined) {
      setTileState({ kind: 'offline' });
      return;
    }
    const controller = new AbortController();
    setTileState({ kind: 'loading' });
    const client = createApiClient(routes, {
      scopes: ['host'],
      basePath: LOG_API_BASE_PATH,
      transport: request,
      sessionAddress: (sessionId) => ({ scope: 'session', workspaceId: '', sessionId }),
    });

    void client.host
      .metrics({
        query: {
          [METRICS_QUERY_PARAMS.dimension]: 'model',
          [METRICS_QUERY_PARAMS.period]: 'day',
        },
        signal: controller.signal,
      })
      .then((res) => {
        if (controller.signal.aborted) return;
        if (!res.ok || res.data === undefined) {
          setTileState({ kind: 'offline' });
          return;
        }
        const data = res.data as MetricsResponse;
        if (isMetricsUnavailable(data)) {
          if (data.unavailable === 'unsupported' || data.unavailable === 'unsupported-scope') {
            setTileState({
              kind: 'unsupported',
              detail: translate(
                'log.ui.metricsUnavailableOnSharedHost',
                'Per-organization host metrics are not enabled on shared signed-in hosts.',
              ),
            });
          } else {
            setTileState({ kind: 'empty', detail: data.detail });
          }
          return;
        }
        setTileState({ kind: 'ready', report: data });
      })
      .catch(() => {
        if (!controller.signal.aborted) setTileState({ kind: 'offline' });
      });

    void client.host
      .usage({ signal: controller.signal })
      .then((res) => {
        const body = res.data as { rows?: HostUsageRow[] } | undefined;
        if (controller.signal.aborted || !res.ok || !Array.isArray(body?.rows)) return;
        setUsage({ rows: body.rows, checkedAt: new Date().toISOString() });
      })
      .catch(() => {
        if (!controller.signal.aborted) setUsage({ rows: [] });
      });

    return () => controller.abort();
  }, [request, apiKey, attempt, translate]);

  const utcClock = formatUtcClock(usage.checkedAt);
  const reportClock = tileState.kind === 'ready' ? formatLocalClock(tileState.report.generatedAt, locale) : undefined;

  return (
    <div className="flex flex-col gap-3" data-testid="metrics-dashboard-tile">
      {isWorkspace ? (
        <div className="flex flex-col gap-1.5">
          <div>
            <Badge tone="neutral">{translate('log.ui.hostWide', 'Host-wide')}</Badge>
          </div>
          <p className="text-sm text-po-dim">
            {translate(
              'log.ui.workspaceTotalsHostWide',
              'Workspace totals are not recorded separately yet. Metrics cover this host.',
            )}
          </p>
        </div>
      ) : null}

      {tileState.kind === 'loading' ? (
        <p className="text-sm text-po-dim">
          {translate('log.ui.loadingRecordedMetrics', 'Loading recorded metrics...')}
        </p>
      ) : tileState.kind === 'offline' ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Badge tone="neutral">{translate('log.ui.offline', 'Offline')}</Badge>
            <span className="text-sm text-po-dim">
              {translate('log.ui.connectHostForMetrics', 'Connect to this host to load metrics.')}
            </span>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="min-h-11"
            onClick={() => setAttempt((n) => n + 1)}
            data-testid="metrics-tile-retry"
          >
            {translate('log.ui.tryAgain', 'Try again')}
          </Button>
        </div>
      ) : tileState.kind === 'unsupported' ? (
        <div className="flex flex-col gap-1">
          <div>
            <Badge tone="neutral">{translate('log.ui.unsupported', 'Unsupported')}</Badge>
          </div>
          <p className="text-sm text-po-dim">{tileState.detail}</p>
        </div>
      ) : tileState.kind === 'empty' ? (
        <p className="text-sm text-po-dim">{tileState.detail}</p>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <p className="text-xs text-po-dim">
                {reportClock !== undefined
                  ? translate('log.ui.pastDayGenerated', 'Past day · {time}', { time: reportClock })
                  : translate('log.ui.pastDay', 'Past day')}
              </p>
              <p className="text-xl font-semibold tabular-nums text-po-blue">
                {translate('log.ui.tokens', '{count} tokens', {
                  count: formatCompact(tileState.report.totals.totalTokens, locale),
                })}
              </p>
            </div>
            {tileState.report.totals.issueCount > 0 ? (
              <Badge tone="yellow">
                {tileState.report.totals.issueCount === 1
                  ? translate('log.ui.issueCountOne', '{count} issue', {
                      count: formatCompact(tileState.report.totals.issueCount, locale),
                    })
                  : translate('log.ui.issueCount', '{count} issues', {
                      count: formatCompact(tileState.report.totals.issueCount, locale),
                    })}
              </Badge>
            ) : null}
          </div>
          {usage.rows.length > 0 && utcClock !== undefined ? (
            <p className="text-xs text-po-dim">
              {translate('log.ui.quotaCheckedUtc', 'Host quotas checked {time}', { time: utcClock })}
            </p>
          ) : null}
        </div>
      )}

      {openSettings === undefined ? null : (
        <div className="pt-1">
          <Button
            variant="outline"
            size="sm"
            className="min-h-11"
            onClick={() => openSettings('metrics')}
            data-testid="metrics-tile-open"
          >
            {isWorkspace
              ? translate('log.ui.openHostMetrics', 'Open host metrics')
              : translate('log.ui.openMetrics', 'Open metrics')}
          </Button>
        </div>
      )}
    </div>
  );
}
