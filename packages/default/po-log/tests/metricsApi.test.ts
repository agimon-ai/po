import { createApiClient } from '@agimon-ai/po-core/web';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { canInspectIssues } from '../src/extensions/(frontend)/setting/_lib/issuesCapability';
import { createMetricsApi } from '../src/extensions/(frontend)/setting/_lib/metricsApi';
import {
  parseHostUsageResponse,
  parseIssuesResponse,
  parseMetricsResponse,
} from '../src/extensions/(frontend)/setting/_lib/metricsValidation';
import type { IssuesView, MetricsReport } from '../src/types/webMetrics';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const VALID_REPORT: MetricsReport = {
  generatedAt: '2026-09-29T00:23:58.946Z',
  startTime: '2026-09-22T00:23:58.904Z',
  endTime: '2026-09-29T00:23:58.946Z',
  dimension: 'model',
  period: 'week',
  bucketUnit: 'day',
  transport: 'http',
  source: 'log-sink',
  dimensions: ['session', 'agent', 'model', 'provider'],
  issuesAvailable: true,
  pagination: { groupsHasMore: false, toolsHasMore: true, timelineHasMore: false },
  totals: {
    totalTokens: 1000,
    inputTokens: 600,
    outputTokens: 400,
    cachedTokens: 200,
    reasoningTokens: 50,
    groupCount: 1,
    failedGroups: 0,
    issueCount: 2,
    usageEventCount: 5,
    totalRecords: 12,
  },
  timeline: [{ label: '2026-09-29', totalTokens: 1000, inputTokens: 600, outputTokens: 400 }],
  groups: [{ key: 'claude', totalTokens: 1000, inputTokens: 600, outputTokens: 400, issueCount: 2, failed: false }],
  tools: [{ name: 'bash', calls: 4, p90TotalTokens: 500 }],
};

const VALID_ISSUES: IssuesView = {
  totalIssues: 4,
  uniqueIncidents: 1,
  byCategory: { tool_failure: 4 },
  byTool: { bash: 4 },
  byErrorType: { ETIMEDOUT: 4 },
  samples: [
    {
      fingerprint: 'fp-1',
      occurrenceCount: 4,
      category: 'tool_failure',
      timestamp: '2026-09-29T00:23:58.946Z',
      level: 'error',
      message: 'Tool timed out',
      detail: 'bash exceeded timeout',
      tool: 'bash',
      errorType: 'ETIMEDOUT',
      agentName: null,
      model: null,
      statusCode: null,
    },
  ],
  scanned: 100,
  matchingLogs: 120,
  truncated: true,
  coveragePercent: 83.33,
};

describe('createMetricsApi transport isolation and error classification', () => {
  const hostAFetch = vi.fn();
  const hostBFetch = vi.fn();

  beforeEach(() => {
    hostAFetch.mockReset();
    hostBFetch.mockReset();
  });

  it('binds strictly to the injected host request and never leaks across paired hosts', async () => {
    hostAFetch.mockResolvedValue(jsonResponse({ ...VALID_REPORT, focus: undefined }));
    hostBFetch.mockResolvedValue(jsonResponse({ ...VALID_REPORT, groups: [] }));

    const apiA = createMetricsApi({ request: hostAFetch, createApiClient });
    const apiB = createMetricsApi({ request: hostBFetch, createApiClient });

    const [resA, resB] = await Promise.all([apiA.fetchMetrics('model', 'week'), apiB.fetchMetrics('model', 'week')]);

    expect(hostAFetch).toHaveBeenCalledTimes(1);
    expect(hostBFetch).toHaveBeenCalledTimes(1);
    expect(String(hostAFetch.mock.calls[0]?.[0])).toContain('/api/plugins/log/metrics');
    expect('report' in resA && !('unavailable' in resA.report) ? resA.report.groups : undefined).toHaveLength(1);
    expect('report' in resB && !('unavailable' in resB.report) ? resB.report.groups : undefined).toHaveLength(0);
  });

  it('passes dimension, period, and focus query params and omits blank focus', async () => {
    hostAFetch.mockResolvedValue(jsonResponse(VALID_REPORT));
    const api = createMetricsApi({ request: hostAFetch, createApiClient });

    await api.fetchMetrics('session', 'day', 'id_abc12345');
    const url1 = String(hostAFetch.mock.calls[0]?.[0]);
    expect(url1).toContain('dimension=session');
    expect(url1).toContain('period=day');
    expect(url1).toContain('focus=id_abc12345');

    await api.fetchMetrics('model', 'week', '');
    const url2 = String(hostAFetch.mock.calls[1]?.[0]);
    expect(url2).not.toContain('focus=');
  });

  it('separates 401, 403, offline, aborted, no-api, invalid-response, and status errors', async () => {
    const api = createMetricsApi({ request: hostAFetch, createApiClient });

    hostAFetch.mockResolvedValueOnce(jsonResponse({ error: 'expired' }, 401));
    expect(await api.fetchMetrics('model', 'week')).toMatchObject({ errorCode: 'unauthorized', status: 401 });

    hostAFetch.mockResolvedValueOnce(jsonResponse({ error: 'denied' }, 403));
    expect(await api.fetchMetrics('model', 'week')).toMatchObject({ errorCode: 'forbidden', status: 403 });

    hostAFetch.mockRejectedValueOnce(new TypeError('network down'));
    expect(await api.fetchMetrics('model', 'week')).toMatchObject({ errorCode: 'offline', status: 0 });

    const controller = new AbortController();
    controller.abort();
    hostAFetch.mockRejectedValueOnce(new DOMException('aborted', 'AbortError'));
    expect(await api.fetchMetrics('model', 'week', undefined, controller.signal)).toMatchObject({
      errorCode: 'aborted',
      error: '',
    });

    hostAFetch.mockResolvedValueOnce(new Response('<!doctype html>', { status: 200 }));
    expect(await api.fetchMetrics('model', 'week')).toEqual({
      report: expect.objectContaining({ unavailable: 'no-api' }),
    });

    hostAFetch.mockResolvedValueOnce(jsonResponse({ generatedAt: 'not-a-date', groups: [], timeline: [], tools: [] }));
    expect(await api.fetchMetrics('model', 'week')).toMatchObject({ errorCode: 'invalid-response' });

    hostAFetch.mockResolvedValueOnce(new Response('bad gateway', { status: 502 }));
    expect(await api.fetchMetrics('model', 'week')).toMatchObject({
      errorCode: 'status',
      status: 502,
      error: 'The hub answered 502.',
    });
  });

  it('preserves absent optional legacy fields while rejecting malformed values', async () => {
    const api = createMetricsApi({ request: hostAFetch, createApiClient });
    const legacy = {
      generatedAt: '2026-09-29T00:23:58.946Z',
      endTime: '2026-09-29T00:23:58.946Z',
      dimension: 'model',
      period: 'week',
      bucketUnit: 'day',
      totals: {
        totalTokens: 10,
        inputTokens: 6,
        outputTokens: 4,
        groupCount: 0,
        failedGroups: 0,
        issueCount: 0,
      },
      timeline: [],
      groups: [],
      tools: [],
    };
    hostAFetch.mockResolvedValueOnce(jsonResponse(legacy));
    const res = await api.fetchMetrics('model', 'week');
    expect('report' in res && !('unavailable' in res.report)).toBe(true);
    if ('report' in res && !('unavailable' in res.report)) {
      expect(res.report.startTime).toBeUndefined();
      expect(res.report.totals.cachedTokens).toBeUndefined();
      expect(res.report.totals.reasoningTokens).toBeUndefined();
      expect(res.report.totals.usageEventCount).toBeUndefined();
      expect(res.report.totals.totalRecords).toBeUndefined();
    }
  });

  it('forwards issues window and validates scan-coverage consistency', async () => {
    const api = createMetricsApi({ request: hostAFetch, createApiClient });
    hostAFetch.mockResolvedValueOnce(jsonResponse(VALID_ISSUES));

    const res = await api.fetchIssues('id_abc', undefined, {
      startTime: '2026-09-22T00:23:58.904Z',
      endTime: '2026-09-29T00:23:58.946Z',
    });
    const url = new URL(String(hostAFetch.mock.calls[0]?.[0]), 'http://hub');
    expect(url.searchParams.get('focus')).toBe('id_abc');
    expect(url.searchParams.get('startTime')).toBe('2026-09-22T00:23:58.904Z');
    expect(url.searchParams.get('endTime')).toBe('2026-09-29T00:23:58.946Z');
    expect(res).toEqual({ issues: VALID_ISSUES });

    hostAFetch.mockResolvedValueOnce(jsonResponse({ ...VALID_ISSUES, scanned: 200, matchingLogs: 100 }));
    expect(await api.fetchIssues()).toMatchObject({ errorCode: 'invalid-response' });
  });

  it('returns typed rows or errors from fetchHostUsage', async () => {
    const api = createMetricsApi({ request: hostAFetch, createApiClient });
    hostAFetch.mockResolvedValueOnce(
      jsonResponse({
        rows: [
          { key: 'browser', label: 'Remote browser', used: 120, limit: 600, unit: 'seconds', detail: 'Today (UTC)' },
        ],
      }),
    );
    expect(await api.fetchHostUsage()).toEqual({
      rows: [
        { key: 'browser', label: 'Remote browser', used: 120, limit: 600, unit: 'seconds', detail: 'Today (UTC)' },
      ],
    });

    hostAFetch.mockResolvedValueOnce(jsonResponse({ error: 'quota backend down' }, 502));
    expect(await api.fetchHostUsage()).toMatchObject({ errorCode: 'status', status: 502 });
  });
});

describe('canInspectIssues capability matrix', () => {
  it('honors explicit issuesAvailable and forbids unavailable reports', () => {
    expect(canInspectIssues(undefined)).toBe(false);
    expect(canInspectIssues({ unavailable: 'no-data', detail: 'empty' })).toBe(false);
    expect(canInspectIssues({ ...VALID_REPORT, issuesAvailable: true })).toBe(true);
    expect(canInspectIssues({ ...VALID_REPORT, issuesAvailable: false })).toBe(false);
  });

  it('handles flagless older hubs: worker allowed, http requires local-reader evidence, host-store denied', () => {
    const { issuesAvailable: _omit, ...flagless } = VALID_REPORT;
    expect(canInspectIssues({ ...flagless, transport: 'worker' })).toBe(true);
    expect(canInspectIssues({ ...flagless, transport: 'http' })).toBe(false);
    expect(canInspectIssues({ ...flagless, transport: 'http' }, { hasLocalIssuesReader: false })).toBe(false);
    expect(canInspectIssues({ ...flagless, transport: 'http' }, { hasLocalIssuesReader: true })).toBe(true);
    expect(canInspectIssues({ ...flagless, transport: undefined })).toBe(false);
    expect(canInspectIssues({ ...flagless, source: 'host-store', transport: undefined })).toBe(false);
  });
});

describe('metricsValidation fail-closed parsers', () => {
  it('rejects malformed metrics reports across totals, timeline, groups, tools, and pagination', () => {
    expect(parseMetricsResponse(null)).toBeUndefined();
    expect(parseMetricsResponse({ unavailable: 'bogus', detail: 'x' })).toBeUndefined();
    expect(parseMetricsResponse({ unavailable: 'no-data', detail: 'ok', dimensions: ['bogus'] })).toBeUndefined();
    expect(parseMetricsResponse({ ...VALID_REPORT, dimension: 'bad' })).toBeUndefined();
    expect(parseMetricsResponse({ ...VALID_REPORT, period: 'bad' })).toBeUndefined();
    expect(parseMetricsResponse({ ...VALID_REPORT, bucketUnit: 123 })).toBeUndefined();
    expect(parseMetricsResponse({ ...VALID_REPORT, startTime: '2026-10-01T00:00:00Z' })).toBeUndefined();
    expect(
      parseMetricsResponse({ ...VALID_REPORT, totals: { ...VALID_REPORT.totals, totalTokens: -1 } }),
    ).toBeUndefined();
    expect(
      parseMetricsResponse({ ...VALID_REPORT, totals: { ...VALID_REPORT.totals, cachedTokens: -1 } }),
    ).toBeUndefined();
    expect(parseMetricsResponse({ ...VALID_REPORT, timeline: [{ label: 1 }] })).toBeUndefined();
    expect(parseMetricsResponse({ ...VALID_REPORT, groups: [{ key: 'a', totalTokens: -1 }] })).toBeUndefined();
    expect(parseMetricsResponse({ ...VALID_REPORT, tools: [{ name: 'bash', calls: -1 }] })).toBeUndefined();
    expect(parseMetricsResponse({ ...VALID_REPORT, pagination: { groupsHasMore: 'yes' } })).toBeUndefined();
    expect(parseMetricsResponse({ ...VALID_REPORT, source: 'unknown' })).toBeUndefined();
    expect(parseMetricsResponse({ ...VALID_REPORT, transport: 'unknown' })).toBeUndefined();
    expect(parseMetricsResponse({ ...VALID_REPORT, issuesAvailable: 'yes' })).toBeUndefined();
  });

  it('rejects malformed issues and host usage payloads', () => {
    expect(parseIssuesResponse(null)).toBeUndefined();
    expect(parseIssuesResponse({ unavailable: 'bogus', detail: 'x' })).toBeUndefined();
    expect(parseIssuesResponse({ ...VALID_ISSUES, totalIssues: -1 })).toBeUndefined();
    expect(parseIssuesResponse({ ...VALID_ISSUES, byTool: { bash: -1 } })).toBeUndefined();
    expect(parseIssuesResponse({ ...VALID_ISSUES, coveragePercent: 150 })).toBeUndefined();
    expect(parseIssuesResponse({ ...VALID_ISSUES, samples: [{ fingerprint: 1 }] })).toBeUndefined();
    expect(parseHostUsageResponse(null)).toBeUndefined();
    expect(parseHostUsageResponse({ rows: 'not-array' })).toBeUndefined();
    expect(parseHostUsageResponse({ rows: [{ key: '', label: 'x', used: 1, unit: 'seconds' }] })).toBeUndefined();
    expect(parseHostUsageResponse({ rows: [{ key: 'k', label: 'x', used: -1, unit: 'seconds' }] })).toBeUndefined();
    expect(
      parseHostUsageResponse({ rows: [{ key: 'k', label: 'x', used: 1, limit: -1, unit: 'seconds' }] }),
    ).toBeUndefined();
  });
});
