import { useLocale, useT } from '@agimon-ai/po-core/web';
import { Badge, Button } from '@agimon-ai/po-web-components';

import type { HostUsageRow } from '../../../../types/webMetrics';
import { formatUsage } from '../_lib/chartScale';
import type { UsageSlice } from '../_lib/metricsReducer';

export interface HostUsageProps {
  rows: readonly HostUsageRow[];
  slice?: UsageSlice;
  onRetry?: () => void;
}

function formatUsageClock(iso: string | undefined, locale: string): string | undefined {
  if (iso === undefined) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

interface QuotaBand {
  readonly barClass: string;
  readonly percent: number;
  readonly badge?: { readonly label: string; readonly tone: 'yellow' | 'red' | 'neutral' };
}

function classifyQuota(
  used: number,
  limit: number | undefined,
  translate: ReturnType<typeof useT>,
): QuotaBand | undefined {
  if (limit === undefined) return undefined;
  if (limit === 0) {
    if (used <= 0) {
      return {
        barClass: 'bg-po-border',
        percent: 0,
        badge: { label: translate('log.ui.noQuotaIncluded', 'No quota included'), tone: 'neutral' },
      };
    }
    return {
      barClass: 'bg-po-red',
      percent: 100,
      badge: { label: translate('log.ui.limitReached', 'Limit reached'), tone: 'red' },
    };
  }
  const ratio = used / limit;
  const percent = Math.min(100, Math.max(0, ratio * 100));
  if (ratio >= 1) {
    return {
      barClass: 'bg-po-red',
      percent: 100,
      badge: { label: translate('log.ui.limitReached', 'Limit reached'), tone: 'red' },
    };
  }
  if (ratio >= 0.8) {
    return {
      barClass: 'bg-po-yellow',
      percent,
      badge: { label: translate('log.ui.nearLimit', 'Near limit'), tone: 'yellow' },
    };
  }
  return {
    barClass: 'bg-po-blue',
    percent,
  };
}

/** What the host meters for this account. A host that meters nothing shows nothing. */
export function HostUsage({ rows, slice, onRetry }: HostUsageProps) {
  const translate = useT();
  const locale = useLocale();
  const checkedTime = formatUsageClock(slice?.fetchedAt, locale);
  const firstReadError = slice?.status === 'error' && !slice.loadedOnce;
  const staleRefreshError = slice?.status === 'error' && slice.loadedOnce;

  if (firstReadError) {
    return (
      <section
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-po-edge-red bg-po-tint-red p-4 text-sm text-po-red"
        role="alert"
        data-testid="host-usage-error"
      >
        <span>
          {slice.error ?? translate('log.ui.hostUsageCouldNotBeLoaded', 'Host account usage could not be loaded.')}
        </span>
        {onRetry === undefined ? null : (
          <Button
            variant="outline"
            size="md"
            className="min-h-11 shrink-0"
            onClick={onRetry}
            data-testid="host-usage-retry"
          >
            {translate('log.ui.tryAgain', 'Try again')}
          </Button>
        )}
      </section>
    );
  }

  if (rows.length === 0) return null;

  return (
    <section
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-po-border bg-po-panel p-4"
      aria-label={translate('log.ui.hostAccountUsage', 'Host account usage')}
      data-testid="host-usage"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h3 className="text-base font-semibold text-po-hi">
            {translate('log.ui.hostAccountUsage', 'Host account usage')}
          </h3>
          <p className="text-xs text-po-dim">
            {translate('log.ui.accountWideQuotasForHost', 'Account-wide quotas for this host')}
          </p>
        </div>
        {checkedTime === undefined ? null : (
          <span className="text-xs text-po-dim" data-testid="host-usage-checked">
            {translate('log.ui.usageCheckedAt', 'Usage checked {time}', { time: checkedTime })}
          </span>
        )}
      </div>

      {staleRefreshError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-po-edge-red bg-po-tint-red px-3 py-2 text-xs text-po-red"
          data-testid="host-usage-stale-error"
        >
          <span>{slice.error ?? translate('log.ui.hostUsageRefreshFailed', 'Could not refresh host usage.')}</span>
          {onRetry === undefined ? null : (
            <Button
              variant="outline"
              size="sm"
              className="min-h-11 shrink-0"
              onClick={onRetry}
              data-testid="host-usage-retry"
            >
              {translate('log.ui.tryAgain', 'Try again')}
            </Button>
          )}
        </div>
      ) : null}

      <dl className="grid grid-cols-1 gap-3 @xl:grid-cols-2 @3xl:grid-cols-4">
        {rows.map((row) => {
          const band = classifyQuota(row.used, row.limit, translate);
          return (
            <div key={row.key} className="min-w-0 rounded-md border border-po-border/70 bg-po-deep p-3">
              <div className="flex items-start justify-between gap-2">
                <dt className="text-sm text-po-dim">{row.label}</dt>
                {band?.badge === undefined ? null : <Badge tone={band.badge.tone}>{band.badge.label}</Badge>}
              </div>
              <dd className="mt-1.5 text-lg font-semibold tabular-nums text-po-text">
                {formatUsage(row.used, row.unit, { locale, translate })}
                {row.limit === undefined
                  ? ''
                  : translate('log.ui.usageLimit', ' of {limit}', {
                      limit: formatUsage(row.limit, row.unit, { locale, translate }),
                    })}
              </dd>
              {band === undefined ? null : (
                <div aria-hidden="true" className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-po-border">
                  <div className={`h-full rounded-full ${band.barClass}`} style={{ width: `${band.percent}%` }} />
                </div>
              )}
              <dd className="mt-1.5 text-xs text-po-dim">{row.detail}</dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}
