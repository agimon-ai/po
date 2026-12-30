import { t } from '@agimon-ai/po-core/web';
import { renderPlugin, toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { describe, expect, it } from 'vitest';

import {
  logSearchState,
  logsinkCardSummary,
  logsinkToolNames,
  matchesLogsinkTool,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/logsinkToolRender';

const scope = { kind: 'session', sessionId: 'id_current' };
function summary(toolName: string, data: unknown) {
  const report = { scope, data };
  return logsinkCardSummary(t, {
    ...toolMessagePropsFixture({ toolName }).props,
    result: { content: [], details: report },
  });
}

describe('Log Sink summary cards', () => {
  it('uses the caller translator for effective scope and fallback wording', () => {
    const fixture = logsinkCardSummary((key) => key, {
      ...toolMessagePropsFixture({ toolName: 'logsink_status' }).props,
      result: { content: [], details: { scope, data: {} } },
    });
    expect(fixture.scope).toBe('log.ui.thisSession');
    expect(fixture.heading).toBe('log.ui.logSummaryIsUnavailable');
    expect(fixture.note).toBe('log.ui.inspectTheRetainedEvidenceForDetails');
  });

  it('owns exactly the seven tools and bounds the runtime matcher', async () => {
    const rendererPath = '../../src/extensions/workspaces/sessions/(frontend)/tool/logsink.web';
    const { default: renderer } = await import(rendererPath);
    expect(renderer.tools).toEqual(logsinkToolNames);
    for (const name of logsinkToolNames) expect(matchesLogsinkTool(name)).toBe(true);
    for (const name of ['logsink', 'logsink_clear', 'logsink_search_extra', 'mcp.logsink_search'])
      expect(matchesLogsinkTool(name)).toBe(false);
  });

  it('distinguishes absent totals, zero totals and truncated search pages', () => {
    const data = {
      count: 0,
      truncated: false,
      results: [],
      window: { startTime: '2026-01-01T00:00:00Z', endTime: '2026-01-02T00:00:00Z' },
    };
    for (const total of [null, undefined]) {
      expect(summary('logsink_search', { ...data, total })).toMatchObject({
        state: 'empty',
        summary: '0 returned',
        note: 'This does not establish that the run was healthy.',
      });
      for (const continuation of [{ truncated: true }, { pagination: { hasMore: true } }]) {
        expect(summary('logsink_search', { ...data, total, count: 25, ...continuation })).toMatchObject({
          state: 'populated',
          summary: '25 returned',
          note: 'More records available.',
        });
      }
      expect(summary('logsink_search', { ...data, total, count: 3 })).toMatchObject({
        summary: '3 returned',
        note: undefined,
      });
      expect(logSearchState({ ...data, total })).toEqual({ returned: 0, total: undefined, empty: true, more: false });
      expect(logSearchState({ ...data, total, truncated: true })).toMatchObject({ empty: false, more: true });
      expect(logSearchState({ ...data, total, count: 3, pagination: { hasMore: true } })).toMatchObject({
        returned: 3,
        empty: false,
        more: true,
      });
    }
    expect(summary('logsink_search', { ...data, total: 0 })).toMatchObject({
      state: 'empty',
      summary: '0 returned · 0 records',
    });
    for (const total of [-1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1])
      expect(logSearchState({ ...data, total })).toBeUndefined();
    for (const window of [
      null,
      {},
      { startTime: data.window.startTime },
      { startTime: data.window.endTime, endTime: data.window.startTime },
    ])
      expect(logSearchState({ ...data, window })).toBeUndefined();
    expect(summary('logsink_search', { ...data, total: 5 })).toMatchObject({
      state: 'populated',
      summary: '0 returned · 5 records',
      note: undefined,
    });
    expect(logSearchState({ ...data, results: null })).toBeUndefined();
    expect(logSearchState({ ...data, count: 3 })).toMatchObject({ returned: 3, empty: false, more: false });
  });

  it('summarises all seven report types with effective session scope', () => {
    expect(summary('logsink_status', { available: true })).toMatchObject({
      scope: 'This session',
      state: 'populated',
      note: expect.stringContaining('not establish'),
    });
    expect(summary('logsink_search', { count: 2, total: 5, truncated: true, results: [] })).toMatchObject({
      summary: '2 returned · 5 records',
      note: 'Results are truncated.',
    });
    expect(
      summary('logsink_agent_issues', {
        scanned: 20,
        matchingLogs: 12,
        totalIssues: 24,
        uniqueIncidents: 2,
        coveragePercent: 50,
        truncated: true,
        byTool: { read: 2 },
        issues: [],
      }),
    ).toMatchObject({
      summary: '24 occurrences · 2 incidents',
      coverage: 'Coverage 50% · 20 of 12 records scanned · Scan truncated',
      tools: [{ name: 'read', count: 2 }],
      note: 'Repeated events may describe one incident. Session key filters match by 32-bit hash.',
    });
    expect(summary('logsink_trace', { count: 3, truncated: true, timeline: [] })).toMatchObject({
      summary: '3 entries',
      note: 'Timeline is truncated.',
    });
    expect(
      summary('logsink_stats', { totalEntries: 5, statistics: [{ service: 'pi', level: 'error', count: 5 }] }),
    ).toMatchObject({ summary: '5 entries · 1 group', tools: [{ name: 'pi · error', count: 5 }] });
    for (const [service, level, name] of [
      ['', 'info', 'info'],
      ['pi', '', 'pi'],
    ]) {
      expect(summary('logsink_stats', { totalEntries: 5, statistics: [{ service, level, count: 5 }] })).toMatchObject({
        tools: [{ name, count: 5 }],
      });
    }
    expect(summary('logsink_services', { count: 1, services: ['pi'], truncated: false })).toMatchObject({
      summary: '1 service',
    });
    expect(summary('logsink_services', { count: 2, services: ['pi', 'po'], truncated: false })).toMatchObject({
      summary: '2 services',
    });
    expect(
      summary('logsink_metrics', {
        totals: { totalRecords: 10, totalTokens: 300, issueCount: 2, tokenCoveragePercent: 80 },
      }),
    ).toMatchObject({
      summary: '10 records · 300 tokens · 2 issues',
      coverage: 'Token coverage 80%',
      note: expect.stringContaining('not exclusive'),
    });
  });

  it('renders production data through the shared view, with neutral missing data and red query failures', async () => {
    const path = '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/LogsinkToolCard';
    const { LogsinkToolCard } = await import(path);
    const props = toolMessagePropsFixture({ toolName: 'logsink_status' }).props;
    const render = (data: unknown, isError = false, running = false) =>
      renderPlugin(LogsinkToolCard, { ...props, isError, running, result: { content: [], details: { scope, data } } })
        .html;
    const missing = render({ available: false, reason: 'missing-database' });
    expect(missing).toContain('No retained log database is available.');
    expect(missing).toContain('No data');
    expect(missing).not.toContain('Query failed');
    expect(missing).toContain('aria-expanded="false"');
    expect(missing).toContain('Show evidence');
    expect(render({}, true)).toContain('Query failed');
    expect(render({}, true)).toContain('Log query could not be completed.');
    expect(render({})).toContain('Log summary is unavailable.');
    expect(render({}, false, true)).toContain('Reading telemetry');
    expect(render({ available: true })).toContain('Retained log database is available.');
  });

  it('distinguishes missing, empty, query failure and malformed evidence', () => {
    expect(summary('logsink_status', { available: false, reason: 'missing-database' })).toMatchObject({
      state: 'missing',
      heading: 'No retained log database is available.',
    });
    expect(summary('logsink_search', { count: 0, total: 0, truncated: false, results: [] })).toMatchObject({
      state: 'empty',
      note: 'This does not establish that the run was healthy.',
    });
    for (const data of [
      null,
      {},
      { count: -1, total: 5 },
      { count: 1, total: 2 },
      { count: NaN, total: 1, truncated: false, results: [] },
    ])
      expect(summary('logsink_search', data).state).toBe('unavailable');
    expect(summary('logsink_metrics', { totals: { totalRecords: 0 } }).state).toBe('unavailable');
    const props = toolMessagePropsFixture({ toolName: 'logsink_search', isError: true }).props;
    const errorSummary = logsinkCardSummary(t, { ...props, output: 'database cannot be read' });
    expect(errorSummary).toMatchObject({
      state: 'query-error',
      hasEvidence: true,
    });
    expect(errorSummary.formatEvidence()).toBe('database cannot be read');
  });

  it('uses details before JSON text, preserves lazy evidence, and falls back to text only without details', () => {
    const props = toolMessagePropsFixture({ toolName: 'logsink_status' }).props;
    const report = { scope, data: { available: true } };
    const fromOutput = logsinkCardSummary(t, { ...props, output: JSON.stringify(report) });
    expect(fromOutput).toMatchObject({ state: 'populated', hasEvidence: true });
    expect(fromOutput.formatEvidence()).toBe(JSON.stringify(report, null, 2));

    const fromDetails = logsinkCardSummary(t, {
      ...props,
      result: { content: [], details: { unexpected: true } },
      output: JSON.stringify(report),
    });
    expect(fromDetails).toMatchObject({ state: 'unavailable', hasEvidence: true });
    expect(fromDetails.formatEvidence()).toBe('{\n  "unexpected": true\n}');

    const rawText = logsinkCardSummary(t, { ...props, output: 'not json' });
    expect(rawText).toMatchObject({ state: 'unavailable', hasEvidence: true });
    expect(rawText.formatEvidence()).toBe('not json');
  });

  it('defers JSON.stringify while collapsed, renders Open host metrics, and clamps expanded evidence at 40 lines', async () => {
    const viewPath = '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/LogsinkToolCardView';
    const { LogsinkToolCardView } = await import(viewPath);
    let formatted = 0;
    const longEvidence = Array.from({ length: 118 }, (_, i) => `  "line_${i}": ${i}`).join('\n');
    const fixture = {
      state: 'populated' as const,
      scope: 'This session',
      heading: 'Captured agent issues',
      summary: '24 occurrences · 4 incidents',
      coverage: 'Coverage 100% · 412 of 412 records scanned',
      hasEvidence: true,
      formatEvidence: () => {
        formatted += 1;
        return longEvidence;
      },
    };
    const props = toolMessagePropsFixture({ toolName: 'logsink_agent_issues' }).props;

    // Collapsed: formatEvidence is never called, Open host metrics is visible.
    const collapsed = renderPlugin(LogsinkToolCardView, {
      ...props,
      openSettings: () => undefined,
      fixture,
      defaultExpanded: false,
    });
    expect(formatted).toBe(0);
    expect(collapsed.html).toContain('Open host metrics');
    expect(collapsed.html).toContain('aria-expanded="false"');

    // Expanded: formatEvidence runs once, CodeBlock receives all 118 lines with 40-line clamp notice.
    const expanded = renderPlugin(LogsinkToolCardView, {
      ...props,
      openSettings: () => undefined,
      fixture,
      defaultExpanded: true,
    });
    expect(formatted).toBe(1);
    expect(expanded.html).toContain('Showing 40 of 118 retained lines');
    expect(expanded.html).toContain('Copy copies all 118 retained lines');
    expect(expanded.html).toContain('line_117');
  });

  it('shows effective history bounds and selected session without claiming requested scope as confirmed', () => {
    const startTime = '2026-01-15T00:00:00Z';
    const endTime = '2026-01-16T00:00:00Z';
    const props = toolMessagePropsFixture({
      toolName: 'logsink_status',
      args: { scope: 'history', startTime, endTime, sessionId: 'chosen' },
    }).props;
    const report = {
      scope: { kind: 'history', startTime, endTime, sessionId: 'effective' },
      data: { available: true },
    };
    expect(logsinkCardSummary(t, { ...props, output: JSON.stringify(report) }).scope).toBe(
      `History · ${startTime} · ${endTime} · Session key effective`,
    );
    expect(logsinkCardSummary(t, { ...props, running: true, output: JSON.stringify(report) })).toMatchObject({
      state: 'running',
      scope: `Requested history · ${startTime} · ${endTime} · chosen`,
    });
    expect(
      logsinkCardSummary(t, { ...props, output: JSON.stringify({ ...report, scope: { kind: 'history' } }) }).state,
    ).toBe('unavailable');
  });
});
