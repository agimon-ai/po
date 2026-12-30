import { Badge, Button } from '@agimon-ai/po-web-components';

function DashboardTilePreview({
  title,
  hostBadge,
  workspaceBadge,
  tokens,
  issues,
  windowLabel,
  quotaSummary,
  body,
  actionLabel,
  actionVariant = 'outline',
}: {
  title: string;
  hostBadge?: string;
  workspaceBadge?: string;
  tokens?: string;
  issues?: string;
  windowLabel?: string;
  quotaSummary?: string;
  body?: string;
  actionLabel?: string;
  actionVariant?: 'outline' | 'primary';
}) {
  return (
    <article className="flex w-full max-w-sm flex-col gap-3 rounded-lg border border-po-border bg-po-panel p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-semibold text-po-hi">{title}</h3>
        <div className="flex flex-wrap gap-1.5">
          {hostBadge ? <Badge tone="neutral">{hostBadge}</Badge> : null}
          {workspaceBadge ? <Badge tone="neutral">{workspaceBadge}</Badge> : null}
        </div>
      </div>
      {tokens ? (
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="text-2xl font-semibold text-po-hi">{tokens}</span>
          {issues ? <Badge tone="yellow">{issues}</Badge> : null}
        </div>
      ) : null}
      {windowLabel ? <p className="text-xs text-po-dim">{windowLabel}</p> : null}
      {quotaSummary ? <p className="text-xs text-po-dim">{quotaSummary}</p> : null}
      {body ? <p className="text-sm text-po-dim">{body}</p> : null}
      {actionLabel ? (
        <div>
          <Button type="button" variant={actionVariant} className="min-h-11">
            {actionLabel}
          </Button>
        </div>
      ) : null}
    </article>
  );
}

const meta = {
  title: 'Log/MetricsDashboardTile',
  component: DashboardTilePreview,
  tags: ['style-system'],
};
export default meta;

export const HomeWebTile = {
  render: () => (
    <div className="bg-po-bg p-6">
      <DashboardTilePreview
        title="Usage metrics"
        hostBadge="Studio Mac"
        tokens="284.0k tokens"
        issues="4 issues"
        windowLabel="Past day · Report generated 18:14"
        quotaSummary="Remote browser: 9m of 1h · Today (UTC)"
        actionLabel="Open metrics"
      />
    </div>
  ),
};

export const WorkspaceTile = {
  render: () => (
    <div className="bg-po-bg p-6">
      <DashboardTilePreview
        title="Usage metrics"
        workspaceBadge="Host-wide"
        body="Workspace totals are not recorded separately yet. Metrics cover this host."
        actionLabel="Open host metrics"
      />
    </div>
  ),
};

export const UnsupportedSharedHostTile = {
  render: () => (
    <div className="bg-po-bg p-6">
      <DashboardTilePreview
        title="Usage metrics"
        hostBadge="Po Cloud"
        body="Per-organization host metrics are not enabled on shared signed-in hosts."
      />
    </div>
  ),
};

export const OfflineTile = {
  render: () => (
    <div className="bg-po-bg p-6">
      <DashboardTilePreview
        title="Usage metrics"
        hostBadge="Studio Mac"
        body="Host is offline. Connect to this host to load usage metrics."
        actionLabel="Try again"
      />
    </div>
  ),
};
