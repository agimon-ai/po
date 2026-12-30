import { registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/web';
import { renderPlugin } from '@agimon-ai/po-web-dashboard/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { GroupBars } from '../../src/extensions/(frontend)/setting/_components/charts/GroupBars';
import { TimelineChart } from '../../src/extensions/(frontend)/setting/_components/charts/TimelineChart';
import { HostUsage } from '../../src/extensions/(frontend)/setting/_components/HostUsage';
import { IssuesDetail } from '../../src/extensions/(frontend)/setting/_components/IssuesDetail';
import { IssuesSection } from '../../src/extensions/(frontend)/setting/_components/IssuesSection';
import {
  EmptyForReason,
  FocusNotice,
  MetricsAuthNotice,
  MetricsOfflineNotice,
} from '../../src/extensions/(frontend)/setting/_components/MetricsNotice';
import { MetricsPanel } from '../../src/extensions/(frontend)/setting/_components/MetricsPanel';
import { MetricsReportView } from '../../src/extensions/(frontend)/setting/_components/MetricsReportView';
import { ToolMetrics } from '../../src/extensions/(frontend)/setting/_components/ToolMetrics';
import type { IssueSample, MetricsBucket, MetricsGroup, MetricsTool } from '../../src/types/webMetrics';

/**
 * The drawn parts of the page, rendered to static markup.
 *
 * What this catches is a component that throws on a state the page can reach,
 * which the host would swallow into a blank panel. The states worth proving
 * are the degenerate ones: no buckets, one bucket, an all-zero series, and a
 * field an older hub did not send.
 */

vi.mock('@agimon-ai/po-web-security/browser', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-web-security/browser')>()),
  browserTransport: { fetch: vi.fn() },
}));

const REQUEST = () => Promise.resolve(new Response('{}'));

function bucket(label: string, totalTokens: number): MetricsBucket {
  return { label, totalTokens, inputTokens: 0, outputTokens: 0 };
}

function group(key: string, totalTokens: number, issueCount = 0): MetricsGroup {
  return { key, totalTokens, inputTokens: 0, outputTokens: 0, issueCount, failed: issueCount > 0 };
}

const TOOLS: MetricsTool[] = [{ name: 'bash', calls: 929, p90TotalTokens: 90 }];

function sample(overrides: Partial<IssueSample> = {}): IssueSample {
  return {
    fingerprint: 'f1',
    occurrenceCount: 1,
    category: 'log_error',
    timestamp: '2026-09-02T01:05:07.100Z',
    level: 'warn',
    message: 'Failed to connect to pencil',
    detail: 'Failed to connect to pencil',
    tool: null,
    errorType: null,
    agentName: null,
    model: null,
    statusCode: null,
    ...overrides,
  };
}

describe('the metrics panel', () => {
  it('mounts before any report has arrived', () => {
    // First paint happens while the fetch is still in flight, so a panel that
    // needed a report to render would blank the page on every open.
    const rendered = renderPlugin(MetricsPanel, { request: REQUEST, requestWithStepUp: REQUEST });

    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('data-testid="metrics-panel"');
    // The controls are usable before any data lands, so the reader can change
    // dimension or period while the first request is still in flight.
    expect(rendered.html).toContain('data-testid="metrics-refresh"');
    expect(rendered.html).toContain('aria-label="Group metrics by"');
    expect(rendered.html).toContain('aria-label="Metrics period"');
    expect(rendered.includes('Loading recorded metrics')).toBe(true);
  });
});

describe('the timeline chart', () => {
  it('names the bucket unit and points at a shorter period when there is only one', () => {
    const rendered = renderPlugin(TimelineChart, { buckets: [bucket('2026-09-02', 446)], bucketUnit: 'day' });

    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('one day bucket')).toBe(true);
    expect(rendered.includes('pick a shorter period')).toBe(true);
  });

  it('says nothing about the unit when an older hub did not send one', () => {
    const rendered = renderPlugin(TimelineChart, { buckets: [bucket('2026-09-02', 446)] });

    // The bug this pins: interpolating an absent unit printed the literal
    // word 'undefined' into the caption on a real page.
    expect(rendered.includes('undefined')).toBe(false);
    expect(rendered.includes('one bucket')).toBe(true);
  });

  it('renders an all-zero series without dividing by zero', () => {
    const rendered = renderPlugin(TimelineChart, {
      buckets: [bucket('a', 0), bucket('b', 0)],
      bucketUnit: 'hour',
    });

    expect(rendered.error).toBeUndefined();
    expect(rendered.html).not.toContain('NaN');
  });

  it('renders an empty series', () => {
    expect(renderPlugin(TimelineChart, { buckets: [], bucketUnit: 'day' }).error).toBeUndefined();
  });
});

describe('the group bars', () => {
  it('marks a focused row as pressed and shows issue counts', () => {
    const rendered = renderPlugin(GroupBars, {
      groups: [group('sonnet', 300, 4), group('opus', 100)],
      focus: 'sonnet',
      onFocus: () => undefined,
    });

    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('aria-pressed="true"');
    expect(rendered.includes('sonnet')).toBe(true);
    expect(rendered.includes('0 issues')).toBe(true);
  });

  it('renders as plain rows when the caller offers no drill-down', () => {
    const rendered = renderPlugin(GroupBars, { groups: [group('sonnet', 300)] });

    expect(rendered.error).toBeUndefined();
    expect(rendered.html).not.toContain('<button');
  });
});

describe('the issues section', () => {
  it('explains why the detail is behind a click before it is opened', () => {
    const rendered = renderPlugin(IssuesSection, { tools: TOOLS });

    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('Inspect issues')).toBe(true);
    expect(rendered.includes('loaded on demand')).toBe(true);
    expect(rendered.html).toContain('aria-expanded="false"');
  });
});

describe('the report view', () => {
  const report = {
    generatedAt: '2026-09-02T01:00:00.000Z',
    dimension: 'session' as const,
    period: 'week' as const,
    bucketUnit: 'day',
    transport: 'http' as const,
    totals: {
      totalTokens: 446_016_281,
      inputTokens: 4482,
      outputTokens: 1_235_358,
      cachedTokens: 223_689_619,
      reasoningTokens: 210_867,
      groupCount: 4,
      failedGroups: 1,
      issueCount: 69,
    },
    timeline: [bucket('2026-09-02', 446_016_281)],
    groups: [group('id_10851018', 300, 5), group('id_ee555783', 100)],
    tools: TOOLS,
  };

  it('formats report time in the selected Po locale rather than the device default', () => {
    registerLocaleCatalog('zh-CN', { 'log.ui.generatedAt': '报告生成时间 {time}' });
    for (const locale of ['en', 'zh-CN', 'en']) {
      setLocale(locale);
      const rendered = renderPlugin(MetricsReportView, { report, onFocus: () => undefined });
      expect(rendered.error).toBeUndefined();
      expect(rendered.html).toContain(new Date(report.generatedAt).toLocaleString(locale));
      expect(rendered.html).toContain(`title="${report.generatedAt}"`);
    }
  });

  it('draws a whole report without throwing', () => {
    const rendered = renderPlugin(MetricsReportView, { report, onFocus: () => undefined });

    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('446.0M')).toBe(true);
    expect(rendered.includes('69 issues')).toBe(true);
    expect(rendered.includes('1 of 4 sessions failed')).toBe(true);
  });

  it('says the named parts do not sum to the total', () => {
    // The defect this pins: 4.5k in and 1.2M out sat beside 446.0M looking
    // like a breakdown, while being 0.28% of it.
    const rendered = renderPlugin(MetricsReportView, { report, onFocus: () => undefined });

    expect(rendered.includes('cache reads')).toBe(true);
    expect(rendered.includes('may not sum to the total')).toBe(true);
    expect(rendered.includes('A gap is not evidence of cache traffic')).toBe(true);
  });

  it('warns that session keys are hashed and cannot be opened', () => {
    const rendered = renderPlugin(MetricsReportView, { report, onFocus: () => undefined });

    expect(rendered.includes('hashed before export')).toBe(true);
  });

  it('labels the tool token column as a ranking hint, not a measurement', () => {
    const rendered = renderPlugin(MetricsReportView, { report, onFocus: () => undefined });

    expect(rendered.includes('only calls with recorded token attribution')).toBe(true);
    expect(rendered.includes('external MCP calls remain in the logs')).toBe(true);
  });

  it('renders a field an older hub omitted as unknown rather than zero', () => {
    const stale = { ...report, totals: { ...report.totals, cachedTokens: undefined as unknown as number } };

    const rendered = renderPlugin(MetricsReportView, { report: stale, onFocus: () => undefined });

    // '0 cache reads' was on a real page while the hub simply had not sent it.
    expect(rendered.includes('0 cache reads')).toBe(false);
    expect(rendered.includes('Not reported')).toBe(true);
    expect(rendered.html).toMatch(/Cache reads<\/dt><dd[^>]*>Not reported<\/dd>/);
  });
});

describe('the issues detail', () => {
  const view = {
    totalIssues: 69,
    uniqueIncidents: 27,
    byCategory: { log_error: 36, tool_failure: 33 },
    byTool: { bash: 25, edit: 3 },
    byErrorType: { ENOENT: 20 },
    samples: [
      sample({ occurrenceCount: 20, detail: 'spawn /Applications/Pen.app/out/mcp-server ENOENT', errorType: 'ENOENT' }),
      sample({
        fingerprint: 'f2',
        occurrenceCount: 4,
        detail: 'po.tool_result',
        tool: 'bash',
        category: 'tool_failure',
      }),
      sample({
        fingerprint: 'f2',
        occurrenceCount: 4,
        detail: 'po.tool_result',
        tool: 'bash',
        category: 'tool_failure',
      }),
    ],
  };

  it('ranks distinct problems by how often each happened', () => {
    const rendered = renderPlugin(IssuesDetail, { view, tools: TOOLS });

    expect(rendered.error).toBeUndefined();
    // The 20x spawn failure is the thing to fix, so it leads.
    expect(rendered.includes('20')).toBe(true);
    expect(rendered.includes('spawn /Applications/Pen.app/out/mcp-server ENOENT')).toBe(true);
    // Two incidents share a fingerprint and merge into one 8x row.
    expect(rendered.includes('2 problems from 3 of 27 incidents returned · 69 occurrences')).toBe(true);
  });

  it('shows token samples as context rather than a tool failure denominator', () => {
    const rendered = renderPlugin(IssuesDetail, { view, tools: TOOLS });

    expect(rendered.includes('929 token samples')).toBe(true);
    expect(rendered.includes('of 929 calls')).toBe(false);
  });

  it('admits when a failing tool has no token samples', () => {
    // The two reports scan on their own limits, so a tool can appear in the
    // issues report and not in the ranked tool rows.
    const rendered = renderPlugin(IssuesDetail, { view, tools: [] });

    expect(rendered.includes('no token samples')).toBe(true);
  });

  it('lists the category breakdown beside the ranked problems', () => {
    const rendered = renderPlugin(IssuesDetail, { view, tools: TOOLS });

    expect(rendered.includes('tool_failure')).toBe(true);
    expect(rendered.includes('ENOENT')).toBe(true);
  });
});

describe('the page notices', () => {
  it('names each reason the page has nothing to draw', () => {
    const cases = [
      ['no-sink', 'No log sink'],
      ['no-data', 'Nothing recorded yet'],
      ['no-api', 'Metrics not installed'],
      ['query-error', 'Metrics could not be loaded'],
    ] as const;

    for (const [reason, title] of cases) {
      const rendered = renderPlugin(EmptyForReason, { response: { unavailable: reason, detail: 'why' } });
      expect(rendered.error).toBeUndefined();
      expect(rendered.includes(title)).toBe(true);
      expect(rendered.includes('why')).toBe(true);
    }
  });

  it('offers Retry only when the query itself failed', () => {
    const onRetry = () => undefined;
    const failed = renderPlugin(EmptyForReason, {
      response: { unavailable: 'query-error', detail: 'why' },
      onRetry,
    });
    expect(failed.html.includes('role="alert"')).toBe(true);
    expect(failed.html.includes('data-testid="metrics-retry"')).toBe(true);

    const empty = renderPlugin(EmptyForReason, { response: { unavailable: 'no-data', detail: 'why' }, onRetry });
    expect(empty.html.includes('role="alert"')).toBe(false);
    expect(empty.html.includes('metrics-retry')).toBe(false);
  });

  it('says nothing when the reader narrowed nothing', () => {
    const rendered = renderPlugin(FocusNotice, {
      requested: '',
      applied: undefined,
      dimension: 'model',
      onClear: () => undefined,
    });

    expect(rendered.html).toBe('');
  });

  it('confirms a narrowing the sink echoed back', () => {
    const rendered = renderPlugin(FocusNotice, {
      requested: 'claude-opus-5',
      applied: 'claude-opus-5',
      dimension: 'model',
      onClear: () => undefined,
    });

    expect(rendered.includes('Narrowed to claude-opus-5')).toBe(true);
  });

  it('refuses to claim a narrowing the sink ignored', () => {
    // Trusting the request instead of the echo would label the whole machine's
    // usage as one model's, which is the worst failure this page can have.
    const rendered = renderPlugin(FocusNotice, {
      requested: 'claude-opus-5',
      applied: undefined,
      dimension: 'model',
      onClear: () => undefined,
    });

    expect(rendered.includes('does not support narrowing by model')).toBe(true);
    expect(rendered.includes('still everything')).toBe(true);
    expect(rendered.includes('narrowed to')).toBe(false);
  });
});

afterEach(resetLocaleForTests);
it('translates metrics empty and query fallback details, never raw query errors', () => {
  registerLocaleCatalog('zh-CN', {
    'log.ui.noRecordedUsage': '此时间段内没有已记录的用量。',
    'log.error.metricsQuery': '指标查询失败。',
  });
  for (const locale of ['en', 'zh-CN', 'en']) {
    setLocale(locale);
    const empty = renderPlugin(EmptyForReason, {
      response: { unavailable: 'no-data', detail: 'No recorded usage was found for this period.' },
    });
    expect(empty.html).toContain(
      locale === 'zh-CN' ? '此时间段内没有已记录的用量。' : 'No recorded usage was found for this period.',
    );
    const failed = renderPlugin(EmptyForReason, {
      response: { unavailable: 'query-error', detail: 'The metrics query failed.' },
    });
    expect(failed.html).toContain(locale === 'zh-CN' ? '指标查询失败。' : 'The metrics query failed.');
    const raw = renderPlugin(EmptyForReason, {
      response: { unavailable: 'query-error', detail: 'raw provider /a/b 123' },
    });
    expect(raw.html).toContain('raw provider /a/b 123');
  }
});

describe('HostUsage states and quota bands', () => {
  it('renders normal, near-limit, limit-reached, zero-limit, and unmetered quota rows with UTC clock', () => {
    const rendered = renderPlugin(HostUsage, {
      rows: [
        { key: 'a', label: 'Browser', used: 100, limit: 600, unit: 'seconds', detail: 'Today (UTC)' },
        { key: 'b', label: 'Searches', used: 85, limit: 100, unit: 'bytes', detail: 'Today (UTC)' },
        { key: 'c', label: 'Compute', used: 100, limit: 100, unit: 'seconds', detail: 'Today (UTC)' },
        { key: 'd', label: 'Disabled', used: 0, limit: 0, unit: 'bytes', detail: 'Today (UTC)' },
        { key: 'e', label: 'OverZero', used: 2, limit: 0, unit: 'bytes', detail: 'Today (UTC)' },
        { key: 'f', label: 'Unlimited', used: 42, unit: 'bytes', detail: 'Today (UTC)' },
      ],
      slice: {
        status: 'ready',
        rows: [],
        loadedOnce: true,
        fetchedAt: '2026-09-29T00:05:00.000Z',
      },
      onRetry: () => undefined,
    });
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('Near limit');
    expect(rendered.html).toContain('Limit reached');
    expect(rendered.html).toContain('No quota included');
    expect(rendered.html).toContain('Usage checked');
  });

  it('renders first-read error with retry and stale-refresh banner', () => {
    const firstErr = renderPlugin(HostUsage, {
      rows: [],
      slice: { status: 'error', rows: [], loadedOnce: false, error: 'Quota backend down.' },
      onRetry: () => undefined,
    });
    expect(firstErr.html).toContain('Quota backend down.');
    expect(firstErr.html).toContain('host-usage-error');

    const staleErr = renderPlugin(HostUsage, {
      rows: [{ key: 'a', label: 'Browser', used: 10, limit: 60, unit: 'seconds', detail: 'Today (UTC)' }],
      slice: { status: 'error', rows: [], loadedOnce: true, error: 'Stale quota read.' },
      onRetry: () => undefined,
    });
    expect(staleErr.html).toContain('Stale quota read.');
    expect(staleErr.html).toContain('Browser');

    const empty = renderPlugin(HostUsage, { rows: [] });
    expect(empty.html).toBe('');
  });
});

describe('IssuesSection controlled slices', () => {
  it('renders unsupported, loading, stale ready, empty, and error states cleanly', () => {
    const onLoad = () => undefined;
    const onHide = () => undefined;

    const unsupported = renderPlugin(IssuesSection, {
      tools: TOOLS,
      canInspect: false,
      count: 3,
      slice: { windowKey: '24h', open: false, status: 'idle', stale: false },
      onLoad,
      onHide,
    });
    expect(unsupported.error).toBeUndefined();
    expect(unsupported.html).toContain('not available');

    const loading = renderPlugin(IssuesSection, {
      tools: TOOLS,
      canInspect: true,
      count: 3,
      broaderScope: true,
      slice: { windowKey: '24h', open: true, status: 'loading', stale: false },
      onLoad,
      onHide,
    });
    expect(loading.html).toContain('Reading recorded incidents...');

    const staleReady = renderPlugin(IssuesSection, {
      tools: TOOLS,
      canInspect: true,
      count: 2,
      slice: {
        windowKey: '24h',
        open: true,
        status: 'ready',
        stale: true,
        fetchedAt: '2026-09-29T00:05:00.000Z',
        view: {
          totalIssues: 2,
          uniqueIncidents: 1,
          byCategory: { tool_failure: 2 },
          byTool: { bash: 2 },
          byErrorType: { ETIMEDOUT: 2 },
          samples: [sample({ tool: 'bash', errorType: 'ETIMEDOUT', occurrenceCount: 2 })],
          scanned: 10,
          matchingLogs: 20,
          truncated: true,
          coveragePercent: 50,
        },
      },
      onLoad,
      onHide,
    });
    expect(staleReady.html).toContain('ETIMEDOUT');
    expect(staleReady.html).toContain('Reload');

    const err = renderPlugin(IssuesSection, {
      tools: TOOLS,
      canInspect: true,
      slice: { windowKey: '24h', open: true, status: 'error', stale: false, error: 'Issues timed out.' },
      onLoad,
      onHide,
    });
    expect(err.html).toContain('Issues timed out.');
  });
});

describe('MetricsNotice auth, offline, and unavailable states', () => {
  it('renders auth, offline, and all unavailable reason banners cleanly', () => {
    const unauth = renderPlugin(MetricsAuthNotice, {
      authError: 'unauthorized',
      onRetry: () => undefined,
      openSettings: () => undefined,
    });
    expect(unauth.html).toContain('Sign in');

    const forbidden = renderPlugin(MetricsAuthNotice, {
      authError: 'forbidden',
      onRetry: () => undefined,
    });
    expect(forbidden.html).toContain('permission');

    const offline = renderPlugin(MetricsOfflineNotice, { onRetry: () => undefined });
    expect(offline.html).toContain('metrics-retry');

    for (const unavailable of ['no-api', 'unsupported', 'unsupported-scope', 'unsupported-dimension'] as const) {
      const rendered = renderPlugin(EmptyForReason, {
        response: { unavailable, detail: 'Detail text.' },
        onRetry: () => undefined,
      });
      expect(rendered.error).toBeUndefined();
    }
  });
});

describe('GroupBars session keys and ToolMetrics pagination', () => {
  it('renders session key match, collision, and unmatched labels with pagination caption', () => {
    const sessionIndex = new Map([
      [
        'id_match',
        { kind: 'match' as const, key: 'id_match', session: { id: 's1', name: 'Build check', workspace: 'po' } },
      ],
      ['id_collide', { kind: 'collision' as const, key: 'id_collide', count: 2 }],
    ]);
    const rendered = renderPlugin(GroupBars, {
      groups: [group('id_match', 500, 1), group('id_collide', 300), group('id_other', 100), group('unknown', 50)],
      dimension: 'session',
      totalTokens: 950,
      totalCount: 12,
      sessionKeyIndex: sessionIndex,
      onFocus: () => undefined,
    });
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('Build check');
    expect(rendered.html).toContain('Key match');
    expect(rendered.html).toContain('Multiple live sessions match this key');
    expect(rendered.html).toContain('Ended or other session');
  });

  it('renders ToolMetrics with failure counts and hasMore indicator', () => {
    const rendered = renderPlugin(ToolMetrics, {
      tools: [
        { name: 'bash', calls: 12, p90TotalTokens: 1200 },
        { name: 'read', calls: 5, p90TotalTokens: 0 },
      ],
      toolsHasMore: true,
    });
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('more recorded');
    expect(rendered.html).toContain('bash');

    const emptyTools = renderPlugin(ToolMetrics, { tools: [] });
    expect(emptyTools.error).toBeUndefined();

    const truncatedTimeline = renderPlugin(TimelineChart, {
      buckets: [bucket('2026-09-01', 100), bucket('2026-09-02', 400)],
      bucketUnit: 'day',
      timelineHasMore: true,
    });
    expect(truncatedTimeline.html).toContain('timeline limit');

    const reportView = renderPlugin(MetricsReportView, {
      report: {
        generatedAt: '2026-09-29T00:00:00.000Z',
        startTime: '2026-09-22T00:00:00.000Z',
        endTime: '2026-09-29T00:00:00.000Z',
        dimension: 'session',
        period: 'week',
        bucketUnit: 'day',
        source: 'host-store',
        issuesAvailable: false,
        pagination: { groupsHasMore: true, toolsHasMore: true, timelineHasMore: true },
        totals: {
          totalTokens: 1000,
          inputTokens: 600,
          outputTokens: 400,
          cachedTokens: 100,
          reasoningTokens: 50,
          groupCount: 1,
          failedGroups: 0,
          issueCount: 2,
          usageEventCount: 5,
          totalRecords: 10,
        },
        timeline: [bucket('2026-09-29', 1000)],
        groups: [group('id_match', 1000, 2)],
        tools: TOOLS,
      },
      onFocus: () => undefined,
    });
    expect(reportView.error).toBeUndefined();
    expect(reportView.html).toContain('id_match');
    expect(reportView.html).toContain('more recorded');
  });
});
