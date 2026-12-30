import { Badge, Button } from '@agimon-ai/po-web-components';

import type { HostUsageRow } from '../../../../types/webMetrics';
import { formatUsage } from '../_lib/chartScale';
import { HostUsage } from './HostUsage';

const meta = { title: 'Log/HostUsage', component: HostUsage, tags: ['style-system'] };
export default meta;

export const HostedAccount = {
  render: () => (
    <div className="@container w-screen max-w-5xl bg-po-bg p-6">
      <HostUsage
        rows={[
          { key: 'browser', label: 'Remote browser', used: 540, limit: 3600, unit: 'seconds', detail: 'Today (UTC)' },
          { key: 'computer', label: 'Container', used: 4210, limit: 7200, unit: 'seconds', detail: 'Today (UTC)' },
          { key: 'artifacts', label: 'Artifacts', used: 18_400_000, unit: 'bytes', detail: 'Stored now' },
        ]}
      />
    </div>
  ),
};

function TargetHostUsagePreview({
  rows,
  checkedAt = 'Usage checked 18:14',
  error,
  staleError,
}: {
  rows: readonly HostUsageRow[];
  checkedAt?: string;
  error?: string;
  staleError?: string;
}) {
  return (
    <div className="@container w-screen max-w-5xl bg-po-bg p-6">
      <section className="flex flex-col gap-3 rounded-lg border border-po-border bg-po-panel p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-po-hi">Host account usage</h2>
            <p className="text-sm text-po-dim">Account-wide quotas for this host</p>
          </div>
          <span className="text-xs text-po-dim">{checkedAt}</span>
        </div>
        {error ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-po-edge-red bg-po-tint-red p-3 text-sm text-po-red"
          >
            <span>{error}</span>
            <Button type="button" variant="outline" className="min-h-11">
              Try again
            </Button>
          </div>
        ) : null}
        {staleError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-po-edge-red bg-po-tint-red p-3 text-sm text-po-red"
          >
            <span>{staleError}</span>
            <Button type="button" variant="outline" className="min-h-11">
              Try again
            </Button>
          </div>
        ) : null}
        {rows.length > 0 ? (
          <div className="grid grid-cols-1 gap-3 @xl:grid-cols-3">
            {rows.map((row) => {
              const hasLimit = row.limit !== undefined;
              const isZeroLimit = row.limit === 0;
              const ratio = hasLimit && !isZeroLimit ? row.used / row.limit! : isZeroLimit && row.used > 0 ? 1 : 0;
              const tone =
                isZeroLimit && row.used === 0
                  ? { bar: 'bg-po-border', badge: 'No quota included', badgeTone: 'neutral' as const }
                  : ratio >= 1
                    ? { bar: 'bg-po-red', badge: 'Limit reached', badgeTone: 'red' as const }
                    : ratio >= 0.8
                      ? { bar: 'bg-po-yellow', badge: 'Near limit', badgeTone: 'yellow' as const }
                      : { bar: 'bg-po-blue', badge: undefined, badgeTone: 'neutral' as const };
              return (
                <div key={row.key} className="flex flex-col gap-2 rounded-md border border-po-border bg-po-bg p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium text-po-hi">{row.label}</span>
                    {tone.badge ? <Badge tone={tone.badgeTone}>{tone.badge}</Badge> : null}
                  </div>
                  <p className="text-sm text-po-hi">
                    {formatUsage(row.used, row.unit)}
                    {hasLimit ? ` of ${formatUsage(row.limit!, row.unit)}` : ''}
                  </p>
                  {hasLimit ? (
                    <div className="h-2 w-full overflow-hidden rounded-full bg-po-panel">
                      <div
                        className={`h-full ${tone.bar}`}
                        style={{ width: `${Math.min(100, Math.round(ratio * 100))}%` }}
                      />
                    </div>
                  ) : null}
                  <p className="text-xs text-po-dim">{row.detail}</p>
                </div>
              );
            })}
          </div>
        ) : null}
      </section>
    </div>
  );
}

export const NearLimit = {
  render: () => (
    <TargetHostUsagePreview
      rows={[
        { key: 'browser', label: 'Remote browser', used: 3060, limit: 3600, unit: 'seconds', detail: 'Today (UTC)' },
        { key: 'artifacts', label: 'Artifacts', used: 18_400_000, unit: 'bytes', detail: 'Stored now' },
      ]}
    />
  ),
};

export const OverLimit = {
  render: () => (
    <TargetHostUsagePreview
      rows={[
        { key: 'browser', label: 'Remote browser', used: 3720, limit: 3600, unit: 'seconds', detail: 'Today (UTC)' },
      ]}
    />
  ),
};

export const ZeroLimitEmpty = {
  render: () => (
    <TargetHostUsagePreview
      rows={[{ key: 'computer', label: 'Container', used: 0, limit: 0, unit: 'seconds', detail: 'Today (UTC)' }]}
    />
  ),
};

export const ZeroLimitExceeded = {
  render: () => (
    <TargetHostUsagePreview
      rows={[{ key: 'computer', label: 'Container', used: 120, limit: 0, unit: 'seconds', detail: 'Today (UTC)' }]}
    />
  ),
};

export const FirstReadError = {
  render: () => <TargetHostUsagePreview rows={[]} error="Host usage could not be loaded." />,
};

export const RefreshStaleError = {
  render: () => (
    <TargetHostUsagePreview
      rows={[
        { key: 'browser', label: 'Remote browser', used: 540, limit: 3600, unit: 'seconds', detail: 'Today (UTC)' },
      ]}
      staleError="Usage refresh failed. Showing usage checked 18:14."
    />
  ),
};
