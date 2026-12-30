import { t, useLocale, useT } from '@agimon-ai/po-core/web';
import { Button, CalendarIcon, EmptyState } from '@agimon-ai/po-web-components';
import { useRef, useState } from 'react';

import type { MetricsBucket } from '../../../../../types/webMetrics';
import { barFraction, formatTokens, seriesMax } from '../../_lib/chartScale';
import { nextRovingIndex } from '../../_lib/rovingIndex';

const SERIES = [
  {
    key: 'totalTokens',
    get label() {
      return t('log.ui.total', 'Total');
    },
  },
  {
    key: 'inputTokens',
    get label() {
      return t('log.ui.input', 'Input');
    },
  },
  {
    key: 'outputTokens',
    get label() {
      return t('log.ui.output', 'Output');
    },
  },
] as const;
const PLOT_WIDTH = 600;
const PLOT_HEIGHT = 160;
const MAX_COLUMN_WIDTH = 48;

export interface TimelineChartProps {
  buckets: readonly MetricsBucket[];
  bucketUnit?: string;
  timelineHasMore?: boolean;
  onShorterPeriod?: () => void;
}

function BucketValuesTable({ buckets, locale }: { buckets: readonly MetricsBucket[]; locale: string }) {
  const translate = useT();
  return (
    <details className="text-sm text-po-dim">
      <summary className="cursor-pointer rounded-sm focus-visible:outline focus-visible:outline-1 focus-visible:outline-po-blue">
        {translate('log.ui.viewExactBucketValues', 'View exact bucket values')}
      </summary>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full text-right tabular-nums">
          <caption className="sr-only">
            {translate(
              'log.ui.independentTokenCountersByRecordedBucket',
              'Independent token counters by recorded bucket',
            )}
          </caption>
          <thead>
            <tr>
              <th scope="col" className="py-2 text-left">
                {translate('log.ui.bucket', 'Bucket')}
              </th>
              <th scope="col" className="pl-3">
                {translate('log.ui.total', 'Total')}
              </th>
              <th scope="col" className="pl-3">
                {translate('log.ui.input', 'Input')}
              </th>
              <th scope="col" className="pl-3">
                {translate('log.ui.output', 'Output')}
              </th>
            </tr>
          </thead>
          <tbody>
            {buckets.map((bucket) => (
              <tr key={bucket.label} className="border-t border-po-border">
                <th scope="row" className="py-2 text-left font-normal">
                  {bucket.label}
                </th>
                {SERIES.map((item) => (
                  <td key={item.key} className="pl-3">
                    {Number.isFinite(bucket[item.key])
                      ? bucket[item.key].toLocaleString(locale)
                      : translate('log.ui.notReported', 'Not reported')}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

/** Plot the sink's buckets without filling missing history or stacking counters. */
export function TimelineChart({ buckets, bucketUnit, timelineHasMore, onShorterPeriod }: TimelineChartProps) {
  const translate = useT();
  const locale = useLocale();
  const [series, setSeries] = useState<(typeof SERIES)[number]['key']>('totalTokens');
  const [activeLabel, setActiveLabel] = useState('');
  const barRefs = useRef<(SVGRectElement | null)[]>([]);
  const activeIndex = (() => {
    const found = buckets.findIndex((bucket) => bucket.label === activeLabel);
    return found >= 0 ? found : Math.max(0, buckets.length - 1);
  })();
  const active = buckets[activeIndex];
  const max = seriesMax(buckets.map((bucket) => bucket[series]));
  const unit = bucketUnit
    ? `${bucketUnit === 'day' ? translate('log.ui.unitDay', 'day') : bucketUnit === 'hour' ? translate('log.ui.unitHour', 'hour') : bucketUnit} `
    : '';
  const slot = PLOT_WIDTH / Math.max(1, buckets.length);
  const width = Math.min(MAX_COLUMN_WIDTH, slot * 0.65);

  if (buckets.length === 0) {
    return (
      <EmptyState
        size="compact"
        icon={<CalendarIcon />}
        title={translate('log.ui.noTimelineBuckets', 'No timeline buckets')}
        description={translate('log.ui.noneWereRecordedForThisSelection', 'None were recorded for this selection.')}
        data-testid="metrics-timeline-chart"
      />
    );
  }

  if (buckets.length === 1 && active !== undefined) {
    return (
      <div className="flex flex-col gap-4" data-testid="metrics-timeline-chart">
        <div className="rounded-md border border-po-border bg-po-deep p-5">
          <p className="text-sm text-po-dim">{active.label}</p>
          <p className="mt-2 text-lg font-semibold tabular-nums text-po-blue" title={String(active.totalTokens)}>
            {translate('log.ui.tokens', '{count} tokens', {
              count: formatTokens(active.totalTokens, { locale, translate }),
            })}
          </p>
          <p className="mt-3 text-sm leading-relaxed text-po-dim">
            {translate(
              'log.ui.singleBucket',
              'Only one {unit}bucket was recorded. There is not enough history to show a trend.',
              { unit },
            )}
          </p>
          <p className="mt-2 text-sm text-po-dim">
            {translate(
              'log.ui.forMoreDetailPickAShorterPeriodWhenOneIsAvailable',
              'For more detail, pick a shorter period when one is available.',
            )}
          </p>
          {onShorterPeriod === undefined ? null : (
            <Button variant="ghost" size="sm" className="mt-3 min-h-11" onClick={onShorterPeriod}>
              {translate('log.ui.viewPastDay', 'View past day')}
            </Button>
          )}
        </div>
        <BucketValuesTable buckets={buckets} locale={locale} />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3" data-testid="metrics-timeline-chart">
      {timelineHasMore === true ? (
        <p
          className="rounded-md border border-po-edge-yellow bg-po-tint-yellow px-3 py-2 text-sm text-po-yellow"
          role="status"
          data-testid="metrics-timeline-partial"
        >
          {translate(
            'log.ui.partialTimelineBanner',
            'Showing the latest {count} recorded {unit}buckets. Earlier history is omitted by the timeline limit.',
            { count: buckets.length, unit },
          )}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="flex gap-1"
          role="group"
          aria-label={translate('log.ui.timelineTokenCounter', 'Timeline token counter')}
        >
          {SERIES.map((item) => (
            <Button
              key={item.key}
              size="sm"
              variant={series === item.key ? 'primary' : 'ghost'}
              aria-pressed={series === item.key}
              onClick={() => setSeries(item.key)}
            >
              {item.label}
            </Button>
          ))}
        </div>
        <span className="text-sm text-po-dim">
          {translate('log.ui.recordedBuckets', '{count} recorded {unit}buckets', { count: buckets.length, unit })}
        </span>
      </div>
      <div className="flex gap-3">
        <div
          aria-hidden="true"
          className="flex w-12 shrink-0 flex-col justify-between text-right text-sm tabular-nums text-po-dim"
        >
          <span>{formatTokens(max, { locale, translate })}</span>
          <span>{formatTokens(max / 2, { locale, translate })}</span>
          <span>0</span>
        </div>
        <svg
          viewBox={`0 0 ${PLOT_WIDTH} ${PLOT_HEIGHT}`}
          preserveAspectRatio="none"
          className="h-40 min-w-0 flex-1 overflow-visible"
          role="group"
          aria-label={translate('log.ui.bucketPeak', 'tokens per bucket, peak {count}', {
            count: formatTokens(max, { locale, translate }),
          })}
        >
          {[0, PLOT_HEIGHT / 2, PLOT_HEIGHT].map((y) => (
            <line
              key={y}
              x1="0"
              x2={PLOT_WIDTH}
              y1={y}
              y2={y}
              className="text-po-border"
              stroke="currentColor"
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {buckets.map((bucket, index) => {
            const height = barFraction(bucket[series], max) * PLOT_HEIGHT;
            const isActive = index === activeIndex;
            const label = translate('log.ui.bucketLabel', '{bucket}: {count} {series} tokens', {
              bucket: bucket.label,
              count: formatTokens(bucket[series], { locale, translate }),
              series: SERIES.find((item) => item.key === series)?.label.toLowerCase() ?? '',
            });
            return (
              <g key={bucket.label}>
                <rect
                  x={index * slot + (slot - width) / 2}
                  y={PLOT_HEIGHT - height}
                  width={width}
                  height={height}
                  rx="2"
                  fill="currentColor"
                  className={isActive ? 'text-po-cyan' : 'text-po-blue'}
                />
                <rect
                  ref={(el) => {
                    barRefs.current[index] = el;
                  }}
                  x={index * slot}
                  y="0"
                  width={slot}
                  height={PLOT_HEIGHT}
                  fill="transparent"
                  tabIndex={isActive ? 0 : -1}
                  role="button"
                  aria-label={label}
                  aria-pressed={isActive}
                  onMouseEnter={() => setActiveLabel(bucket.label)}
                  onFocus={() => setActiveLabel(bucket.label)}
                  onClick={() => setActiveLabel(bucket.label)}
                  onKeyDown={(event) => {
                    const next = nextRovingIndex(index, buckets.length, event.key);
                    if (next !== undefined) {
                      event.preventDefault();
                      const nextBucket = buckets[next];
                      if (nextBucket !== undefined) {
                        setActiveLabel(nextBucket.label);
                        barRefs.current[next]?.focus();
                      }
                      return;
                    }
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      setActiveLabel(bucket.label);
                    }
                  }}
                  className="cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-po-cyan"
                >
                  <title>{label}</title>
                </rect>
              </g>
            );
          })}
        </svg>
      </div>
      <div className="ml-15 flex justify-between gap-3 text-sm text-po-dim">
        <span>{buckets[0]?.label}</span>
        <span className="text-right">{buckets.at(-1)?.label}</span>
      </div>
      <div
        className="flex flex-wrap justify-between gap-2 rounded-md bg-po-deep px-3 py-2 text-sm tabular-nums"
        aria-live="polite"
        aria-atomic="true"
      >
        <span className="text-po-dim">{active?.label}</span>
        <span className="text-po-hi">
          {translate('log.ui.seriesTokens', '{count} {series} tokens', {
            count: formatTokens(active?.[series] ?? Number.NaN, { locale, translate }),
            series: SERIES.find((item) => item.key === series)?.label.toLowerCase() ?? '',
          })}
        </span>
      </div>
      {max === 0 ? (
        <p className="text-sm text-po-dim">
          {translate('log.ui.zeroTokens', 'Recorded buckets contain zero {series} tokens.', {
            series: SERIES.find((item) => item.key === series)?.label.toLowerCase() ?? '',
          })}
        </p>
      ) : null}
      <BucketValuesTable buckets={buckets} locale={locale} />
    </div>
  );
}
