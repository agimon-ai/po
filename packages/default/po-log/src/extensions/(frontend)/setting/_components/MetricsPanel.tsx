import { createApiClient, t, useLocale, useT } from '@agimon-ai/po-core/web';
import type { SettingsPanelProps } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@agimon-ai/po-web-components';
import { useMemo, useRef } from 'react';

import {
  indexLiveSessionKeys,
  resolveActiveSessionQuickFilter,
  resolveSessionKey,
  type LiveSessionCandidate,
} from '../../../../types/sessionKey';
import {
  METRICS_DIMENSIONS,
  METRICS_PERIODS,
  type MetricsDimension,
  type MetricsPeriod,
  type MetricsReport,
} from '../../../../types/webMetrics';
import { createMetricsApi } from '../_lib/metricsApi';
import { useMetricsReport, type PeriodStorageAdapter } from '../_lib/useMetricsReport';
import { HostUsage } from './HostUsage';
import { EmptyForReason, FocusNotice, MetricsAuthNotice, MetricsLoading, MetricsOfflineNotice } from './MetricsNotice';
import { MetricsReportView } from './MetricsReportView';

const PERIOD_STORAGE_KEY = 'po-log.metrics.period';

const webPeriodStorage: PeriodStorageAdapter = {
  read() {
    if (typeof sessionStorage === 'undefined') return null;
    return sessionStorage.getItem(PERIOD_STORAGE_KEY);
  },
  write(period) {
    if (typeof sessionStorage === 'undefined') return;
    sessionStorage.setItem(PERIOD_STORAGE_KEY, period);
  },
};

const DIMENSION_OPTION_LABELS: Record<MetricsDimension, string> = {
  get session() {
    return t('log.ui.optionSession', 'Session');
  },
  get agent() {
    return t('log.ui.optionAgent', 'Agent');
  },
  get model() {
    return t('log.ui.optionModel', 'Model');
  },
  get provider() {
    return t('log.ui.optionProvider', 'Provider');
  },
};

const PERIOD_LABELS: Record<MetricsPeriod, string> = {
  get day() {
    return t('log.ui.pastDay', 'Past day');
  },
  get week() {
    return t('log.ui.pastWeek', 'Past week');
  },
  get month() {
    return t('log.ui.pastMonth', 'Past month');
  },
  get all() {
    return t('log.ui.allHistory', 'All history');
  },
};

function formatClock(iso: string | undefined, locale: string): string | undefined {
  if (iso === undefined) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

function sourceLabel(report: MetricsReport, translate: ReturnType<typeof useT>): string {
  if (report.source === 'host-store') return translate('log.ui.sourceHostStore', 'Host metrics store');
  if (report.transport === 'http') return translate('log.ui.sourceLiveSink', 'Live log sink');
  if (report.transport === 'worker') return translate('log.ui.sourceLocalDb', 'Local log database');
  if (report.source === 'log-sink') return translate('log.ui.sourceLiveSink', 'Live log sink');
  return translate('log.ui.sourceHostMetrics', 'Host metrics');
}

/** Only render a response under the host transport and controls that requested it. */
export function MetricsPanel({ request, openSettings, listSessions, activeSessionId }: SettingsPanelProps) {
  const translate = useT();
  const locale = useLocale();

  const transportRef = useRef<{ request: SettingsPanelProps['request']; seq: number }>({ request, seq: 1 });
  if (transportRef.current.request !== request) {
    transportRef.current = { request, seq: transportRef.current.seq + 1 };
  }
  const transportKey = `host-${transportRef.current.seq}`;

  const api = useMemo(() => createMetricsApi({ request, createApiClient, translate }), [request, translate]);
  const {
    state,
    setDimension,
    setPeriod,
    setFocus,
    clearFocus,
    refresh,
    retryAuth,
    retryUsage,
    loadIssues,
    hideIssues,
  } = useMetricsReport({
    transportKey,
    api,
    periodStorage: webPeriodStorage,
  });

  const sessionKeyIndex = useMemo(() => {
    const raw = listSessions?.() ?? [];
    const candidates: LiveSessionCandidate[] = raw.map((item) => ({
      id: item.id,
      name: item.name,
      workspace: item.workspaceId,
      status: item.state,
    }));
    return indexLiveSessionKeys(candidates);
  }, [listSessions]);

  const quickFilter = useMemo(
    () => resolveActiveSessionQuickFilter(activeSessionId ?? undefined, sessionKeyIndex),
    [activeSessionId, sessionKeyIndex],
  );

  if (state.authError !== undefined) {
    return (
      <div className="@container flex w-full min-w-0 flex-col gap-4" data-testid="metrics-panel">
        <MetricsAuthNotice authError={state.authError} onRetry={retryAuth} openSettings={openSettings} />
      </div>
    );
  }

  const report = state.report.lastGood;
  const isInitialLoading = state.report.status === 'loading' && report === undefined;
  const isRefreshing = state.report.status === 'refreshing';
  const busy = isInitialLoading || isRefreshing;
  const availableDimensions = state.supportedDimensions ?? METRICS_DIMENSIONS;
  const checkedTime = formatClock(state.report.fetchedAt, locale);

  const focusDisplay = (() => {
    if (state.dimension !== 'session' || state.focus === '') return {};
    const resolution = resolveSessionKey(state.focus, sessionKeyIndex);
    if (resolution.kind === 'match') {
      return {
        displayLabel: resolution.session.name,
        displayDetail: `${resolution.key}${resolution.session.status ? ` · ${resolution.session.status}` : ''}`,
      };
    }
    return {};
  })();

  const showQuickFilter =
    quickFilter !== undefined && !(state.dimension === 'session' && state.focus === quickFilter.key);

  return (
    <div className="@container flex w-full min-w-0 flex-col gap-4" data-testid="metrics-panel" aria-busy={busy}>
      <HostUsage rows={state.usage.rows} slice={state.usage} onRetry={retryUsage} />

      <div className="flex min-w-0 flex-col gap-3 rounded-lg border border-po-border bg-po-panel p-3">
        {report !== undefined || isRefreshing ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 border-b border-po-border/60 pb-2 text-xs text-po-dim"
            data-testid="metrics-provenance-bar"
          >
            <div className="flex flex-wrap items-center gap-2">
              {report !== undefined ? <Badge tone="neutral">{sourceLabel(report, translate)}</Badge> : null}
              {checkedTime !== undefined ? (
                <span>{translate('log.ui.checkedAt', 'Checked {time}', { time: checkedTime })}</span>
              ) : null}
            </div>
            {isRefreshing ? (
              <span
                role="status"
                aria-live="polite"
                className="font-medium text-po-text"
                data-testid="metrics-updating"
              >
                {translate('log.ui.updating', 'Updating...')}
              </span>
            ) : null}
          </div>
        ) : null}

        <div className="grid min-w-0 grid-cols-2 gap-3 @xl:flex @xl:flex-wrap @xl:items-end">
          <div className="flex min-w-0 flex-col gap-1.5">
            <span className="text-sm font-medium text-po-text">{translate('log.ui.groupBy', 'Group by')}</span>
            <Select value={state.dimension} onValueChange={(next) => setDimension(next as MetricsDimension)}>
              <SelectTrigger
                aria-label={translate('log.ui.groupMetricsBy', 'Group metrics by')}
                data-testid="metrics-dimension"
                className="min-h-11 w-full @xl:w-40"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {availableDimensions.map((candidate) => (
                  <SelectItem key={candidate} value={candidate}>
                    {DIMENSION_OPTION_LABELS[candidate]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <span className="text-sm font-medium text-po-text">{translate('log.ui.period', 'Period')}</span>
            <Select value={state.period} onValueChange={(next) => setPeriod(next as MetricsPeriod)}>
              <SelectTrigger
                aria-label={translate('log.ui.metricsPeriod', 'Metrics period')}
                data-testid="metrics-period"
                className="min-h-11 w-full @xl:w-40"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {METRICS_PERIODS.map((candidate) => (
                  <SelectItem key={candidate} value={candidate}>
                    {PERIOD_LABELS[candidate]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="col-span-2 flex flex-wrap items-center justify-end gap-2 @xl:ml-auto @xl:col-span-1">
            {showQuickFilter ? (
              <Button
                variant="outline"
                size="md"
                className="min-h-11"
                onClick={() => {
                  if (state.dimension !== 'session') setDimension('session');
                  setFocus(quickFilter.key);
                }}
                data-testid="metrics-quick-filter-session"
              >
                {translate('log.ui.filterToSessionKey', 'Filter to session key: {name}', {
                  name: quickFilter.name,
                })}
              </Button>
            ) : null}
            <Button
              variant="outline"
              size="md"
              className="min-h-11"
              onClick={refresh}
              disabled={busy}
              data-testid="metrics-refresh"
            >
              {isRefreshing
                ? translate('log.ui.refreshing', 'Refreshing...')
                : isInitialLoading
                  ? translate('log.ui.loading', 'Loading...')
                  : translate('log.ui.refresh', 'Refresh')}
            </Button>
          </div>
        </div>
      </div>

      {state.report.refreshError !== undefined && report !== undefined ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-po-edge-red bg-po-tint-red px-4 py-3 text-sm text-po-red"
          data-testid="metrics-refresh-error"
        >
          <span>{state.report.refreshError}</span>
          <Button
            variant="outline"
            size="md"
            className="min-h-11 shrink-0"
            onClick={refresh}
            data-testid="metrics-retry"
          >
            {translate('log.ui.retry', 'Retry')}
          </Button>
        </div>
      ) : null}

      {isInitialLoading ? <MetricsLoading /> : null}

      {state.report.status === 'error' && report === undefined ? (
        <>
          <FocusNotice
            requested={state.focus}
            applied={undefined}
            dimension={state.dimension}
            hasReport={false}
            onClear={clearFocus}
            {...focusDisplay}
          />
          {state.report.errorCode === 'offline' ? (
            <MetricsOfflineNotice onRetry={refresh} />
          ) : (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-po-edge-red bg-po-tint-red p-4 text-sm text-po-red"
              data-testid="metrics-error"
            >
              <span>{state.report.error}</span>
              <Button
                variant="outline"
                size="md"
                className="min-h-11 shrink-0"
                onClick={refresh}
                data-testid="metrics-retry"
              >
                {translate('log.ui.retry', 'Retry')}
              </Button>
            </div>
          )}
        </>
      ) : null}

      {state.report.status === 'unavailable' && state.report.unavailable !== undefined ? (
        <>
          <FocusNotice
            requested={state.focus}
            applied={undefined}
            dimension={state.dimension}
            hasReport={false}
            onClear={clearFocus}
            {...focusDisplay}
          />
          <EmptyForReason response={state.report.unavailable} onRetry={refresh} />
        </>
      ) : null}

      {report !== undefined &&
      state.report.status !== 'unavailable' &&
      !(state.report.status === 'error' && state.report.refreshError === undefined) ? (
        <>
          <FocusNotice
            requested={state.focus}
            applied={report.focus}
            dimension={report.dimension}
            hasReport={true}
            onClear={clearFocus}
            {...focusDisplay}
          />
          <MetricsReportView
            report={report}
            api={api}
            onFocus={setFocus}
            onPeriodChange={setPeriod}
            sessionKeyIndex={sessionKeyIndex}
            issuesSlice={state.issues}
            onLoadIssues={loadIssues}
            onHideIssues={hideIssues}
          />
        </>
      ) : null}
    </div>
  );
}
