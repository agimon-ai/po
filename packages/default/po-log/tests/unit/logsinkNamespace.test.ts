import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { createTelemetryHeaders } from '@agimon-ai/po-core/telemetry';
import { assertToolContract } from '@agimon-ai/po-core/testing';
import type { LogQueryReader } from '@agimon-ai/po-logsink';
import { describe, expect, it, vi } from 'vitest';

import { LOGSINK_METHODS, LOGSINK_TOOL_NAMES, logsinkParameters } from '../../src/schemas/logsink';
import { createLogsinkOperations, createLogsinkTool } from '../../src/services/logsink';
import { createLogsinkNamespace } from '../../src/services/logsinkNamespace';

const sessionId = 'current';
const traceId = 'a'.repeat(32);

function harness() {
  const result = {
    mode: 'filter',
    count: 0,
    total: 0,
    truncated: false,
    results: [],
    pagination: { offset: 0, limit: 100, hasMore: false, nextOffset: null },
  };
  const reader = {
    status: vi.fn().mockResolvedValue({ available: false, reason: 'missing-database' }),
    search: vi.fn().mockResolvedValue(result),
    agentIssues: vi.fn().mockResolvedValue({ issues: [], totalIssues: 0 }),
    trace: vi.fn().mockResolvedValue({ timeline: [], count: 0 }),
    stats: vi.fn().mockResolvedValue({ statistics: [], totalEntries: 0 }),
    services: vi.fn().mockResolvedValue({ services: [], count: 0 }),
    metrics: vi.fn().mockResolvedValue({ totals: { totalRecords: 0 } }),
    usage: vi.fn().mockResolvedValue({
      sort: 'calls',
      order: 'desc',
      coverage: {
        databaseAvailable: true,
        inventoryAvailable: false,
        inventoryReady: null,
        observedEvents: { tool: 0, codemode: 0, skill: 0 },
      },
      totals: {
        items: 0,
        inventoryItems: 0,
        observedItems: 0,
        unknownUsageItems: 0,
        totalCalls: 0,
        totalFailures: 0,
      },
      items: [],
      pagination: { offset: 0, limit: 1000, hasMore: false, nextOffset: null },
    }),
    close: vi.fn().mockResolvedValue(undefined),
  };
  const owner = new AbortController();
  let available = true;
  const createReader = vi.fn(() => reader as unknown as LogQueryReader);
  const operations = createLogsinkOperations({
    sessionId,
    createReader,
    authorize(signal) {
      owner.signal.throwIfAborted();
      signal?.throwIfAborted();
      if (!available) throw new Error('Package is unavailable.');
      return signal ? AbortSignal.any([signal, owner.signal]) : owner.signal;
    },
  });
  const cleanups: (() => void | Promise<void>)[] = [];
  const run = {
    sessionId,
    signal: new AbortController().signal,
    onDispose: (cleanup) => cleanups.push(cleanup),
  } satisfies PoCodemodeRun;
  const recorded = vi.fn();
  const recordingRun = { ...run, record: recorded };
  const namespace = createLogsinkNamespace(operations);
  const members = namespace.bind(recordingRun) as Record<string, (input?: unknown) => Promise<unknown>>;
  return {
    reader,
    recorded,
    result,
    createReader,
    operations,
    namespace,
    members,
    run,
    owner,
    revoke: () => {
      available = false;
    },
    dispose: async () => {
      for (const cleanup of cleanups) await cleanup();
    },
  };
}

const bounds = { startTime: '2026-01-01T00:00:00.000Z', endTime: '2026-01-02T00:00:00.000Z' };

describe('logsink namespace', () => {
  it('has exactly the documented read methods and refuses another owning session', () => {
    const h = harness();
    expect(Object.getPrototypeOf(h.members)).toBeNull();
    expect(Object.keys(h.members)).toEqual([...LOGSINK_METHODS, 'linkedIssueSummary']);
    for (const method of [...LOGSINK_METHODS, 'linkedIssueSummary'])
      expect(h.namespace.declarations).toContain(`${method}(`);
    expect(() => h.namespace.bind({ ...h.run, sessionId: 'other' })).toThrow('another session');
    expect(LOGSINK_TOOL_NAMES).toEqual([
      'logsink_status',
      'logsink_search',
      'logsink_agent_issues',
      'logsink_trace',
      'logsink_stats',
      'logsink_services',
      'logsink_metrics',
      'logsink_usage',
    ]);
  });

  it('defaults all data reads to the active session, including traces and services', async () => {
    const h = harness();
    for (const method of LOGSINK_METHODS.filter((name) => name !== 'status')) {
      await h.members[method](method === 'trace' ? { traceId } : {});
      expect(h.reader[method]).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: createTelemetryHeaders('pi', { PO_SESSION_ID: sessionId })['x-agent-session-id'],
        }),
        expect.any(AbortSignal),
      );
    }
    expect(h.reader.close).toHaveBeenCalledTimes(7);
    expect(await h.members.status()).toEqual({
      scope: {
        kind: 'session',
        sessionId: createTelemetryHeaders('pi', { PO_SESSION_ID: sessionId })['x-agent-session-id'],
      },
      data: { available: false, reason: 'missing-database' },
    });
  });

  it('allows explicit bounded history and returns effective scope', async () => {
    const h = harness();
    const input = { scope: 'history', ...bounds, service: ['pi'] };
    expect(await h.members.search(input)).toMatchObject({ scope: { kind: 'history', ...bounds } });
    expect(h.reader.search).toHaveBeenCalledWith(
      { order: 'desc', limit: 100, offset: 0, includeTotal: false, ...bounds, service: ['pi'] },
      expect.any(AbortSignal),
    );
    expect(input).toEqual({ scope: 'history', ...bounds, service: ['pi'] });
    await h.members.search({ scope: 'history', ...bounds, sessionId: 'other' });
    expect(h.reader.search).toHaveBeenLastCalledWith(
      { order: 'desc', limit: 100, offset: 0, includeTotal: false, ...bounds, sessionId: 'other' },
      expect.any(AbortSignal),
    );
  });

  it('forwards pagination through code mode and fallback tools without losing scope or structured results', async () => {
    const h = harness();
    for (const method of LOGSINK_METHODS.filter((name) => name !== 'status')) {
      const input = {
        scope: 'history',
        ...bounds,
        service: ['pi'],
        ...(method === 'search' ? { query: 'test', order: 'relevance', includeTotal: true } : {}),
        offset: 10,
        limit: 5,
        ...(method === 'trace' ? { traceId } : {}),
        ...(method === 'metrics' ? { toolOffset: 20, toolLimit: 2, timelineOffset: 30, timelineLimit: 3 } : {}),
      };
      const memberResult = await h.members[method](input);
      const tool = createLogsinkTool(method, h.operations);
      const direct = await tool.execute('direct', input, h.run.signal, undefined, {} as PoHeadlessExecutionContext);
      expect(direct.details).toEqual(memberResult);
      expect(direct.content).toEqual([{ type: 'text', text: JSON.stringify(memberResult) }]);
      const { scope: _scope, ...query } = input;
      expect(h.reader[method]).toHaveBeenLastCalledWith(
        method === 'usage' ? { ...query, limit: 1000, offset: 0 } : query,
        expect.any(AbortSignal),
      );
      expect(logsinkParameters(method)).toHaveProperty('properties.offset');
      expect(logsinkParameters(method)).toHaveProperty('properties.limit');
    }
    expect(logsinkParameters('metrics')).toHaveProperty('properties.timelineOffset');
    expect(h.namespace.declarations).toContain('nextOffset: number | null');
    expect(h.namespace.declarations).toContain('timelineOffset?: number');
    expect(h.namespace.declarations).toContain('toolOffset?: number');
  });

  it.each([
    { sessionId: 'other' },
    { scope: 'history' },
    { scope: 'history', startTime: bounds.startTime },
    { scope: 'all' },
    { limit: 1.5 },
    { limit: 1001 },
    { offset: -1 },
    { offset: 1.5 },
    { offset: Number.MAX_SAFE_INTEGER },
    { databasePath: '/private/other.db' },
    { mode: 'hybrid' },
    { startTime: 'not-a-date' },
    { startTime: bounds.endTime, endTime: bounds.startTime },
  ])('rejects invalid or unbounded input before creating a reader: %j', async (input) => {
    const h = harness();
    await expect(h.members.search(input)).rejects.toThrow();
    expect(h.createReader).not.toHaveBeenCalled();
  });

  it('returns detached results and uses the same implementation for direct tools', async () => {
    const h = harness();
    const result = await h.operations.read('search', {});
    result.data.count = 50;
    expect(h.result.count).toBe(0);
    const tool = createLogsinkTool('search', h.operations);
    const direct = await tool.execute('direct', bounds, h.run.signal, undefined, {} as PoHeadlessExecutionContext);
    expect(direct.details).toEqual(await h.members.search(bounds));
  });

  it('records all members under their matching fallback tools with detached arguments and reports', async () => {
    const h = harness();
    for (const [index, method] of LOGSINK_METHODS.entries()) {
      const input = method === 'trace' ? { traceId } : {};
      const value = await h.members[method](input);
      const call = h.recorded.mock.calls[index][0];
      expect(call).toMatchObject({
        name: `logsink.${method}`,
        tool: LOGSINK_TOOL_NAMES[index],
        args: input,
        ok: true,
        ms: expect.any(Number),
      });
      expect(call.ms).toBeGreaterThanOrEqual(0);
      expect(call.args).not.toBe(input);
      expect(call.result.details).toEqual(value);
      expect(call.result.details).not.toBe(value);
      expect(JSON.parse(call.result.content[0].text)).toEqual(value);
      call.result.details.scope.kind = 'mutated';
      expect((value as { scope: { kind: string } }).scope.kind).toBe('session');
    }
  });

  it('keeps a large report whole for the script but cuts record lists in the transcript copy', async () => {
    const h = harness();
    const count = 200;
    const records = Array.from({ length: count }, (_, index) => ({ id: String(index), message: 'x'.repeat(200) }));
    const pagination = { offset: count, limit: count, hasMore: true, nextOffset: count * 2 };
    h.reader.search.mockResolvedValue({
      mode: 'filter',
      count,
      total: 900,
      truncated: true,
      results: records,
      pagination,
    });
    const value = (await h.members.search()) as { data: { results: unknown[] } };
    expect(value.data.results).toHaveLength(count);
    const { details, content } = h.recorded.mock.calls[0][0].result;
    // codemode drops recorded details over 16,000 characters.
    expect(JSON.stringify(details).length).toBeLessThanOrEqual(16_000);
    expect(details).toMatchObject({
      scope: { kind: 'session' },
      data: { count, total: 900, truncated: true, pagination },
    });
    expect(details.data.results.length).toBeLessThan(count);
    expect(details.note).toContain('the script received every record');
    expect(JSON.parse(content[0].text)).toEqual(details);
  });

  it('records query and validation errors once without exposing a successful report', async () => {
    const h = harness();
    const failure = new Error('cannot read retained data');
    h.reader.search.mockRejectedValue(failure);
    await expect(h.members.search({ limit: 1 })).rejects.toBe(failure);
    expect(h.recorded).toHaveBeenCalledOnce();
    expect(h.recorded.mock.calls[0][0]).toMatchObject({
      tool: 'logsink_search',
      args: { limit: 1 },
      ok: false,
      error: failure.message,
      result: { content: [{ type: 'text', text: failure.message }] },
    });
    expect(h.recorded.mock.calls[0][0].result.details).toBeUndefined();
    const invalid = harness();
    await expect(invalid.members.search({ scope: 'history' })).rejects.toThrow('explicit ISO');
    expect(invalid.recorded).toHaveBeenCalledOnce();
    expect(invalid.recorded.mock.calls[0][0]).toMatchObject({ args: { scope: 'history' }, ok: false });
    const headless = harness();
    const members = headless.namespace.bind(headless.run) as Record<string, () => Promise<unknown>>;
    await expect(members.status()).resolves.toHaveProperty('data.available', false);
  });

  it('refuses calls after abort, disposal, or package revocation', async () => {
    const disposed = harness();
    await disposed.dispose();
    await expect(disposed.members.search()).rejects.toThrow('disposed');
    expect(disposed.createReader).not.toHaveBeenCalled();
    const aborted = harness();
    aborted.owner.abort(new Error('Cancelled'));
    await expect(aborted.members.search()).rejects.toThrow('Cancelled');
    expect(aborted.createReader).not.toHaveBeenCalled();
    const revoked = harness();
    revoked.revoke();
    await expect(revoked.members.search()).rejects.toThrow('unavailable');
    expect(revoked.createReader).not.toHaveBeenCalled();
  });

  it.each(['dispose', 'revoke', 'abort'] as const)(
    'discards late results after %s and closes the reader',
    async (action) => {
      const h = harness();
      let resolve!: (result: unknown) => void;
      h.reader.search.mockImplementation(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      const pending = h.members.search();
      if (action === 'dispose') await h.dispose();
      else if (action === 'revoke') h.revoke();
      else h.owner.abort(new Error('Cancelled'));
      resolve(h.result);
      await expect(pending).rejects.toThrow();
      expect(h.reader.close).toHaveBeenCalledOnce();
      expect(h.recorded).toHaveBeenCalledOnce();
      expect(h.recorded.mock.calls[0][0]).toMatchObject({ ok: false });
      expect(h.recorded.mock.calls[0][0].result.details).toBeUndefined();
    },
  );

  it('rechecks authorization after asynchronous cleanup and preserves query failures', async () => {
    const h = harness();
    h.reader.close.mockImplementation(async () => {
      h.revoke();
    });
    await expect(h.members.search()).rejects.toThrow('unavailable');
    const failed = harness();
    failed.reader.search.mockRejectedValue(new Error('query-error'));
    await expect(failed.members.search()).rejects.toThrow('query-error');
    expect(failed.reader.close).toHaveBeenCalledOnce();
  });

  it('formats schema validation errors as member/invalid_args and separates filter and FTS search types', async () => {
    const h = harness();
    expect(h.namespace.declarations).toContain(
      "type LogFtsSearch = LogSearchBase & { query: string; mode?: 'fts'; order?: 'asc' | 'desc' | 'relevance' }",
    );
    expect(h.namespace.declarations).toContain('search(input?: LogFilterSearch | LogFtsSearch)');
    await expect(h.members.search({ order: 'relevance' })).rejects.toMatchObject({
      code: 'member/invalid_args',
      ran: false,
      message: expect.stringContaining('Invalid logsink.search arguments: order: Relevance requires a text query.'),
    });
    expect(h.createReader).not.toHaveBeenCalled();
  });

  it('serves a bounded, redacted linkedIssueSummary and handles missing database', async () => {
    const h = harness();
    h.reader.agentIssues.mockResolvedValueOnce({
      scanned: 2,
      matchingLogs: 2,
      truncated: false,
      coveragePercent: 100,
      oldestScannedTimestamp: '2026-01-01T11:00:00.000Z',
      totalIssues: 2,
      uniqueIncidents: 2,
      byCategory: { api_error: 1, tool_failure: 1 },
      byTool: {},
      byErrorType: {},
      bySession: {},
      issues: [
        {
          category: 'api_error',
          timestamp: '2026-01-01T11:55:00.000Z',
          level: 'error',
          message: 'SECRET_TOKEN sk-live-xyz stack trace',
          service: 'po-server',
          sessionId: createTelemetryHeaders('pi', { PO_SESSION_ID: sessionId })['x-agent-session-id'] ?? null,
          workflowRunId: 'wf-1',
          workflowName: null,
          jobName: null,
          jobId: null,
          agentName: null,
          stepName: null,
          tool: 'tasks.list',
          errorType: 'RateLimitError',
          statusCode: '429',
          model: null,
          detail: 'raw prompt detail',
          traceId: null,
          spanId: null,
          fingerprint: 'fp-api',
          occurrenceCount: 2,
        },
        {
          category: 'tool_failure',
          timestamp: '2026-01-01T11:56:00.000Z',
          level: 'error',
          message: 'wake evaluator diagnostic',
          service: 'po-wake',
          sessionId: createTelemetryHeaders('pi', { PO_SESSION_ID: sessionId })['x-agent-session-id'] ?? null,
          workflowRunId: null,
          workflowName: null,
          jobName: null,
          jobId: null,
          agentName: null,
          stepName: null,
          tool: null,
          errorType: null,
          statusCode: null,
          model: null,
          detail: null,
          traceId: null,
          spanId: null,
          fingerprint: 'fp-eval',
          occurrenceCount: 1,
        },
      ],
      pagination: { offset: 0, limit: 100, hasMore: false, nextOffset: null },
    });

    const summary = (await h.members.linkedIssueSummary({ scope: 'session', limit: 5 })) as {
      available: boolean;
      totalIssues: number;
      excludedIntelligenceDiagnostics: number;
      issues: { issueId: string; category: string; count: number }[];
    };
    expect(summary.available).toBe(true);
    expect(summary.totalIssues).toBe(2);
    expect(summary.excludedIntelligenceDiagnostics).toBe(1);
    expect(summary.issues).toHaveLength(1);
    expect(JSON.stringify(summary)).not.toContain('SECRET_TOKEN');
    expect(JSON.stringify(summary)).not.toContain('raw prompt detail');

    const missing = Object.assign(new Error('missing db'), { code: 'missing-database' });
    h.reader.agentIssues.mockRejectedValueOnce(missing);
    const unavailable = (await h.members.linkedIssueSummary({})) as { available: boolean; reason?: string };
    expect(unavailable).toMatchObject({ available: false, reason: 'missing-database' });

    h.reader.agentIssues.mockRejectedValueOnce(new Error('boom'));
    await expect(h.members.linkedIssueSummary({})).rejects.toThrow('boom');
  });

  it('restricts fork-readonly linkedIssueSummary to session-only without arbitrary filters', async () => {
    const h = harness();
    const forkMembers = h.namespace.bind({ ...h.run, caller: 'fork-readonly', record: h.recorded }) as Record<
      string,
      (input?: unknown) => Promise<unknown>
    >;
    expect(Object.keys(forkMembers)).toEqual(['linkedIssueSummary']);
    h.reader.agentIssues.mockResolvedValue({
      scanned: 0,
      matchingLogs: 0,
      truncated: false,
      coveragePercent: 100,
      issues: [],
      pagination: { offset: 0, limit: 100, hasMore: false, nextOffset: null },
    });

    await expect(forkMembers.linkedIssueSummary({ scope: 'history' })).rejects.toThrow('scope "session"');
    await expect(forkMembers.linkedIssueSummary({ scope: 'history', ...bounds })).rejects.toThrow(
      'does not allow argument',
    );
    await expect(forkMembers.linkedIssueSummary({ scope: 'session', sessionId: 'other-session' })).rejects.toThrow(
      'sessionId',
    );
    await expect(forkMembers.linkedIssueSummary({ scope: 'session', workflowRunId: 'wf-1' })).rejects.toThrow(
      'workflowRunId',
    );
    await expect(forkMembers.linkedIssueSummary({ scope: 'session', startTime: bounds.startTime })).rejects.toThrow(
      'startTime',
    );
    await expect(forkMembers.linkedIssueSummary({ scope: 'session', limit: 9 })).rejects.toThrow('between 1 and 8');
    await expect(forkMembers.linkedIssueSummary('bad')).rejects.toThrow('requires an object');
    expect(h.reader.agentIssues).not.toHaveBeenCalled();

    const ok = (await forkMembers.linkedIssueSummary({ scope: 'session', limit: 5 })) as {
      scope: { kind: string; sessionId?: string };
      available: boolean;
    };
    const storedSessionId = createTelemetryHeaders('pi', { PO_SESSION_ID: sessionId })['x-agent-session-id'];
    expect(ok).toMatchObject({ available: true, scope: { kind: 'session', sessionId: storedSessionId } });
    expect(h.reader.agentIssues).toHaveBeenCalledTimes(1);
    expect(h.reader.agentIssues).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: storedSessionId }),
      expect.any(AbortSignal),
    );
  });
});

it('checks discovery against the bound namespace', () => {
  const { namespace, run } = harness();
  assertCodemodeContract({
    namespace,
    run,
    exceptions: [
      {
        member: 'search',
        fieldPath: '$.data.results[].metadata.*',
        reason: 'Log producers supply arbitrary structured attributes.',
      },
    ],
    examples: `const metrics = (await logsink.metrics()).data;
    const failures: number = metrics.totals.failedGroups;
    const models: Record<string, number> = metrics.tools.rows[0].models;
    const failed: boolean = metrics.groups[0].failed;`,
  });
});

describe('logsink direct tool output contract', () => {
  it('passes assertToolContract for all 8 logsink_* direct tools including oversized trimming', async () => {
    const h = harness();
    const directContext = { sessionId } as unknown as PoHeadlessExecutionContext;
    const sentinel = 'END_OF_LARGE_LOG_RECORD_SENTINEL';
    h.reader.search.mockResolvedValue({
      mode: 'filter',
      count: 1,
      total: 1,
      truncated: false,
      results: [{ id: 'r1', message: 'x'.repeat(40_000) + sentinel }],
      pagination: { offset: 0, limit: 100, hasMore: false, nextOffset: null },
    });
    for (const method of LOGSINK_METHODS) {
      const tool = createLogsinkTool(method, h.operations);
      const args = method === 'trace' ? { traceId } : {};
      if (method === 'search') {
        await assertToolContract(tool, {
          context: directContext,
          oversized: {
            args,
            modelBudgetChars: 32_768,
            fullMarker: sentinel,
          },
        });
      } else {
        await assertToolContract(tool, {
          context: directContext,
          args,
          boundedOutput: `${tool.name} trims oversized JSON via trimToolText when forModel(context) is true`,
        });
      }
    }
  });
});
