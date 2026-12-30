import { t, useT } from '@agimon-ai/po-core/web';
import { ActivityIcon, Button, EmptyState, PuzzleIcon, ServerIcon } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import type { MetricsDimension, MetricsUnavailable, MetricsUnavailableReason } from '../../../../types/webMetrics';
import type { MetricsAuthError } from '../_lib/metricsReducer';
import { DIMENSION_LABELS } from './MetricsReportView';

/**
 * Everything the page says instead of, or above, a report.
 *
 * Kept pure and apart from the panel because these are the states that decide
 * whether a reader trusts the numbers, and they are the ones a fetching
 * component makes awkward to assert. The panel decides which state it is in;
 * this decides how each one reads.
 */

const EMPTY_TITLES: Record<MetricsUnavailableReason, string> = {
  get 'no-sink'() {
    return t('log.ui.noLogSink', 'No log sink');
  },
  get 'no-data'() {
    return t('log.ui.nothingRecordedYet', 'Nothing recorded yet');
  },
  get 'no-api'() {
    return t('log.ui.metricsNotInstalled', 'Metrics not installed');
  },
  get 'query-error'() {
    return t('log.ui.metricsCouldNotBeLoaded', 'Metrics could not be loaded');
  },
  get 'unsupported-scope'() {
    return t('log.ui.metricsHostOnly', 'Host metrics only');
  },
  get unsupported() {
    return t('log.ui.metricsUnavailableOnHost', 'Metrics unavailable on this host');
  },
  get 'unsupported-dimension'() {
    return t('log.ui.dimensionUnavailable', 'Dimension unavailable on this host');
  },
};

/** A failed query draws the error tone's alert glyph, so it has no entry. */
const EMPTY_ICONS: Partial<Record<MetricsUnavailableReason, ReactNode>> = {
  'no-sink': <ServerIcon />,
  'no-data': <ActivityIcon />,
  'no-api': <PuzzleIcon />,
  'unsupported-scope': <ServerIcon />,
  unsupported: <ServerIcon />,
  'unsupported-dimension': <ActivityIcon />,
};

export interface MetricsAuthNoticeProps {
  authError: MetricsAuthError;
  onRetry: () => void;
  openSettings?: (section: string) => void;
}

export function MetricsAuthNotice({ authError, onRetry, openSettings }: MetricsAuthNoticeProps) {
  const translate = useT();
  if (authError === 'unauthorized') {
    return (
      <EmptyState
        icon={<ServerIcon />}
        tone="neutral"
        title={translate('log.ui.signInRequired', 'Sign in required')}
        description={translate(
          'log.ui.signInRequiredDetail',
          'Your session with this host expired or is no longer signed in. Reconnect or sign in under Settings > Hosts, then try again. Retained metrics were cleared.',
        )}
        action={{
          label: translate('log.ui.tryAgain', 'Try again'),
          onAction: onRetry,
          testId: 'metrics-retry',
        }}
        {...(openSettings === undefined
          ? {}
          : {
              secondaryAction: {
                label: translate('log.ui.openHosts', 'Open Hosts'),
                onAction: () => openSettings('hosts'),
                testId: 'metrics-open-hosts',
              },
            })}
        data-testid="metrics-auth-401"
      />
    );
  }
  return (
    <EmptyState
      icon={<ServerIcon />}
      tone="neutral"
      title={translate('log.ui.accessDenied', 'Access denied')}
      description={translate(
        'log.ui.accessDeniedDetail',
        'This account does not have permission to view metrics on this host. Retained metrics were cleared.',
      )}
      action={{
        label: translate('log.ui.tryAgain', 'Try again'),
        onAction: onRetry,
        testId: 'metrics-retry',
      }}
      data-testid="metrics-auth-403"
    />
  );
}

export interface MetricsOfflineNoticeProps {
  onRetry: () => void;
}

export function MetricsOfflineNotice({ onRetry }: MetricsOfflineNoticeProps) {
  const translate = useT();
  return (
    <EmptyState
      icon={<ServerIcon />}
      tone="neutral"
      title={translate('log.ui.hostIsOffline', 'Host is offline')}
      description={translate('log.ui.hostIsOfflineDetail', 'Connect to this host to load usage metrics.')}
      action={{
        label: translate('log.ui.retry', 'Retry'),
        onAction: onRetry,
        testId: 'metrics-retry',
      }}
      data-testid="metrics-offline"
    />
  );
}

export interface EmptyForReasonProps {
  response: MetricsUnavailable;
  /** Reads the report again; offered only when the query itself failed. */
  onRetry?: () => void;
}

export function EmptyForReason({ response, onRetry }: EmptyForReasonProps) {
  const translate = useT();
  const failed = response.unavailable === 'query-error';
  const description =
    response.unavailable === 'unsupported'
      ? translate(
          'log.ui.metricsUnavailableOnSharedHost',
          'Per-organization host metrics are not enabled on shared signed-in hosts.',
        )
      : response.unavailable === 'no-data' && response.detail === 'No recorded usage was found for this period.'
        ? translate('log.ui.noRecordedUsage', 'No recorded usage was found for this period.')
        : response.unavailable === 'no-api' &&
            response.detail ===
              'This cockpit is running a bundle without the log package API, so there are no metrics to read.'
          ? translate(
              'log.error.noApi',
              'This cockpit is running a bundle without the log package API, so there are no metrics to read.',
            )
          : response.detail === 'The metrics query failed.'
            ? translate('log.error.metricsQuery', 'The metrics query failed.')
            : response.detail === 'The issues query failed.'
              ? translate('log.error.issuesQuery', 'The issues query failed.')
              : response.detail;
  return (
    <EmptyState
      icon={EMPTY_ICONS[response.unavailable]}
      tone={failed ? 'error' : 'neutral'}
      title={EMPTY_TITLES[response.unavailable]}
      description={description}
      {...(failed && onRetry
        ? { action: { label: translate('log.ui.retry', 'Retry'), onAction: onRetry, testId: 'metrics-retry' } }
        : {})}
      data-testid="metrics-empty"
    />
  );
}

export interface FocusNoticeProps {
  /** What the reader asked to narrow to; empty means they asked for nothing. */
  requested: string;
  /** What the sink echoed back as applied; absent means it ignored the filter. */
  applied: string | undefined;
  dimension: MetricsDimension;
  onClear: () => void;
  /** False when the current response is unavailable (no-data) or error without a report echo. */
  hasReport?: boolean;
  /** Optional friendly display name when a session key matches a unique live session. */
  displayLabel?: string;
  /** Optional secondary detail line for a matched session key. */
  displayDetail?: string;
}

export function FocusNotice({
  requested,
  applied,
  dimension,
  onClear,
  hasReport = true,
  displayLabel,
  displayDetail,
}: FocusNoticeProps) {
  const translate = useT();
  if (requested === '') return null;
  if (!hasReport) {
    return (
      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-po-border bg-po-panel px-3 py-2 text-sm text-po-dim"
        data-testid="metrics-focus-requested"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span>{translate('log.ui.requestedFilter', 'Requested filter:')}</span>
          <span className="min-w-0 break-all font-medium text-po-hi">{displayLabel ?? requested}</span>
          {displayDetail ? <span className="text-xs text-po-dim">{displayDetail}</span> : null}
        </div>
        <Button
          variant="ghost"
          size="md"
          className="min-h-11 shrink-0"
          onClick={onClear}
          data-testid="metrics-focus-clear"
        >
          {translate('log.ui.clearFocus', 'Clear focus')}
        </Button>
      </div>
    );
  }
  if (applied === undefined) {
    // The sink answered without echoing the filter, so these are the machine's
    // whole numbers. Saying "showing model X" over them would be a lie, so the
    // drill-down is reported as refused instead.
    return (
      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-po-edge-yellow bg-po-tint-yellow px-3 py-2 text-sm text-po-yellow"
        data-testid="metrics-focus-refused"
      >
        <span>
          {translate(
            'log.ui.focusUnsupported',
            'This log sink does not support narrowing by {dimension}, so the numbers below are still everything.',
            { dimension: DIMENSION_LABELS[dimension] },
          )}
        </span>
        <Button
          variant="ghost"
          size="md"
          className="min-h-11 shrink-0"
          onClick={onClear}
          data-testid="metrics-focus-clear"
        >
          {translate('log.ui.clearFocus', 'Clear focus')}
        </Button>
      </div>
    );
  }
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-po-border bg-po-panel px-3 py-2 text-sm text-po-dim"
      data-testid="metrics-focus"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span>{translate('log.ui.narrowedTo', 'Narrowed to')}</span>
        <span className="min-w-0 break-all font-medium text-po-hi">{displayLabel ?? applied}</span>
        {displayDetail ? <span className="text-xs text-po-dim">{displayDetail}</span> : null}
      </div>
      <Button
        variant="ghost"
        size="md"
        className="min-h-11 shrink-0"
        onClick={onClear}
        data-testid="metrics-focus-clear"
      >
        {translate('log.ui.clearFocus', 'Clear focus')}
      </Button>
    </div>
  );
}

/** First load and filter changes have no report to display yet. */
export function MetricsLoading() {
  const t = useT();
  return (
    <div className="flex flex-col gap-4" role="status" aria-live="polite" data-testid="metrics-loading">
      <span className="text-sm text-po-dim">{t('log.ui.loadingRecordedMetrics', 'Loading recorded metrics...')}</span>
      <div aria-hidden="true" className="grid grid-cols-2 gap-3 @3xl:grid-cols-4">
        {[0, 1, 2, 3].map((index) => (
          <div
            key={index}
            className="h-24 animate-pulse rounded-lg border border-po-border bg-po-panel motion-reduce:animate-none"
          />
        ))}
      </div>
      <div
        aria-hidden="true"
        className="h-48 animate-pulse rounded-lg border border-po-border bg-po-panel motion-reduce:animate-none"
      />
    </div>
  );
}
