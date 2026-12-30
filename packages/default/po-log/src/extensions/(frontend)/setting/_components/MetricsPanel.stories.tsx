import { Badge, Button, EmptyState, ServerIcon } from '@agimon-ai/po-web-components';

import type { MetricsDimension, MetricsPeriod, MetricsReport } from '../../../../types/webMetrics';
import { LOG_API_BASE_PATH } from '../../../../types/webMetrics';
import { MetricsPanel } from './MetricsPanel';

// Illustrative fixtures exercise the actual generated-client path without a hub.
// The separate Recorded Snapshot story contains the observed production counters.
const report: MetricsReport = {
  generatedAt: '2026-09-29T00:23:58.946Z',
  startTime: '2026-09-22T00:23:58.904Z',
  endTime: '2026-09-29T00:23:58.946Z',
  dimension: 'model',
  period: 'week',
  bucketUnit: 'day',
  transport: 'http',
  totals: {
    totalTokens: 840000,
    inputTokens: 180000,
    outputTokens: 42000,
    cachedTokens: 490000,
    reasoningTokens: 1000,
    groupCount: 3,
    failedGroups: 1,
    issueCount: 4,
    usageEventCount: 96,
    totalRecords: 2140,
  },
  timeline: [60000, 140000, 20000, 170000, 80000, 120000, 250000].map((totalTokens, i) => ({
    label: `2026-09-${23 + i}`,
    totalTokens,
    inputTokens: Math.round((totalTokens * 3) / 14),
    outputTokens: totalTokens / 20,
  })),
  groups: [
    { key: 'model-alpha', totalTokens: 504000, inputTokens: 108000, outputTokens: 25200, issueCount: 3, failed: true },
    { key: 'model-beta', totalTokens: 252000, inputTokens: 54000, outputTokens: 12600, issueCount: 1, failed: false },
    { key: 'model-gamma', totalTokens: 84000, inputTokens: 18000, outputTokens: 4200, issueCount: 0, failed: false },
  ],
  tools: [
    { name: 'read', calls: 91, p90TotalTokens: 83000 },
    { name: 'bash', calls: 42, p90TotalTokens: 146000 },
    { name: 'edit', calls: 24, p90TotalTokens: 54000 },
  ],
};
const issueReport = {
  totalIssues: 4,
  uniqueIncidents: 1,
  byCategory: { tool_failure: 4 },
  byTool: { bash: 4 },
  byErrorType: { ETIMEDOUT: 4 },
  samples: [
    {
      fingerprint: 'illustrative-timeout',
      occurrenceCount: 4,
      category: 'tool_failure',
      timestamp: report.generatedAt,
      level: 'error',
      message: 'Tool execution timed out',
      detail: 'The build command exceeded its configured timeout.',
      tool: 'bash',
      errorType: 'ETIMEDOUT',
      agentName: null,
      model: null,
      statusCode: null,
    },
  ],
};
const storyRequest = (input: string): Promise<Response> => {
  const url = new URL(input, 'http://story.invalid');
  if (url.pathname.endsWith(`/plugins/${LOG_API_BASE_PATH}/usage`)) return Promise.resolve(Response.json({ rows: [] }));
  if (url.pathname.endsWith(`/plugins/${LOG_API_BASE_PATH}/issues`)) return Promise.resolve(Response.json(issueReport));
  if (!url.pathname.endsWith(`/plugins/${LOG_API_BASE_PATH}/metrics`)) {
    return Promise.resolve(new Response(null, { status: 404 }));
  }
  const dimension = (url.searchParams.get('dimension') ?? 'model') as MetricsDimension;
  const period = (url.searchParams.get('period') ?? 'week') as MetricsPeriod;
  const focus = url.searchParams.get('focus') || undefined;
  const available = report.groups.map((group, index) => ({
    ...group,
    key: dimension === 'model' ? group.key : `${dimension}-${['alpha', 'beta', 'gamma'][index]}`,
  }));
  const groups = focus === undefined ? available : available.filter((group) => group.key === focus);
  const totalTokens = groups.reduce((sum, group) => sum + group.totalTokens, 0);
  const fraction = totalTokens / report.totals.totalTokens;
  const timeline =
    period === 'day'
      ? [
          {
            label: '2026-09-29 09:00',
            totalTokens: Math.round(totalTokens / 2),
            inputTokens: Math.round(90000 * fraction),
            outputTokens: Math.round(21000 * fraction),
          },
          {
            label: '2026-09-29 10:00',
            totalTokens: Math.round(totalTokens / 2),
            inputTokens: Math.round(90000 * fraction),
            outputTokens: Math.round(21000 * fraction),
          },
        ]
      : report.timeline.map((bucket) => ({
          ...bucket,
          totalTokens: Math.round(bucket.totalTokens * fraction),
          inputTokens: Math.round(bucket.inputTokens * fraction),
          outputTokens: Math.round(bucket.outputTokens * fraction),
        }));
  const answer: MetricsReport = {
    ...report,
    dimension,
    period,
    focus,
    groups,
    timeline,
    bucketUnit: period === 'day' ? 'hour' : 'day',
    totals: {
      ...report.totals,
      totalTokens,
      inputTokens: Math.round(180000 * fraction),
      outputTokens: Math.round(42000 * fraction),
      cachedTokens: Math.round(490000 * fraction),
      groupCount: groups.length,
      failedGroups: groups.filter((group) => group.failed).length,
      issueCount: groups.reduce((sum, group) => sum + group.issueCount, 0),
    },
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setTimeout(() => {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(answer)));
        controller.close();
      }, 120);
    },
    cancel() {
      clearTimeout(timer);
    },
  });
  return Promise.resolve(new Response(stream, { headers: { 'content-type': 'application/json' } }));
};
const request = storyRequest;
const meta = { title: 'Log/MetricsPanel', component: MetricsPanel, tags: ['style-system'] };
export default meta;

export const Playground = {
  render: () => (
    <div className="w-screen max-w-5xl bg-po-bg p-6">
      <p className="mb-4 text-sm text-po-dim">Interactive preview · illustrative metrics</p>
      <MetricsPanel request={request} requestWithStepUp={request} />
    </div>
  ),
};
export const Mobile = {
  render: () => (
    <div className="w-screen max-w-sm bg-po-bg p-4">
      <MetricsPanel request={request} requestWithStepUp={request} />
    </div>
  ),
};

function TargetShell({
  hostName,
  provenance,
  dimension = 'Model',
  period = 'Past week',
  refreshing = false,
  refreshError,
  focusBanner,
  quickFilter,
  agentDisabled = false,
  children,
}: {
  hostName: string;
  provenance: string;
  dimension?: string;
  period?: string;
  refreshing?: boolean;
  refreshError?: string;
  focusBanner?: { label: string; value: string };
  quickFilter?: string;
  agentDisabled?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <div className="w-screen max-w-5xl bg-po-bg p-6">
      <div className="@container flex w-full min-w-0 flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-po-dim">
          <span>{provenance}</span>
          <Badge tone="neutral">{hostName}</Badge>
        </div>
        {quickFilter ? (
          <div>
            <Button type="button" variant="outline" className="min-h-11">
              {quickFilter}
            </Button>
          </div>
        ) : null}
        <div className="grid grid-cols-2 gap-3 @xl:flex @xl:flex-wrap @xl:items-center">
          <div className="flex min-h-11 items-center justify-between rounded-md border border-po-border bg-po-panel px-3 text-sm text-po-hi">
            <span>{dimension}</span>
            {agentDisabled ? <span className="text-xs text-po-dim">Agent unavailable</span> : null}
          </div>
          <div className="flex min-h-11 items-center rounded-md border border-po-border bg-po-panel px-3 text-sm text-po-hi">
            {period}
          </div>
          <Button type="button" variant="outline" className="col-span-2 min-h-11 @xl:col-span-1" disabled={refreshing}>
            {refreshing ? 'Refreshing...' : 'Refresh'}
          </Button>
        </div>
        {refreshing ? <p className="text-sm text-po-dim">Updating...</p> : null}
        {refreshError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-po-edge-red bg-po-tint-red p-3 text-sm text-po-red"
          >
            <span>{refreshError}</span>
            <Button type="button" variant="outline" className="min-h-11">
              Retry
            </Button>
          </div>
        ) : null}
        {focusBanner ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-po-border bg-po-panel p-3">
            <p className="text-sm text-po-hi">
              <span className="text-po-dim">{focusBanner.label}: </span>
              <span className="font-mono">{focusBanner.value}</span>
            </p>
            <Button type="button" variant="outline" className="min-h-11">
              Clear focus
            </Button>
          </div>
        ) : null}
        {children}
      </div>
    </div>
  );
}

export const PairedHost = {
  render: () => (
    <TargetShell
      hostName="Studio Mac"
      provenance="Source: LogSink · HTTP · Report generated 18:14"
      quickFilter="Filter to session key: Build fix"
    >
      <div className="grid grid-cols-2 gap-3 @xl:grid-cols-4">
        {[
          { label: 'Total tokens', value: '840.0k' },
          { label: 'Input tokens', value: '180.0k' },
          { label: 'Output tokens', value: '42.0k' },
          { label: 'Recorded issues', value: '4', tone: 'text-po-yellow' },
        ].map((card) => (
          <div key={card.label} className="rounded-lg border border-po-border bg-po-panel p-4">
            <p className="text-xs text-po-dim">{card.label}</p>
            <p
              className={
                card.tone ? 'mt-1 text-2xl font-semibold text-po-yellow' : 'mt-1 text-2xl font-semibold text-po-hi'
              }
            >
              {card.value}
            </p>
          </div>
        ))}
      </div>
    </TargetShell>
  ),
};

export const Refreshing = {
  render: () => (
    <TargetShell hostName="Studio Mac" provenance="Source: LogSink · HTTP · Report generated 18:14" refreshing>
      <div className="rounded-lg border border-po-border bg-po-panel p-4 text-sm text-po-hi">
        Retained report stays readable at normal contrast while updating.
      </div>
    </TargetShell>
  ),
};

export const RefreshError = {
  render: () => (
    <TargetShell
      hostName="Studio Mac"
      provenance="Source: LogSink · HTTP · Report generated 18:14"
      refreshError="Refresh failed. Showing report from 18:14."
    >
      <div className="rounded-lg border border-po-border bg-po-panel p-4 text-sm text-po-hi">
        Retained report stays readable beneath the inline refresh alert.
      </div>
    </TargetShell>
  ),
};

export const EmptyFocusedQuery = {
  render: () => (
    <TargetShell
      hostName="Po Cloud"
      provenance="Source: Host metrics store · Report generated 18:14"
      dimension="Model"
      focusBanner={{ label: 'Requested filter', value: 'rare-model' }}
    >
      <EmptyState
        icon={<ServerIcon />}
        title="Nothing recorded yet"
        description="No recorded usage was found for this period."
      />
    </TargetShell>
  ),
};

export const SignInRequired401 = {
  render: () => (
    <div className="w-screen max-w-3xl bg-po-bg p-6">
      <EmptyState
        icon={<ServerIcon />}
        title="Sign in required"
        description="Your session with this host expired or is no longer signed in. Reconnect or sign in under Settings > Hosts, then try again. Retained metrics were cleared."
        action={{ label: 'Try again', onAction: () => undefined }}
        secondaryAction={{ label: 'Open Hosts', onAction: () => undefined }}
      />
    </div>
  ),
};

export const AccessDenied403 = {
  render: () => (
    <div className="w-screen max-w-3xl bg-po-bg p-6">
      <EmptyState
        icon={<ServerIcon />}
        title="Access denied"
        description="This account does not have permission to view metrics on this host. Retained metrics were cleared."
        action={{ label: 'Try again', onAction: () => undefined }}
      />
    </div>
  ),
};

export const Offline = {
  render: () => (
    <div className="w-screen max-w-3xl bg-po-bg p-6">
      <EmptyState
        icon={<ServerIcon />}
        title="Host is offline"
        description="Connect to this host to load usage metrics."
        action={{ label: 'Retry', onAction: () => undefined }}
      />
    </div>
  ),
};

export const UnsupportedSharedHost = {
  render: () => (
    <div className="w-screen max-w-3xl bg-po-bg p-6">
      <EmptyState
        icon={<ServerIcon />}
        title="Metrics unavailable on this host"
        description="Per-organization host metrics are not enabled on shared signed-in hosts."
      />
    </div>
  ),
};

export const HostStore = {
  render: () => (
    <TargetShell
      hostName="Po Cloud"
      provenance="Source: Host metrics store · Report generated 18:14"
      dimension="Model"
      agentDisabled
    >
      <p className="text-sm text-po-dim">Detailed issue records are not available on this host.</p>
    </TargetShell>
  ),
};

export const AgentDisabled = {
  render: () => (
    <TargetShell
      hostName="Po Cloud"
      provenance="Source: Host metrics store · Agent grouping unavailable on this host"
      dimension="Session"
      agentDisabled
    />
  ),
};
