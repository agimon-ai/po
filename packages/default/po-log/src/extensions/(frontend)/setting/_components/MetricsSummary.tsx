import { useLocale, useT } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';

import type { MetricsTotals } from '../../../../types/webMetrics';
import { formatTokens } from '../_lib/chartScale';

export interface MetricsSummaryProps {
  totals: MetricsTotals;
  canInspectIssues?: boolean;
  onInspectIssues?: () => void;
}

/** Independent counters, never a stacked breakdown of the provider total. */
export function MetricsSummary({ totals, canInspectIssues = false, onInspectIssues }: MetricsSummaryProps) {
  const translate = useT();
  const locale = useLocale();
  const tokenCards = [
    {
      label: translate('log.ui.totalTokens', 'Total tokens'),
      value: totals.totalTokens,
      detail: translate('log.ui.providerReportedTotal', 'Provider-reported total'),
      color: 'text-po-blue',
    },
    {
      label: translate('log.ui.inputTokens', 'Input tokens'),
      value: totals.inputTokens,
      detail: translate('log.ui.reportedInputCounter', 'Reported input counter'),
      color: 'text-po-hi',
    },
    {
      label: translate('log.ui.outputTokens', 'Output tokens'),
      value: totals.outputTokens,
      detail: translate('log.ui.reportedOutputCounter', 'Reported output counter'),
      color: 'text-po-hi',
    },
  ];
  const issueColor = totals.issueCount > 0 ? 'text-po-yellow' : 'text-po-hi';
  const issueTitle = Number.isFinite(totals.issueCount)
    ? totals.issueCount.toLocaleString(locale)
    : translate('log.ui.notReported', 'Not reported');
  const interactiveIssues = canInspectIssues && onInspectIssues !== undefined;

  return (
    <dl className="grid grid-cols-2 gap-3 @3xl:grid-cols-4" data-testid="metrics-summary">
      {tokenCards.map((card) => (
        <div key={card.label} className="min-w-0 rounded-lg border border-po-border bg-po-panel p-4">
          <dt className="text-sm text-po-dim">{card.label}</dt>
          <dd
            className={`mt-2 text-lg font-semibold tabular-nums ${card.color}`}
            title={
              Number.isFinite(card.value)
                ? card.value.toLocaleString(locale)
                : translate('log.ui.notReported', 'Not reported')
            }
          >
            {formatTokens(card.value, { locale, translate })}
          </dd>
          <dd className="mt-1 text-sm text-po-dim">{card.detail}</dd>
        </div>
      ))}
      {interactiveIssues ? (
        <div className="min-w-0">
          <dt className="sr-only">{translate('log.ui.recordedIssues', 'Recorded issues')}</dt>
          <dd className="h-full">
            <Button
              variant="outline"
              size="card"
              onClick={onInspectIssues}
              className="h-full rounded-lg border-po-border bg-po-panel p-4"
              data-testid="metrics-summary-issues-jump"
            >
              <span className="flex w-full items-center justify-between gap-2 text-sm text-po-dim">
                <span>{translate('log.ui.recordedIssues', 'Recorded issues')}</span>
                <span className="text-xs font-medium text-po-yellow">{translate('log.ui.inspect', 'Inspect')}</span>
              </span>
              <span className={`mt-2 block text-lg font-semibold tabular-nums ${issueColor}`} title={issueTitle}>
                {formatTokens(totals.issueCount, { locale, translate })}
              </span>
              <span className="mt-1 block text-sm font-normal text-po-dim">
                {translate('log.ui.detectedInThisSelection', 'Detected in this selection')}
              </span>
            </Button>
          </dd>
        </div>
      ) : (
        <div className="min-w-0 rounded-lg border border-po-border bg-po-panel p-4">
          <dt className="text-sm text-po-dim">{translate('log.ui.recordedIssues', 'Recorded issues')}</dt>
          <dd className={`mt-2 text-lg font-semibold tabular-nums ${issueColor}`} title={issueTitle}>
            {formatTokens(totals.issueCount, { locale, translate })}
          </dd>
          <dd className="mt-1 text-sm text-po-dim">
            {translate('log.ui.detectedInThisSelection', 'Detected in this selection')}
          </dd>
        </div>
      )}
    </dl>
  );
}
