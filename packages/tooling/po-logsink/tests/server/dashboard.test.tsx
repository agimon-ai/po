import { runInNewContext } from 'node:vm';

import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import {
  type Container,
  LogMetricsServiceTag,
  LogQueryServiceTag,
  LogSearchServiceTag,
} from '../../src/container/index.js';
import { dashboardCopy, negotiateDashboardLocale } from '../../src/server/dashboard/locale.js';
import { createApiRouter } from '../../src/server/dashboard/routes/api.js';
import { createDashboardRouter } from '../../src/server/dashboard/routes/dashboard.js';
import { formatTimestamp } from '../../src/server/dashboard/utils/formatters.js';
import type { LogMetricsReport } from '../../src/types/log.types.js';

const timestamp = new Date('2026-06-01T12:34:56Z');
const log = {
  id: 'raw-log-id',
  timestamp,
  level: 'error',
  service: 'raw-service',
  message: 'Raw English log <message>',
  traceId: '0123456789abcdef',
  metadata: { 'trace.id': '0123456789abcdef', rawKey: 'Raw value' },
};
const metrics: LogMetricsReport = {
  generatedAt: timestamp,
  groupBy: 'workflow-run',
  sort: 'last-seen',
  toolSort: 'invocations',
  period: 'all',
  bucket: 'day',
  timeline: [],
  filters: {},
  totals: {
    inputTokens: 1000,
    outputTokens: 234,
    totalTokens: 1234,
    cachedInputTokens: 0,
    reasoningOutputTokens: 0,
    usageEventCount: 1,
    totalRecords: 1,
    logRecords: 1,
    spanRecords: 0,
    groupCount: 1,
    returnedGroups: 0,
    failedGroups: 1,
    issueCount: 1,
    tokenCoveragePercent: 100,
    models: {},
    providers: {},
  },
  groups: [],
  tools: { returnedTools: 0, rows: [] },
};

function setup() {
  const query = {
    getActiveServices: vi.fn().mockResolvedValue(['raw-service']),
    getStatistics: vi.fn().mockResolvedValue([{ level: 'error', service: 'raw-service', count: 1234 }]),
    queryLogs: vi.fn().mockResolvedValue({
      logs: [log],
      window: { startTime: '2026-01-15T12:00:00Z', endTime: '2026-01-16T12:00:00Z' },
      pagination: { hasMore: true, nextOffset: 25 },
    }),
  };
  const search = { searchLogsPaginated: vi.fn() };
  const services = new Map<unknown, unknown>([
    [LogQueryServiceTag, query],
    [LogMetricsServiceTag, { getMetrics: vi.fn().mockResolvedValue(metrics) }],
    [LogSearchServiceTag, search],
  ]);
  const container = { get: (tag: unknown) => services.get(tag) } as Container;
  const app = new Hono();
  app.route('/', createDashboardRouter(container));
  app.route('/api', createApiRouter(container));
  return { app, query, search };
}

describe('standalone dashboard browser language', () => {
  it('forwards a bounded count-free request and uses service pagination for both paths', async () => {
    const { app, query, search } = setup();
    const window = { startTime: '2026-01-01T00:00:00.000Z', endTime: '2026-01-02T00:00:00.000Z' };
    const page = { window, pagination: { offset: 0, limit: 25, hasMore: true, nextOffset: 25 }, truncated: true };
    query.queryLogs.mockResolvedValueOnce({ ...page, logs: [log] });
    search.searchLogsPaginated.mockResolvedValueOnce({ ...page, results: [log] });
    for (const suffix of ['', '&search=error']) {
      const response = await app.request('/api/logs?endTime=' + window.endTime + suffix);
      const data = await response.json();
      expect(data).toMatchObject({ ...page, count: 1 });
      expect(data).not.toHaveProperty('total');
    }
    const options = expect.objectContaining({
      limit: 25,
      offset: 0,
      includeTotal: false,
      order: 'desc',
      startTime: new Date(window.startTime),
      endTime: new Date(window.endTime),
    });
    expect(query.queryLogs).toHaveBeenCalledWith(options);
    expect(search.searchLogsPaginated).toHaveBeenCalledWith('error', options, 25);
    expect((await app.request('/api/logs?startTime=bad')).status).toBe(400);
  });
  it.each([
    [undefined, 'en'],
    ['', 'en'],
    ['fr-FR', 'en'],
    ['zh-CN', 'zh-CN'],
    ['ZH-cn', 'zh-CN'],
    ['zh', 'zh-CN'],
    ['zh-Hans-SG', 'zh-CN'],
    ['zh-Hant, en;q=0.8', 'en'],
    ['en-US;q=0.5,zh-CN;q=0.9', 'zh-CN'],
    ['zh-CN;q=0,en-GB;q=0.1', 'en'],
    ['fr,zh-CN;q=0.5', 'zh-CN'],
    ['en;q=0.8,zh-CN;q=0.8', 'en'],
    ['zh-CN;q=invalid,en', 'en'],
    ['zh-CN;q=1.5,en', 'en'],
    ['*', 'en'],
  ])('negotiates %s as %s', (header, expected) => {
    expect(negotiateDashboardLocale(header)).toBe(expected);
  });

  it.each(['en', 'zh-CN'] as const)('renders and polls consistently in %s without translating data', async (locale) => {
    const { app } = setup();
    const response = await app.request('/', { headers: { 'Accept-Language': locale } });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-language')).toBe(locale);
    expect(response.headers.get('vary')).toBe('Accept-Language');
    const html = await response.text();
    const copy = dashboardCopy[locale];
    expect(html).toContain(`<html lang="${locale}">`);
    for (const key of [
      'title',
      'subtitle',
      'refresh',
      'previous',
      'next',
      'totalLogs',
      'errors',
      'services',
      'allServices',
      'search',
      'timestamp',
      'level',
      'service',
      'traceId',
      'workflowMetrics',
      'model',
      'provider',
      'applyMetrics',
      'runs',
      'failedRuns',
      'totalTokens',
      'coverage',
      'topRuns',
      'workflow',
      'lastSeen',
      'tokens',
      'issues',
      'topTools',
      'tool',
      'invocations',
      'callP90',
      'outputP90',
    ] as const) {
      // Check rendered markup, not just the serialized client copy.
      expect(html.split('<script>')[0]).toContain(copy[key]);
    }
    expect(html).toContain(formatTimestamp(timestamp, locale));
    expect(html).toContain('Raw English log &lt;message&gt;');
    expect(html).toContain('raw-service');
    expect(html).toContain('Raw value');
    expect(html).toContain('ERROR');

    const elements = new Map<
      string,
      { textContent?: string; disabled?: boolean; innerHTML?: string; appendChild?: (child: unknown) => void }
    >();
    for (const id of ['page-status', 'page-window', 'prev-btn', 'next-btn', 'metrics-total-tokens'])
      elements.set(id, {});
    const rows: { innerHTML: string }[] = [];
    const table = { querySelectorAll: () => [], appendChild: (row: { innerHTML: string }) => rows.push(row) };
    let poll: (() => void) | undefined;
    const fetchMock = vi.fn(async (url: string) => {
      const result = await app.request(url, { headers: { 'Accept-Language': locale === 'en' ? 'zh-CN' : 'en' } });
      return { ok: result.ok, json: () => result.json() };
    });
    const script = html.match(/<script>([\s\S]*?)<\/script(?:[\s/][^>]*)?>/i)?.[1];
    expect(script).toBeDefined();
    const manager = runInNewContext(`${script}\ndashboard;`, {
      document: {
        getElementById: (id: string) => elements.get(id),
        querySelector: () => table,
        createElement: () => ({ innerHTML: '' }),
      },
      window: { addEventListener: vi.fn() },
      fetch: fetchMock,
      URLSearchParams,
      AbortController,
      console,
      setInterval: (callback: () => void, interval: number) => {
        expect(interval).toBe(3000);
        poll = callback;
        return 1;
      },
      clearInterval: vi.fn(),
    });
    expect(poll).toBeDefined();
    // Exercise the polling callback and wait for its request to complete.
    poll!();
    await vi.waitFor(() => expect(manager.isRefreshing).toBe(false));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/logs?limit=25&offset=0',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(elements.get('page-status')?.textContent).toBe('1–1 · ' + copy.live);
    if (locale === 'en') expect(elements.get('page-window')?.textContent).toBe('15 Jan 12:00 to 16 Jan 12:00 UTC');
    expect(rows[0].innerHTML).toContain(formatTimestamp(timestamp, locale));
    expect(rows[0].innerHTML).toContain('Raw English log &lt;message&gt;');
    expect(rows[0].innerHTML).toContain('raw-service');
    expect(rows[0].innerHTML).toContain('0123456789abcdef');
    const bounds = manager.window;
    await manager.nextPage();
    expect(manager.offset).toBe(25);
    expect(elements.get('page-status')?.textContent).toBe('26–26 · ' + copy.paused);
    const pinned = new URLSearchParams(fetchMock.mock.calls.at(-1)![0].split('?')[1]);
    expect(pinned.get('startTime')).toBe(bounds.startTime);
    expect(pinned.get('endTime')).toBe(bounds.endTime);
    const calls = fetchMock.mock.calls.length;
    poll!();
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    await manager.prevPage();
    expect(manager.pinnedWindow).toBeNull();
    expect(manager.offset).toBe(0);
    const stale = manager.fetchLogs();
    const signal = manager.request.signal;
    manager.handleServiceChange({ target: { value: 'new' } });
    expect(signal.aborted).toBe(true);
    await stale;
    await vi.waitFor(() => expect(manager.isRefreshing).toBe(false));
    await manager.fetchMetrics();
    expect(elements.get('metrics-total-tokens')?.textContent).toBe((1234).toLocaleString(locale));

    const json = await (await app.request('/api/logs')).json();
    expect(json.logs[0]).toEqual({ ...log, timestamp: timestamp.toISOString() });
  });

  it('uses the same negotiated language for the error page and leaves diagnostics raw', async () => {
    const { app, query } = setup();
    query.getActiveServices.mockRejectedValueOnce(new Error('Raw diagnostic <failure>'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await app.request('/', { headers: { 'Accept-Language': 'zh-CN' } });
      expect(response.status).toBe(500);
      const html = await response.text();
      expect(html).toContain('<html lang="zh-CN">');
      expect(html).toContain(dashboardCopy['zh-CN'].errorTitle);
      expect(html).toContain(dashboardCopy['zh-CN'].loadFailed);
      expect(html).toContain(dashboardCopy['zh-CN'].retry);
      expect(html).toContain('Raw diagnostic &lt;failure&gt;');
    } finally {
      spy.mockRestore();
    }
  });
});
