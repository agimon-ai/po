import { useLocale, useT } from '@agimon-ai/po-core/web';
import { Button, Spinner } from '@agimon-ai/po-web-components';
import { useEffect, useId, useRef, useState, type RefObject } from 'react';

import { isIssuesUnavailable, type IssuesView, type MetricsTool } from '../../../../types/webMetrics';
import type { MetricsApi } from '../_lib/metricsApi';
import type { IssuesSlice } from '../_lib/metricsReducer';
import { IssuesDetail } from './IssuesDetail';

export interface IssuesSectionProps {
  api?: MetricsApi;
  tools: readonly MetricsTool[];
  focus?: string;
  count?: number;
  startTime?: string;
  endTime?: string;
  broaderScope?: boolean;
  canInspect?: boolean;
  slice?: IssuesSlice;
  onLoad?: () => void;
  onHide?: () => void;
  sectionRef?: RefObject<HTMLElement | null>;
}

function formatCheckedClock(iso: string | undefined, locale: string): string | undefined {
  if (iso === undefined) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

/** Issue analysis is an explicit read, not another request on every metrics refresh. */
export function IssuesSection({
  api,
  tools,
  focus,
  count,
  startTime,
  endTime,
  broaderScope = false,
  canInspect = true,
  slice,
  onLoad,
  onHide,
  sectionRef,
}: IssuesSectionProps) {
  const translate = useT();
  const locale = useLocale();
  const [localView, setLocalView] = useState<IssuesView>();
  const [localMessage, setLocalMessage] = useState('');
  const [localIsError, setLocalIsError] = useState(false);
  const [localLoading, setLocalLoading] = useState(false);
  const [localOpen, setLocalOpen] = useState(false);
  const pending = useRef<AbortController | undefined>(undefined);
  const detailsId = useId();
  const controlled = slice !== undefined && onLoad !== undefined && onHide !== undefined;

  useEffect(() => {
    if (controlled) return;
    pending.current?.abort();
    setLocalView(undefined);
    setLocalMessage('');
    setLocalIsError(false);
    setLocalLoading(false);
    setLocalOpen(false);
    return () => pending.current?.abort();
  }, [controlled, focus, startTime, endTime]);

  const loadLocal = (): void => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setLocalOpen(true);
    setLocalLoading(true);
    setLocalMessage('');
    setLocalIsError(false);
    setLocalView(undefined);
    if (api === undefined) {
      setLocalLoading(false);
      setLocalIsError(true);
      setLocalMessage(translate('log.ui.issueDetailsCouldNotBeLoaded', 'Issue details could not be loaded.'));
      return;
    }
    void api
      .fetchIssues(focus, controller.signal, { startTime, endTime })
      .then((result) => {
        if (controller.signal.aborted) return;
        setLocalLoading(false);
        if ('error' in result) {
          setLocalIsError(true);
          setLocalMessage(
            result.error || translate('log.ui.issueDetailsCouldNotBeLoaded', 'Issue details could not be loaded.'),
          );
        } else if (isIssuesUnavailable(result.issues)) {
          setLocalIsError(false);
          setLocalMessage(result.issues.detail);
        } else {
          setLocalView(result.issues);
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setLocalLoading(false);
        setLocalIsError(true);
        setLocalMessage(
          error instanceof Error
            ? error.message
            : translate('log.ui.issueDetailsCouldNotBeLoaded', 'Issue details could not be loaded.'),
        );
      });
  };

  const open = controlled ? slice.open : localOpen;
  const loading = controlled ? slice.status === 'loading' : localLoading;
  const view = controlled ? slice.view : localView;
  const isError = controlled ? slice.status === 'error' : localIsError;
  const message = controlled
    ? slice.status === 'error'
      ? (slice.error ?? translate('log.ui.issueDetailsCouldNotBeLoaded', 'Issue details could not be loaded.'))
      : slice.status === 'unavailable'
        ? (slice.unavailable?.detail ?? '')
        : ''
    : localMessage;
  const stale = controlled ? slice.stale : false;
  const checkedClock = formatCheckedClock(controlled ? slice.fetchedAt : undefined, locale);

  const handleLoad = (): void => {
    if (!canInspect) return;
    if (controlled) {
      onLoad();
    } else {
      loadLocal();
    }
  };

  const handleHide = (): void => {
    if (controlled) {
      onHide();
    } else {
      pending.current?.abort();
      setLocalLoading(false);
      setLocalOpen(false);
    }
  };

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-po-border bg-po-panel p-4 focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-po-blue"
      data-testid="metrics-issues"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-lg font-semibold text-po-hi">
            {translate('log.ui.issuesToInvestigate', 'Issues to investigate')}
            {count === undefined
              ? ''
              : count === 1
                ? translate('log.ui.issuesSuffixOne', ' · {count} issue', { count })
                : translate('log.ui.issuesSuffix', ' · {count} issues', { count })}
          </h3>
          <p className="mt-1 text-sm text-po-dim">
            {translate(
              'log.ui.inspectRecurringFailuresAndTheEvidenceBehindThem',
              'Inspect recurring failures and the evidence behind them.',
            )}
          </p>
        </div>
        {canInspect ? (
          <div className="flex items-center gap-2">
            {loading ? <Spinner label={translate('log.ui.readingIssueDetails', 'Reading issue details')} /> : null}
            <Button
              variant="outline"
              size="md"
              className="min-h-11"
              disabled={loading}
              onClick={handleLoad}
              aria-expanded={open}
              aria-controls={detailsId}
              data-testid={open ? 'metrics-issues-reload' : 'metrics-issues-open'}
            >
              {open
                ? translate('log.ui.reloadDetails', 'Reload details')
                : translate('log.ui.inspectIssues', 'Inspect issues')}
            </Button>
            {open ? (
              <Button
                variant="ghost"
                size="md"
                className="min-h-11"
                onClick={handleHide}
                aria-controls={detailsId}
                data-testid="metrics-issues-hide"
              >
                {translate('log.ui.hide', 'Hide')}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {!canInspect ? (
        <p
          className="rounded-md border border-po-border bg-po-deep px-3 py-2.5 text-sm text-po-dim"
          data-testid="metrics-issues-unsupported"
        >
          {translate(
            'log.ui.issuesNotAvailableOnSource',
            'Detailed issue inspection is not available from this host metrics source.',
          )}
        </p>
      ) : (
        <>
          <p className="text-sm leading-relaxed text-po-dim">
            {translate('log.ui.detailsAreLoadedOnDemand', 'Details are loaded on demand.')}{' '}
            {startTime === undefined
              ? endTime === undefined
                ? translate(
                    'log.ui.thisHubDidNotReportATimeWindowDetailsCoverAllAvailable',
                    'This hub did not report a time window; details cover all available history.',
                  )
                : translate(
                    'log.ui.detailsCoverAvailableHistoryUpToReportTimeNoStartBoundWas',
                    'Details cover available history up to report time; no start bound was supplied.',
                  )
              : translate(
                  'log.ui.detailsUseTheReportSRecordedTimeWindow',
                  'Details use the report’s recorded time window.',
                )}{' '}
            {broaderScope
              ? translate(
                  'log.ui.logsinkCannotFilterIssueDetailsByModelProviderOrAgentSoThis',
                  'LogSink cannot filter issue details by model, provider or agent, so this analysis covers all groups in that window.',
                )
              : focus === undefined
                ? translate('log.ui.analysisCoversAllGroups', 'Analysis covers all groups.')
                : translate('log.ui.filteredToSessionKey', 'Filtered to this session key.')}
          </p>

          {open && stale ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-po-edge-yellow bg-po-tint-yellow px-3 py-2 text-sm text-po-yellow"
              role="status"
              data-testid="metrics-issues-stale"
            >
              <span>
                {checkedClock !== undefined
                  ? translate('log.ui.issueDetailsStaleClock', 'Issue details from {time}', { time: checkedClock })
                  : translate('log.ui.issueDetailsStale', 'Issue details are from a previous report window.')}
              </span>
              <Button variant="ghost" size="sm" className="min-h-11 shrink-0" onClick={handleLoad}>
                {translate('log.ui.reload', 'Reload')}
              </Button>
            </div>
          ) : null}

          <div id={detailsId} hidden={!open} aria-busy={loading}>
            {message !== '' ? (
              isError ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-po-edge-red bg-po-tint-red p-3 text-sm text-po-red"
                  data-testid="metrics-issues-message"
                >
                  <span>{message}</span>
                  <Button variant="outline" size="sm" className="min-h-11 shrink-0" onClick={handleLoad}>
                    {translate('log.ui.retry', 'Retry')}
                  </Button>
                </div>
              ) : (
                <p
                  role="status"
                  className="rounded-md border border-po-edge-yellow bg-po-tint-yellow p-3 text-sm text-po-yellow"
                  data-testid="metrics-issues-message"
                >
                  {message}
                </p>
              )
            ) : null}
            {loading ? (
              <p role="status" className="py-3 text-sm text-po-dim">
                {translate('log.ui.readingRecordedIncidents', 'Reading recorded incidents...')}
              </p>
            ) : null}
            {view === undefined ? null : (
              <IssuesDetail
                view={view}
                tools={broaderScope ? [] : tools}
                summaryCount={broaderScope ? undefined : count}
              />
            )}
          </div>
        </>
      )}
    </section>
  );
}
