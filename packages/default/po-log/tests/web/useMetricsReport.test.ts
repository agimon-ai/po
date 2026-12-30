// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  HostUsageResult,
  MetricsApi,
  MetricsResult,
} from '../../src/extensions/(frontend)/setting/_lib/metricsApi';
import {
  useMetricsReport,
  type UseMetricsReportOptions,
  type UseMetricsReportResult,
} from '../../src/extensions/(frontend)/setting/_lib/useMetricsReport';
import type { HostUsageRow, MetricsReport } from '../../src/types/webMetrics';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SAMPLE_REPORT: MetricsReport = {
  generatedAt: '2026-12-15T00:00:00.000Z',
  startTime: '2026-12-08T00:00:00.000Z',
  endTime: '2026-12-15T00:00:00.000Z',
  dimension: 'model',
  period: 'week',
  bucketUnit: 'day',
  source: 'log-sink',
  transport: 'http',
  dimensions: ['session', 'agent', 'model', 'provider'],
  issuesAvailable: true,
  totals: {
    totalTokens: 1200,
    inputTokens: 800,
    outputTokens: 400,
    groupCount: 1,
    failedGroups: 0,
    issueCount: 0,
  },
  timeline: [{ label: '2026-12-15', totalTokens: 1200, inputTokens: 800, outputTokens: 400 }],
  groups: [
    { key: 'gemini-3-pro', totalTokens: 1200, inputTokens: 800, outputTokens: 400, issueCount: 0, failed: false },
  ],
  tools: [],
};

const SAMPLE_USAGE_ROWS: readonly HostUsageRow[] = [
  {
    key: 'browser',
    label: 'Remote browser',
    used: 42,
    limit: 3600,
    unit: 'seconds',
    detail: 'Today',
  },
];

interface ControlledApi {
  readonly api: MetricsApi;
  readonly reportCalls: Array<{
    readonly deferred: Deferred<MetricsResult>;
    readonly signal: AbortSignal | undefined;
  }>;
  readonly usageCalls: Array<{
    readonly deferred: Deferred<HostUsageResult>;
    readonly signal: AbortSignal | undefined;
  }>;
}

function createControlledApi(): ControlledApi {
  const reportCalls: ControlledApi['reportCalls'] = [];
  const usageCalls: ControlledApi['usageCalls'] = [];

  const api: MetricsApi = {
    fetchMetrics: vi.fn((_dimension, _period, _focus, signal) => {
      const deferred = createDeferred<MetricsResult>();
      reportCalls.push({ deferred, signal });
      return deferred.promise;
    }),
    fetchHostUsage: vi.fn((signal) => {
      const deferred = createDeferred<HostUsageResult>();
      usageCalls.push({ deferred, signal });
      return deferred.promise;
    }),
    fetchIssues: vi.fn(async () => ({
      error: 'not used in test',
      errorCode: 'offline' as const,
    })),
  };

  return { api, reportCalls, usageCalls };
}

interface MountedHook {
  readonly latest: () => UseMetricsReportResult;
  readonly unmount: () => Promise<void>;
}

const activeRoots: Root[] = [];

async function mountMetricsHook(options: UseMetricsReportOptions): Promise<MountedHook> {
  let current!: UseMetricsReportResult;

  function Harness(props: { readonly hookOptions: UseMetricsReportOptions }) {
    current = useMetricsReport(props.hookOptions);
    return createElement('div', null, current.state.report.status);
  }

  const container = document.createElement('div');
  const root = createRoot(container);
  activeRoots.push(root);

  await act(async () => {
    root.render(createElement(Harness, { hookOptions: options }));
  });

  return {
    latest: () => current,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      const index = activeRoots.indexOf(root);
      if (index !== -1) activeRoots.splice(index, 1);
    },
  };
}

afterEach(async () => {
  while (activeRoots.length > 0) {
    const root = activeRoots.pop();
    if (root !== undefined) {
      await act(async () => {
        root.unmount();
      });
    }
  }
});

describe('useMetricsReport', () => {
  it('reaches ready without cancelling or restarting when usage resolves before report (default clock)', async () => {
    const { api, reportCalls, usageCalls } = createControlledApi();
    const mounted = await mountMetricsHook({ transportKey: 'host-local', api });

    expect(reportCalls).toHaveLength(1);
    expect(usageCalls).toHaveLength(1);
    expect(mounted.latest().state.report.status).toBe('loading');
    expect(mounted.latest().state.usage.status).toBe('loading');

    await act(async () => {
      usageCalls[0].deferred.resolve({ rows: SAMPLE_USAGE_ROWS });
      await Promise.resolve();
    });

    expect(mounted.latest().state.usage.status).toBe('ready');
    expect(reportCalls).toHaveLength(1);
    expect(usageCalls).toHaveLength(1);
    expect(reportCalls[0].signal?.aborted).toBe(false);

    await act(async () => {
      reportCalls[0].deferred.resolve({ report: SAMPLE_REPORT });
      await Promise.resolve();
    });

    expect(mounted.latest().state.report.status).toBe('ready');
    expect(mounted.latest().state.report.lastGood).toEqual(SAMPLE_REPORT);
    expect(mounted.latest().state.usage.status).toBe('ready');
    expect(reportCalls).toHaveLength(1);
    expect(usageCalls).toHaveLength(1);

    await mounted.unmount();
  });

  it('reaches ready without cancelling or restarting when report resolves before usage (default clock)', async () => {
    const { api, reportCalls, usageCalls } = createControlledApi();
    const mounted = await mountMetricsHook({ transportKey: 'host-local', api });

    expect(reportCalls).toHaveLength(1);
    expect(usageCalls).toHaveLength(1);

    await act(async () => {
      reportCalls[0].deferred.resolve({ report: SAMPLE_REPORT });
      await Promise.resolve();
    });

    expect(mounted.latest().state.report.status).toBe('ready');
    expect(reportCalls).toHaveLength(1);
    expect(usageCalls).toHaveLength(1);
    expect(usageCalls[0].signal?.aborted).toBe(false);

    await act(async () => {
      usageCalls[0].deferred.resolve({ rows: SAMPLE_USAGE_ROWS });
      await Promise.resolve();
    });

    expect(mounted.latest().state.report.status).toBe('ready');
    expect(mounted.latest().state.usage.status).toBe('ready');
    expect(mounted.latest().state.usage.rows).toEqual(SAMPLE_USAGE_ROWS);
    expect(reportCalls).toHaveLength(1);
    expect(usageCalls).toHaveLength(1);

    await mounted.unmount();
  });

  it('starts one new request per endpoint on refresh and preserves an injected clock', async () => {
    const { api, reportCalls, usageCalls } = createControlledApi();
    let tick = 0;
    const timestamps = [
      '2026-12-15T10:00:00.000Z',
      '2026-12-15T10:00:01.000Z',
      '2026-12-15T10:05:00.000Z',
      '2026-12-15T10:05:01.000Z',
    ];
    const now = vi.fn(() => timestamps[tick++] ?? '2026-12-15T10:59:59.000Z');

    const mounted = await mountMetricsHook({ transportKey: 'host-local', api, now });

    await act(async () => {
      usageCalls[0].deferred.resolve({ rows: SAMPLE_USAGE_ROWS });
      reportCalls[0].deferred.resolve({ report: SAMPLE_REPORT });
      await Promise.resolve();
    });

    expect(mounted.latest().state.report.status).toBe('ready');
    expect(mounted.latest().state.usage.status).toBe('ready');
    expect(now).toHaveBeenCalledTimes(2);
    expect(mounted.latest().state.usage.fetchedAt).toBe(timestamps[0]);
    expect(mounted.latest().state.report.fetchedAt).toBe(timestamps[1]);

    await act(async () => {
      mounted.latest().refresh();
    });

    expect(reportCalls).toHaveLength(2);
    expect(usageCalls).toHaveLength(2);
    expect(reportCalls[1].signal?.aborted).toBe(false);
    expect(usageCalls[1].signal?.aborted).toBe(false);

    await act(async () => {
      usageCalls[1].deferred.resolve({ rows: SAMPLE_USAGE_ROWS });
      reportCalls[1].deferred.resolve({ report: SAMPLE_REPORT });
      await Promise.resolve();
    });

    expect(mounted.latest().state.report.status).toBe('ready');
    expect(mounted.latest().state.usage.status).toBe('ready');
    expect(mounted.latest().state.usage.fetchedAt).toBe(timestamps[2]);
    expect(mounted.latest().state.report.fetchedAt).toBe(timestamps[3]);
    expect(reportCalls).toHaveLength(2);
    expect(usageCalls).toHaveLength(2);

    await mounted.unmount();
  });

  it('cancels outstanding requests on unmount', async () => {
    const { api, reportCalls, usageCalls } = createControlledApi();
    const mounted = await mountMetricsHook({ transportKey: 'host-local', api });

    expect(reportCalls).toHaveLength(1);
    expect(usageCalls).toHaveLength(1);
    expect(reportCalls[0].signal?.aborted).toBe(false);
    expect(usageCalls[0].signal?.aborted).toBe(false);

    await mounted.unmount();

    expect(reportCalls[0].signal?.aborted).toBe(true);
    expect(usageCalls[0].signal?.aborted).toBe(true);
  });
});
