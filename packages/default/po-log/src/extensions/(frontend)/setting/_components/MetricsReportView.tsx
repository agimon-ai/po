import { t, useLocale, useT } from '@agimon-ai/po-core/web';
import { useCallback, useRef } from 'react';

import type { SessionKeyResolution } from '../../../../types/sessionKey';
import type { MetricsDimension, MetricsPeriod, MetricsReport } from '../../../../types/webMetrics';
import { formatTokens } from '../_lib/chartScale';
import { canInspectIssues } from '../_lib/issuesCapability';
import type { MetricsApi } from '../_lib/metricsApi';
import type { IssuesSlice } from '../_lib/metricsReducer';
import { GroupBars } from './charts/GroupBars';
import { TimelineChart } from './charts/TimelineChart';
import { IssuesSection } from './IssuesSection';
import { MetricsSummary } from './MetricsSummary';
import { ToolMetrics } from './ToolMetrics';

export const DIMENSION_LABELS: Record<MetricsDimension, string> = {
  get session() {
    return t('log.ui.session', 'session');
  },
  get agent() {
    return t('log.ui.agent', 'agent');
  },
  get model() {
    return t('log.ui.model', 'model');
  },
  get provider() {
    return t('log.ui.provider', 'provider');
  },
};
export const DIMENSION_NOTES: Partial<Record<MetricsDimension, string>> = {
  get session() {
    return t(
      'log.ui.sessionIdsAreHashedBeforeExportSelectARowToFilterUsage',
      'Session ids are hashed before export. Select a row to filter usage, not to open a session.',
    );
  },
};

export interface MetricsReportViewProps {
  report: MetricsReport;
  api?: MetricsApi;
  onFocus: (key: string) => void;
  onPeriodChange?: (period: MetricsPeriod) => void;
  sessionKeyIndex?: ReadonlyMap<string, SessionKeyResolution>;
  issuesSlice?: IssuesSlice;
  onLoadIssues?: () => void;
  onHideIssues?: () => void;
}

/** The same data-only dashboard is rendered by the stories and the settings panel. */
export function MetricsReportView({
  report,
  api,
  onFocus,
  onPeriodChange,
  sessionKeyIndex,
  issuesSlice,
  onLoadIssues,
  onHideIssues,
}: MetricsReportViewProps) {
  const translate = useT();
  const locale = useLocale();
  const issuesRef = useRef<HTMLElement | null>(null);
  const label = DIMENSION_LABELS[report.dimension];
  const issuesSupported = canInspectIssues(report);
  const handleJumpToIssues = useCallback(() => {
    const el = issuesRef.current;
    if (el === null) return;
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
    el.focus({ preventScroll: true });
  }, []);
  const unattributed = report.groups
    .filter((group) => group.key === 'unknown' || group.key === '')
    .reduce((sum, group) => sum + group.totalTokens, 0);
  const counters = [
    { name: translate('log.ui.cacheReads', 'Cache reads'), value: report.totals.cachedTokens },
    { name: translate('log.ui.reasoningTokens', 'Reasoning tokens'), value: report.totals.reasoningTokens },
    { name: translate('log.ui.usageEvents', 'Usage events'), value: report.totals.usageEventCount },
    { name: translate('log.ui.logAndSpanRecords', 'Log and span records'), value: report.totals.totalRecords },
  ];
  const generated = new Date(report.generatedAt);
  return (
    <div className="@container flex w-full min-w-0 flex-col gap-4" data-testid="metrics-report">
      <MetricsSummary
        totals={report.totals}
        canInspectIssues={issuesSupported}
        onInspectIssues={issuesSupported ? handleJumpToIssues : undefined}
      />
      <div className="grid min-w-0 grid-cols-1 gap-4 @3xl:grid-cols-3">
        <section
          className="flex min-w-0 flex-col gap-4 rounded-lg border border-po-border bg-po-panel p-4 @3xl:col-span-2"
          aria-label={translate('log.ui.usageOverTime', 'Usage over time')}
        >
          <div>
            <h3 className="text-lg font-semibold text-po-hi">{translate('log.ui.usageOverTime', 'Usage over time')}</h3>
            <p className="mt-1 text-sm text-po-dim">
              {translate('log.ui.recordedTokensNotEstimatedSpend', 'Recorded tokens, not estimated spend.')}
            </p>
          </div>
          <TimelineChart
            buckets={report.timeline}
            bucketUnit={report.bucketUnit}
            timelineHasMore={report.pagination?.timelineHasMore}
            onShorterPeriod={
              report.period === 'day' || onPeriodChange === undefined ? undefined : () => onPeriodChange('day')
            }
          />
        </section>
        <section
          className="flex min-w-0 flex-col gap-4 rounded-lg border border-po-border bg-po-panel p-4"
          aria-label={translate('log.ui.reportedCounters', 'Reported counters')}
        >
          <h3 className="text-lg font-semibold text-po-hi">
            {translate('log.ui.reportedCounters', 'Reported counters')}
          </h3>
          <dl className="flex flex-col gap-3">
            {counters.map((counter) => (
              <div
                key={counter.name}
                className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-po-border/40 pb-3"
              >
                <dt className="text-sm text-po-dim">{counter.name}</dt>
                <dd
                  className="text-base font-semibold tabular-nums text-po-hi"
                  title={counter.value === undefined ? t('log.ui.notReported', 'Not reported') : String(counter.value)}
                >
                  {formatTokens(counter.value ?? Number.NaN)}
                </dd>
              </div>
            ))}
          </dl>
          <p className="text-sm leading-relaxed text-po-dim">
            {t(
              'log.ui.monetaryCostIsNotIncludedInThisMetricsReport',
              'Monetary cost is not included in this metrics report.',
            )}
          </p>
          <details className="text-sm leading-relaxed text-po-dim">
            <summary className="cursor-pointer rounded-sm focus-visible:outline focus-visible:outline-1 focus-visible:outline-po-blue">
              {t('log.ui.whyTheCountersMayNotAddUp', 'Why the counters may not add up')}
            </summary>
            <p className="mt-2">
              {t(
                'log.ui.theTotalIsReportedByProvidersInputOutputCacheReadsAndReasoning',
                'The total is reported by providers. Input, output, cache reads and reasoning are independent counters and may overlap or be incomplete. They are not a breakdown and may not sum to the total. A gap is not evidence of cache traffic. Missing fields say Not reported; a recorded zero stays zero.',
              )}
            </p>
          </details>
        </section>
      </div>
      <div className="grid min-w-0 grid-cols-1 items-start gap-4 @3xl:grid-cols-2">
        <section
          className="flex min-w-0 flex-col gap-3 rounded-lg border border-po-border bg-po-panel p-4"
          aria-label={t('log.ui.tokensBy', 'Tokens by {dimension}', { dimension: label })}
        >
          <div>
            <h3 className="text-lg font-semibold text-po-hi">
              {t('log.ui.tokensBy', 'Tokens by {dimension}', { dimension: label })}
            </h3>
            <p className="mt-1 text-sm text-po-dim">
              {t(
                'log.ui.largestRecordedConsumersSelectANamedRowToFilter',
                'Largest recorded consumers. Select a named row to filter.',
              )}
            </p>
          </div>
          {unattributed > 0 ? (
            <div
              className="rounded-md border border-po-edge-yellow bg-po-tint-yellow p-3"
              data-testid="metrics-attribution-notice"
            >
              <p className="text-sm font-semibold text-po-yellow">
                {t('log.ui.attributionMissing', '{dimension} attribution missing', {
                  dimension: label.charAt(0).toUpperCase() + label.slice(1),
                })}
              </p>
              <p className="mt-1 text-sm leading-relaxed text-po-dim">
                {t(
                  'log.ui.unattributedTokens',
                  '{count} tokens have no {dimension} recorded. They are included in the total, but cannot be assigned to a named {dimension}.',
                  { count: formatTokens(unattributed), dimension: label },
                )}
              </p>
            </div>
          ) : null}
          {DIMENSION_NOTES[report.dimension] === undefined ? null : (
            <p className="text-sm leading-relaxed text-po-dim">{DIMENSION_NOTES[report.dimension]}</p>
          )}
          <GroupBars
            key={`${report.dimension}:${report.focus ?? ''}`}
            groups={report.groups}
            totalTokens={report.totals.totalTokens}
            totalCount={report.totals.groupCount}
            dimension={report.dimension}
            sessionKeyIndex={sessionKeyIndex}
            focus={report.focus}
            onFocus={onFocus}
          />
          {report.totals.failedGroups > 0 ? (
            <p className="text-sm text-po-yellow">
              {t('log.ui.failedGroups', '{failed} of {total} {dimension}s failed', {
                failed: report.totals.failedGroups,
                total: report.totals.groupCount,
                dimension: label,
              })}
            </p>
          ) : null}
        </section>
        <ToolMetrics tools={report.tools} toolsHasMore={report.pagination?.toolsHasMore} />
      </div>
      <IssuesSection
        api={api}
        tools={report.tools}
        focus={report.dimension === 'session' ? report.focus : undefined}
        count={report.totals.issueCount}
        startTime={report.startTime}
        endTime={report.endTime}
        broaderScope={report.focus !== undefined && report.dimension !== 'session'}
        canInspect={issuesSupported}
        slice={issuesSlice}
        onLoad={onLoadIssues}
        onHide={onHideIssues}
        sectionRef={issuesRef}
      />
      <footer
        className="flex flex-wrap justify-between gap-2 border-t border-po-border pt-3 text-sm text-po-dim"
        data-testid="metrics-provenance"
      >
        <span>
          {t('log.ui.sourceLogsink', 'Source: LogSink \u00b7 ')}
          {report.transport === 'http'
            ? /* no-untranslated-jsx: ignore - HTTP is a protocol identifier. */ 'HTTP'
            : report.transport === 'worker'
              ? t('log.ui.databaseWorker', 'database worker')
              : t('log.ui.transportNotReported', 'transport not reported')}
        </span>
        <span title={report.generatedAt}>
          {t('log.ui.generatedAt', 'Report generated {time}', {
            time: Number.isNaN(generated.getTime()) ? report.generatedAt : generated.toLocaleString(locale),
          })}
        </span>
      </footer>
    </div>
  );
}
