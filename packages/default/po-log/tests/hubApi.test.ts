import path from 'node:path';

import type { LogMetricsReport } from '@agimon-ai/po-logsink';
import { describe, expect, it, vi } from 'vitest';

import { api, createLogApi, createLogHubApi } from '../src/services/hubApi';
import type { LogMetricsService } from '../src/services/metricsStore/type';
import type { IssuesSource } from '../src/types/issuesSource';
import type { MetricsSource } from '../src/types/metricsSource';
import type { IssuesView, MetricsReport, MetricsUnavailable } from '../src/types/webMetrics';

const { createIssuesSourceMock, createMetricsSourceMock } = vi.hoisted(() => ({
  createIssuesSourceMock: vi.fn(),
  createMetricsSourceMock: vi.fn(),
}));

vi.mock('../src/services/issuesSource', () => ({
  createIssuesSource: createIssuesSourceMock,
  ISSUES_SOURCE_SUPPORTED: true,
}));
vi.mock('../src/services/metricsSource', () => ({ createMetricsSource: createMetricsSourceMock }));

/**
 * The hub route is the whole browser-facing surface of this package, so these
 * exercise it through `fetch` rather than by calling the handler, which is what
 * the host does.
 */

function reportWith(overrides: Partial<LogMetricsReport> = {}): LogMetricsReport {
  return {
    generatedAt: new Date('2026-01-02T03:04:05.000Z'),
    groupBy: 'model',
    period: 'week',
    bucket: 'day',
    filters: {},
    timeline: [{ label: '2026-01-02', totalTokens: 300, inputTokens: 200, outputTokens: 100 }],
    totals: {
      totalTokens: 300,
      inputTokens: 200,
      outputTokens: 100,
      cachedInputTokens: 4000,
      reasoningOutputTokens: 12,
      groupCount: 2,
      failedGroups: 1,
      issueCount: 4,
    },
    groups: [{ key: 'sonnet', totalTokens: 300, inputTokens: 200, outputTokens: 100, issueCount: 4, failed: true }],
    tools: { returnedTools: 1, rows: [{ toolName: 'bash', invocationCount: 7, toolCallTurn: { p90TotalTokens: 90 } }] },
    ...overrides,
  } as unknown as LogMetricsReport;
}

function sourceReturning(report: LogMetricsReport, transport: 'http' | 'worker' = 'http'): MetricsSource {
  return {
    query: vi.fn().mockResolvedValue(report),
    lastTransport: () => transport,
  } as unknown as MetricsSource;
}

describe('the log hub API', () => {
  it('names the store that answered on a report and on an empty one, and omits it when unknown', async () => {
    const storeId = async () => 'store-a';
    const full = createLogHubApi({ source: { ...sourceReturning(reportWith()), storeId } });
    expect(await (await full.request('/metrics')).json()).toMatchObject({ storeId: 'store-a' });
    const blank = reportWith({
      timeline: [],
      groups: [],
      tools: { returnedTools: 0, rows: [] },
      totals: { totalTokens: 0, inputTokens: 0, outputTokens: 0, groupCount: 0, failedGroups: 0, issueCount: 0 },
    } as unknown as Partial<LogMetricsReport>);
    const empty = createLogHubApi({ source: { ...sourceReturning(blank), storeId } });
    expect(await (await empty.request('/metrics')).json()).toMatchObject({
      unavailable: 'no-data',
      storeId: 'store-a',
    });
    const unknown = createLogHubApi({ source: sourceReturning(reportWith()) });
    expect(await (await unknown.request('/metrics')).json()).not.toHaveProperty('storeId');
  });
  it('answers the usage a host meters, and none on a host that meters nothing', async () => {
    const source = sourceReturning(reportWith());
    const issues = { query: vi.fn() } as unknown as IssuesSource;
    const rows = [{ key: 'browser', label: 'Remote browser', used: 60, limit: 3600, unit: 'seconds', detail: 'Today' }];
    const metered = createLogHubApi({ source, issues, usage: () => ({ read: async () => rows as never }) });
    expect(await (await metered.request('/usage')).json()).toEqual({ rows });
    expect(await (await createLogHubApi({ source, issues }).request('/usage')).json()).toEqual({ rows: [] });
    const broken = createLogHubApi({
      source,
      issues,
      usage: () => ({ read: () => Promise.reject(new Error('down')) }),
    });
    expect((await broken.request('/usage')).status).toBe(502);
  });

  it('resolves default sources lazily under the Pi telemetry identity', async () => {
    createMetricsSourceMock.mockReturnValue(sourceReturning(reportWith()));
    createIssuesSourceMock.mockReturnValue({
      query: vi.fn().mockResolvedValue({ samples: [] }),
    } as unknown as IssuesSource);

    const app = createLogHubApi();
    expect(createMetricsSourceMock).not.toHaveBeenCalled();
    expect(createIssuesSourceMock).not.toHaveBeenCalled();

    await app.fetch(new Request('http://hub/metrics'));
    expect(createMetricsSourceMock).toHaveBeenCalledWith({
      packageName: '@agimon-ai/po-log',
      serviceName: 'po',
    });
    expect(createIssuesSourceMock).not.toHaveBeenCalled();

    await app.fetch(new Request('http://hub/issues'));
    expect(createIssuesSourceMock).toHaveBeenCalledWith({
      packageName: '@agimon-ai/po-log',
      serviceName: 'po',
    });
  });
  it('uses the admitted hub environment for both global metrics and issues', async () => {
    const env = { LOG_SINK_INSTANCE: 'global' };
    createMetricsSourceMock.mockReturnValue(sourceReturning(reportWith()));
    createIssuesSourceMock.mockReturnValue({
      query: vi.fn().mockResolvedValue({ samples: [] }),
    } as unknown as IssuesSource);

    const handler = api.start({ scope: 'host', environment: env, onNotice: vi.fn() });
    await handler.fetch(new Request('http://hub/metrics'));
    await handler.fetch(new Request('http://hub/issues'));
    expect(createMetricsSourceMock).toHaveBeenLastCalledWith(expect.objectContaining({ env }));
    expect(createIssuesSourceMock).toHaveBeenLastCalledWith(expect.objectContaining({ env }));
    handler.close();
  });
  it('projects the sink report onto the wire shape the page reads', async () => {
    const source = sourceReturning(reportWith());
    const app = createLogHubApi({ source });

    const response = await app.fetch(new Request('http://hub/metrics?dimension=model&period=week'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as MetricsReport;

    expect(body.dimension).toBe('model');
    expect(body.transport).toBe('http');
    // cachedTokens is carried because it is usually the bulk of totalTokens,
    // and a page showing only in and out beside the total implies a breakdown
    // that does not add up.
    expect(body.totals).toEqual({
      totalTokens: 300,
      inputTokens: 200,
      outputTokens: 100,
      cachedTokens: 4000,
      reasoningTokens: 12,
      groupCount: 2,
      failedGroups: 1,
      issueCount: 4,
    });
    expect(body.bucketUnit).toBe('day');
    expect(body.timeline).toEqual([{ label: '2026-01-02', totalTokens: 300, inputTokens: 200, outputTokens: 100 }]);
    expect(body.groups[0]).toEqual({
      key: 'sonnet',
      totalTokens: 300,
      inputTokens: 200,
      outputTokens: 100,
      issueCount: 4,
      failed: true,
    });
    // Calls are exact; the token figure is the turn p90 the sink attributes,
    // never a sum, which would multiply shared turns across tools.
    expect(body.groups).toHaveLength(1);
    expect(body.tools).toEqual([{ name: 'bash', calls: 7, p90TotalTokens: 90 }]);
  });

  it('asks the sink for the requested dimension and period', async () => {
    const source = sourceReturning(reportWith({ groupBy: 'session', period: 'day' }));
    const app = createLogHubApi({ source });

    await app.fetch(new Request('http://hub/metrics?dimension=session&period=day'));

    expect(source.query).toHaveBeenCalledWith(
      expect.objectContaining({ groupBy: 'session', period: 'day', timelineLimit: 1000 }),
      expect.any(AbortSignal),
    );
  });

  it('refuses a dimension the sink has no data for rather than querying it', async () => {
    const source = sourceReturning(reportWith());
    const app = createLogHubApi({ source });

    // 'workflow-run' is a real sink dimension, but no Po package emits the
    // attribute, so the page never offers it and the route never forwards it.
    const response = await app.fetch(new Request('http://hub/metrics?dimension=workflow-run&period=week'));

    expect(response.status).toBe(400);
    expect(source.query).not.toHaveBeenCalled();
  });

  it('reports a sink that answered nothing as no-data rather than an empty chart', async () => {
    const empty = reportWith({
      timeline: [],
      groups: [],
      tools: { returnedTools: 0, rows: [] },
      totals: {
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        reasoningOutputTokens: 0,
        groupCount: 0,
        failedGroups: 0,
        issueCount: 0,
      },
    } as unknown as Partial<LogMetricsReport>);
    const app = createLogHubApi({ source: sourceReturning(empty, 'worker') });

    const body = (await (await app.fetch(new Request('http://hub/metrics'))).json()) as MetricsUnavailable;

    expect(body.unavailable).toBe('no-data');
    expect(body.detail).toBe('No recorded usage was found for this period.');
  });

  it('reports a broken worker dependency as a query fault, not a missing sink', async () => {
    const source = {
      query: vi.fn().mockRejectedValue(new Error('Cannot find module metricsWorker.mjs')),
      lastTransport: () => undefined,
    } as unknown as MetricsSource;
    const app = createLogHubApi({ source });

    const response = await app.fetch(new Request('http://hub/metrics'));

    // The page renders a named error state without disguising a broken install.
    expect(response.status).toBe(200);
    const body = (await response.json()) as MetricsUnavailable;
    expect(body.unavailable).toBe('query-error');
    expect(body.detail).toContain('metricsWorker.mjs');
  });

  it('forwards a focus as the filter field that dimension uses', async () => {
    const source = sourceReturning(reportWith({ filters: { model: ['sonnet'] } } as Partial<LogMetricsReport>));
    const app = createLogHubApi({ source });

    const body = (await (
      await app.fetch(new Request('http://hub/metrics?dimension=model&period=week&focus=sonnet'))
    ).json()) as MetricsReport;

    expect(source.query).toHaveBeenCalledWith(
      expect.objectContaining({ filter: { model: 'sonnet' } }),
      expect.any(AbortSignal),
    );
    expect(body.focus).toBe('sonnet');
  });

  it('maps the focus onto sessionId and agentName for those dimensions', async () => {
    const source = sourceReturning(reportWith({ groupBy: 'agent' } as Partial<LogMetricsReport>));
    const app = createLogHubApi({ source });

    await app.fetch(new Request('http://hub/metrics?dimension=agent&focus=reviewer'));

    expect(source.query).toHaveBeenCalledWith(
      expect.objectContaining({ filter: { agentName: 'reviewer' } }),
      expect.any(AbortSignal),
    );
  });

  it('omits the focus when the sink did not echo it back', async () => {
    // An older daemon ignores an unknown filter and answers with everything.
    // Reporting the requested value here would label the machine's whole
    // usage as one model's, so the page is told the narrowing did not happen.
    const source = sourceReturning(reportWith({ filters: {} } as Partial<LogMetricsReport>));
    const app = createLogHubApi({ source });

    const body = (await (
      await app.fetch(new Request('http://hub/metrics?dimension=model&focus=sonnet'))
    ).json()) as MetricsReport;

    expect(body.focus).toBeUndefined();
  });

  it('accepts the ISO string both transports actually return for generatedAt', async () => {
    // LogMetricsReport types generatedAt as Date, but the HTTP and CLI
    // transports both parse JSON, so a real response carries a string. A
    // fixture built with `new Date()` hides this; production hits it always.
    const source = sourceReturning(
      reportWith({ generatedAt: '2026-01-02T03:04:05.000Z' } as unknown as Partial<LogMetricsReport>),
    );
    const app = createLogHubApi({ source });

    const response = await app.fetch(new Request('http://hub/metrics?dimension=model'));

    expect(response.status).toBe(200);
    expect(((await response.json()) as MetricsReport).generatedAt).toBe('2026-01-02T03:04:05.000Z');
  });

  it('still accepts a real Date, which the in-process reader returns', async () => {
    const source = sourceReturning(reportWith({ generatedAt: new Date('2026-05-06T07:08:09.000Z') }));
    const app = createLogHubApi({ source });

    const body = (await (await app.fetch(new Request('http://hub/metrics'))).json()) as MetricsReport;

    expect(body.generatedAt).toBe('2026-05-06T07:08:09.000Z');
  });

  it('serves the issue detail the metrics report cannot carry', async () => {
    const issues = {
      query: vi.fn().mockResolvedValue({
        totalIssues: 69,
        uniqueIncidents: 27,
        byCategory: { tool_failure: 33 },
        byTool: { bash: 25 },
        byErrorType: { ENOENT: 20 },
        samples: [],
      }),
    } as unknown as IssuesSource;
    const app = createLogHubApi({ source: sourceReturning(reportWith()), issues });

    const body = (await (await app.fetch(new Request('http://hub/issues'))).json()) as IssuesView;

    // byTool is the per-tool failure count; the sink's metrics tool rows have
    // an invocation count and no error field, so this is the only source of it.
    expect(body.byTool).toEqual({ bash: 25 });
    expect(body.totalIssues).toBe(69);
  });

  it('narrows the issue detail to a focused session', async () => {
    const issues = { query: vi.fn().mockResolvedValue({ samples: [] }) } as unknown as IssuesSource;
    const app = createLogHubApi({ source: sourceReturning(reportWith()), issues });

    await app.fetch(new Request('http://hub/issues?focus=id_10851018'));

    expect(issues.query).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'id_10851018' }),
      expect.any(AbortSignal),
    );
  });

  it('reports a failing issues subprocess as a query fault', async () => {
    const issues = {
      query: vi.fn().mockRejectedValue(new Error('po-logsink is not installed')),
    } as unknown as IssuesSource;
    const app = createLogHubApi({ source: sourceReturning(reportWith()), issues });

    const response = await app.fetch(new Request('http://hub/issues'));

    expect(response.status).toBe(200);
    expect(((await response.json()) as MetricsUnavailable).unavailable).toBe('query-error');
  });
  it('preserves observed counters and the sink window without inferring cache usage', async () => {
    const base = reportWith();
    const source = sourceReturning(
      reportWith({
        generatedAt: new Date('2026-09-29T00:23:58.946Z'),
        filters: { startTime: '2026-09-22T00:23:58.904Z' },
        totals: {
          ...base.totals,
          totalTokens: 178845,
          inputTokens: 25428,
          outputTokens: 969,
          cachedInputTokens: 0,
          usageEventCount: 8,
          totalRecords: 3336,
        },
      }),
    );
    const app = createLogHubApi({ source });
    const body = (await (await app.fetch(new Request('http://hub/metrics'))).json()) as MetricsReport;
    expect(body.totals).toMatchObject({
      totalTokens: 178845,
      inputTokens: 25428,
      outputTokens: 969,
      cachedTokens: 0,
      usageEventCount: 8,
      totalRecords: 3336,
    });
    expect(body.startTime).toBe('2026-09-22T00:23:58.904Z');
    expect(body.endTime).toBe('2026-09-29T00:23:58.946Z');
  });

  it('leaves counters absent when an older sink omitted them', async () => {
    const app = createLogHubApi({ source: sourceReturning(reportWith()) });
    const body = (await (await app.fetch(new Request('http://hub/metrics'))).json()) as MetricsReport;
    expect(body.totals.usageEventCount).toBeUndefined();
    expect(body.totals.totalRecords).toBeUndefined();
  });

  it('passes the exact issue-analysis window alongside the session filter', async () => {
    const issues = { query: vi.fn().mockResolvedValue({ samples: [] }) } as unknown as IssuesSource;
    const app = createLogHubApi({ source: sourceReturning(reportWith()), issues });
    const params = new URLSearchParams({
      focus: 'id_abc',
      startTime: '2026-09-22T00:23:58.904Z',
      endTime: '2026-09-29T00:23:58.946Z',
    });
    const response = await app.fetch(new Request(`http://hub/issues?${params.toString()}`));
    expect(response.status).toBe(200);
    expect(issues.query).toHaveBeenCalledWith(
      {
        limit: 50,
        sessionId: 'id_abc',
        startTime: '2026-09-22T00:23:58.904Z',
        endTime: '2026-09-29T00:23:58.946Z',
      },
      expect.any(AbortSignal),
    );
  });

  it('rejects malformed or reversed issue windows before starting a subprocess', async () => {
    const issues = { query: vi.fn() } as unknown as IssuesSource;
    const app = createLogHubApi({ source: sourceReturning(reportWith()), issues });
    for (const query of [
      'startTime=not-a-date',
      'endTime=2026-09-29',
      'startTime=2026-09-29T00:00:00Z&endTime=2026-09-28T00:00:00Z',
    ]) {
      expect((await app.fetch(new Request(`http://hub/issues?${query}`))).status).toBe(400);
    }
    expect(issues.query).not.toHaveBeenCalled();
  });

  it('forwards a client OTLP batch to the running sink unchanged', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response('{}'));
    const app = createLogHubApi({
      source: sourceReturning(reportWith()),
      sinkEndpoint: async () => 'http://127.0.0.1:4318',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const batch = JSON.stringify({ resourceLogs: [{ scopeLogs: [] }] });

    const response = await app.fetch(new Request('http://hub/v1/logs', { method: 'POST', body: batch }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:4318/v1/logs', expect.objectContaining({ body: batch }));
  });

  it('refuses an oversized batch before contacting the sink, and reports a missing or failing sink', async () => {
    const fetchImpl = vi.fn(async () => new Response('', { status: 500 }));
    let endpoint: string | undefined;
    const app = createLogHubApi({
      source: sourceReturning(reportWith()),
      sinkEndpoint: async () => endpoint,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const post = (body: string) => app.fetch(new Request('http://hub/v1/logs', { method: 'POST', body }));

    expect((await post('x'.repeat(1024 * 1024 + 1))).status).toBe(413);
    expect((await post('{}')).status).toBe(503);
    expect(fetchImpl).not.toHaveBeenCalled();
    endpoint = 'http://127.0.0.1:4318';
    expect((await post('{}')).status).toBe(502);
  });
});

describe('the log hub API with a bound metrics store', () => {
  const metricsRequest = (query = '') => new Request(`http://hub/metrics${query}`);

  function storeAnswering(report: LogMetricsReport): LogMetricsService {
    return { record: vi.fn(), query: vi.fn().mockResolvedValue(report) } as unknown as LogMetricsService;
  }

  it('answers from the bound store before it looks for a sink', async () => {
    const store = storeAnswering(reportWith());
    const fallback = sourceReturning(reportWith({ groupBy: 'model' }), 'http');
    const app = createLogHubApi({ source: fallback, metrics: () => store });

    const body = (await (
      await app.fetch(metricsRequest('?dimension=session&period=day&focus=id_1'))
    ).json()) as MetricsReport;

    expect(store.query).toHaveBeenCalledWith(
      expect.objectContaining({ groupBy: 'session', period: 'day', filter: { sessionId: 'id_1' } }),
    );
    expect(fallback.query).not.toHaveBeenCalled();
    expect(body.totals.totalTokens).toBe(300);
    // A store is neither the sink's HTTP API nor its worker, so no transport is claimed.
    expect(body.transport).toBeUndefined();
  });

  it('uses the sink when no store is bound', async () => {
    const fallback = sourceReturning(reportWith(), 'http');
    const app = createLogHubApi({ source: fallback, metrics: () => undefined });

    const body = (await (await app.fetch(metricsRequest())).json()) as MetricsReport;

    expect(fallback.query).toHaveBeenCalledTimes(1);
    expect(body.transport).toBe('http');
  });

  it('reports a store failure as a query fault instead of asking the sink', async () => {
    const store = {
      record: vi.fn(),
      query: vi.fn().mockRejectedValue(new Error('disk gone')),
    } as unknown as LogMetricsService;
    const fallback = sourceReturning(reportWith(), 'http');
    const app = createLogHubApi({ source: fallback, metrics: () => store });

    const body = (await (await app.fetch(metricsRequest())).json()) as MetricsUnavailable;

    expect(body).toEqual({ unavailable: 'query-error', detail: 'disk gone' });
    expect(fallback.query).not.toHaveBeenCalled();
  });

  it('reports a store with nothing recorded as no-data', async () => {
    const empty = reportWith({
      timeline: [],
      groups: [],
      tools: { returnedTools: 0, rows: [] },
      totals: {
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        reasoningOutputTokens: 0,
        groupCount: 0,
        failedGroups: 0,
        issueCount: 0,
      },
    } as unknown as Partial<LogMetricsReport>);
    const app = createLogHubApi({ source: sourceReturning(reportWith()), metrics: () => storeAnswering(empty) });

    const body = (await (await app.fetch(metricsRequest())).json()) as MetricsUnavailable;

    expect(body.unavailable).toBe('no-data');
  });

  it('looks the store up on every request, so one bound after start is used', async () => {
    createMetricsSourceMock.mockReturnValue(sourceReturning(reportWith(), 'http'));
    createIssuesSourceMock.mockReturnValue({ query: vi.fn() } as unknown as IssuesSource);
    let bound: LogMetricsService | undefined;
    const handler = createLogApi(() => bound).start({ scope: 'host', environment: {}, onNotice: vi.fn() });

    const before = (await (await handler.fetch(metricsRequest())).json()) as MetricsReport;
    bound = storeAnswering(reportWith());
    const after = (await (await handler.fetch(metricsRequest())).json()) as MetricsReport;

    expect(before.transport).toBe('http');
    expect(after.transport).toBeUndefined();
    handler.close();
  });

  it('fails closed on workspace and session scopes without constructing sources or calling resolvers', async () => {
    createMetricsSourceMock.mockClear();
    createIssuesSourceMock.mockClear();
    const metricsResolver = vi.fn();
    const usageResolver = vi.fn();

    for (const scope of ['workspace', 'session'] as const) {
      const handler = createLogApi(metricsResolver, usageResolver).start({ scope, environment: {}, onNotice: vi.fn() });
      const metricsRes = await handler.fetch(new Request('http://hub/metrics'));
      expect(metricsRes.status).toBe(200);
      expect(await metricsRes.json()).toMatchObject({ unavailable: 'unsupported-scope' });

      const issuesRes = await handler.fetch(new Request('http://hub/issues'));
      expect(issuesRes.status).toBe(200);
      expect(await issuesRes.json()).toMatchObject({ unavailable: 'unsupported-scope' });

      const usageRes = await handler.fetch(new Request('http://hub/usage'));
      expect(usageRes.status).toBe(400);
      handler.close();
    }

    expect(createMetricsSourceMock).not.toHaveBeenCalled();
    expect(createIssuesSourceMock).not.toHaveBeenCalled();
    expect(metricsResolver).not.toHaveBeenCalled();
    expect(usageResolver).not.toHaveBeenCalled();
  });

  it('returns unsupported on hosted /issues without constructing issuesSource', async () => {
    createIssuesSourceMock.mockClear();
    const store = storeAnswering(reportWith());
    const app = createLogHubApi({ metrics: () => store });

    const res = await app.fetch(new Request('http://hub/issues'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ unavailable: 'unsupported' });
    expect(createIssuesSourceMock).not.toHaveBeenCalled();
  });

  it('accepts empty model/provider arrays as unfiltered and rejects contradictory multi-value echoes', async () => {
    const unfiltered = createLogHubApi({
      source: sourceReturning(reportWith({ filters: { model: [], provider: [] } } as Partial<LogMetricsReport>)),
    });
    const okRes = (await (
      await unfiltered.fetch(new Request('http://hub/metrics?dimension=model'))
    ).json()) as MetricsReport;
    expect(okRes.focus).toBeUndefined();
    expect(okRes.dimension).toBe('model');

    const multi = createLogHubApi({
      source: sourceReturning(reportWith({ filters: { model: ['sonnet', 'opus'] } } as Partial<LogMetricsReport>)),
    });
    const badRes = (await (
      await multi.fetch(new Request('http://hub/metrics?dimension=model&focus=sonnet'))
    ).json()) as MetricsUnavailable;
    expect(badRes.unavailable).toBe('query-error');
  });

  it('rejects malformed generatedAt and reversed time bounds and propagates pagination flags', async () => {
    const badDate = createLogHubApi({
      source: sourceReturning(reportWith({ generatedAt: 'not-a-date' as unknown as Date })),
    });
    expect(
      ((await (await badDate.fetch(new Request('http://hub/metrics'))).json()) as MetricsUnavailable).unavailable,
    ).toBe('query-error');

    const reversed = createLogHubApi({
      source: sourceReturning(
        reportWith({
          filters: { startTime: '2026-09-30T00:00:00.000Z', endTime: '2026-09-29T00:00:00.000Z' },
        }),
      ),
    });
    expect(
      ((await (await reversed.fetch(new Request('http://hub/metrics'))).json()) as MetricsUnavailable).unavailable,
    ).toBe('query-error');

    const paged = createLogHubApi({
      source: sourceReturning({
        ...reportWith(),
        pagination: {
          groups: { offset: 0, limit: 20, hasMore: true, nextOffset: 20 },
          tools: { offset: 0, limit: 15, hasMore: false, nextOffset: null },
          timeline: { offset: 0, limit: 1000, hasMore: false, nextOffset: null },
        },
      } as unknown as LogMetricsReport),
    });
    const body = (await (await paged.fetch(new Request('http://hub/metrics'))).json()) as MetricsReport;
    expect(body.pagination).toEqual({ groupsHasMore: true, toolsHasMore: false, timelineHasMore: false });
  });

  it('forwards an injected path implementation from createLogHubApi and createLogApi to createMetricsSource', async () => {
    createMetricsSourceMock.mockClear();
    createMetricsSourceMock.mockReturnValue(sourceReturning(reportWith(), 'http'));
    createIssuesSourceMock.mockReturnValue({ query: vi.fn() } as unknown as IssuesSource);

    const app = createLogHubApi({ homeDirectory: 'C:\\Users\\ada', path: path.win32 });
    await app.fetch(metricsRequest());
    expect(createMetricsSourceMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ homeDirectory: 'C:\\Users\\ada', path: path.win32 }),
    );

    createMetricsSourceMock.mockClear();
    const handler = createLogApi(undefined, undefined, path.win32).start({
      scope: 'host',
      homeDirectory: 'C:\\Users\\ada',
      environment: {},
      onNotice: vi.fn(),
    });
    await handler.fetch(metricsRequest());
    expect(createMetricsSourceMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ homeDirectory: 'C:\\Users\\ada', path: path.win32 }),
    );
    handler.close();
  });
});
