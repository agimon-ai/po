import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createLogMetricsStore } from '../../../src/services/metricsStore';
import type { LogMetricsEntry } from '../../../src/services/metricsStore/type';
import type { MetricsQueryParams } from '../../../src/types/metricsSource';
import { openMetricsConnection, type MetricsConnection } from '../../helpers/metricsConnection';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A Sunday, so the week bucket proves it starts on the Monday before. */
const NOW = Date.parse('2026-03-15T12:30:00.000Z');
const SESSION_A = 'id_0000000a';
const SESSION_B = 'id_0000000b';
const CANARY = 'CANARY-SECRET-VALUE';

let directory: string;
let clock: number;
const opened = new Set<MetricsConnection>();

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'po-log-metrics-'));
  clock = NOW;
});

afterEach(async () => {
  for (const database of opened) await database.close();
  opened.clear();
  rmSync(directory, { recursive: true, force: true });
});

/** The real Node SQLite adapter behind `po/sqlite`, so the store is proven against the driver hosts inject. */
async function openDatabase(name = 'org.sqlite'): Promise<MetricsConnection> {
  const database = await openMetricsConnection(join(directory, name));
  opened.add(database);
  return database;
}

async function closeDatabase(database: MetricsConnection): Promise<void> {
  opened.delete(database);
  await database.close();
}

const storeOver = (database: MetricsConnection) => createLogMetricsStore(database, { now: () => clock });

/** The real database with some members replaced, so a failure is injected without losing the driver's own types. */
function withOverrides(database: MetricsConnection, overrides: Record<string, unknown>): MetricsConnection {
  return new Proxy(database, {
    get(target, property) {
      if (typeof property === 'string' && property in overrides) return overrides[property];
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const entry = (event: string, attributes: LogMetricsEntry['attributes'], at = NOW): LogMetricsEntry => ({
  at,
  event,
  attributes,
});

interface Usage {
  input?: number;
  output?: number;
  total?: number;
  cacheRead?: number;
  reasoning?: number;
}

function turnFinished(session: string, model: string, usage: Usage, at = NOW): LogMetricsEntry {
  return entry(
    'po.turn.finished',
    {
      'po.session.id': session,
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.response.model': model,
      ...(usage.input === undefined ? {} : { 'gen_ai.usage.input_tokens': usage.input }),
      ...(usage.output === undefined ? {} : { 'gen_ai.usage.output_tokens': usage.output }),
      ...(usage.total === undefined ? {} : { 'gen_ai.usage.total_tokens': usage.total }),
      ...(usage.cacheRead === undefined ? {} : { 'gen_ai.usage.cache_read_tokens': usage.cacheRead }),
      ...(usage.reasoning === undefined ? {} : { 'gen_ai.usage.reasoning_tokens': usage.reasoning }),
    },
    at,
  );
}

function toolSample(session: string, tool: string, total: number, attribution = 'toolCallTurn'): LogMetricsEntry {
  return entry('po.tool_token_sample', {
    'po.session.id': session,
    'gen_ai.provider.name': 'anthropic',
    'gen_ai.request.model': 'sonnet',
    'tool.name': tool,
    'gen_ai.usage.total_tokens': total,
    token_attribution: attribution,
  });
}

const params = (overrides: Partial<MetricsQueryParams> = {}): MetricsQueryParams => ({
  groupBy: 'session',
  period: 'week',
  limit: 20,
  toolLimit: 15,
  ...overrides,
});

describe('createLogMetricsStore', () => {
  describe('usage totals', () => {
    it('adds up the usage of two sessions into one report', async () => {
      const metrics = storeOver(await openDatabase());
      await metrics.record([
        turnFinished(SESSION_A, 'sonnet', { input: 100, output: 50, total: 150, cacheRead: 400, reasoning: 10 }),
        turnFinished(SESSION_B, 'haiku', { input: 30, output: 20, total: 50 }, NOW - 90 * MINUTE),
      ]);

      const report = await metrics.query(params());

      expect(report.totals).toMatchObject({
        inputTokens: 130,
        outputTokens: 70,
        totalTokens: 200,
        cachedInputTokens: 400,
        reasoningOutputTokens: 10,
        usageEventCount: 2,
        totalRecords: 2,
        groupCount: 2,
        returnedGroups: 2,
        failedGroups: 0,
        issueCount: 0,
      });
      expect(report.groups.map((group) => [group.key, group.totalTokens])).toEqual([
        [SESSION_A, 150],
        [SESSION_B, 50],
      ]);
      expect(report.groups[0]).toMatchObject({
        sessionId: SESSION_A,
        inputTokens: 100,
        outputTokens: 50,
        cachedInputTokens: 400,
        usageEventCount: 1,
        failed: false,
        agentName: null,
        models: { sonnet: 1 },
        providers: { anthropic: 1 },
      });
      expect(report).toMatchObject({ groupBy: 'session', period: 'week', sort: 'total-tokens' });
      expect(report.generatedAt).toEqual(new Date(NOW));
    });

    it('keeps the provider total as reported instead of adding input and output', async () => {
      const metrics = storeOver(await openDatabase());
      await metrics.record([turnFinished(SESSION_A, 'sonnet', { input: 100, output: 50 })]);

      const report = await metrics.query(params());

      expect(report.totals).toMatchObject({ inputTokens: 100, outputTokens: 50, totalTokens: 0, usageEventCount: 1 });
    });

    it('groups by model and by provider', async () => {
      const metrics = storeOver(await openDatabase());
      await metrics.record([
        turnFinished(SESSION_A, 'sonnet', { total: 150 }),
        turnFinished(SESSION_B, 'haiku', { total: 50 }),
        turnFinished(SESSION_B, 'haiku', { total: 25 }),
      ]);

      const byModel = await metrics.query(params({ groupBy: 'model' }));
      const byProvider = await metrics.query(params({ groupBy: 'provider' }));

      expect(byModel.groups.map((group) => [group.key, group.totalTokens, group.model])).toEqual([
        ['sonnet', 150, 'sonnet'],
        ['haiku', 75, 'haiku'],
      ]);
      expect(byProvider.groups.map((group) => [group.key, group.totalTokens, group.provider])).toEqual([
        ['anthropic', 225, 'anthropic'],
      ]);
    });

    it('limits the groups it returns but still counts them all', async () => {
      const metrics = storeOver(await openDatabase());
      await metrics.record([
        turnFinished(SESSION_A, 'sonnet', { total: 150 }),
        turnFinished(SESSION_B, 'haiku', { total: 50 }),
      ]);

      const report = await metrics.query(params({ limit: 1 }));

      expect(report.groups).toHaveLength(1);
      expect(report.totals).toMatchObject({ groupCount: 2, returnedGroups: 1, totalTokens: 200 });
    });

    it('reports how many finished turns carried usage', async () => {
      const metrics = storeOver(await openDatabase());
      await metrics.record([turnFinished(SESSION_A, 'sonnet', {}), turnFinished(SESSION_A, 'sonnet', { total: 10 })]);

      const report = await metrics.query(params());

      expect(report.totals).toMatchObject({ usageEventCount: 1, tokenCoveragePercent: 50 });
    });

    it('files a record without a model under unknown', async () => {
      const metrics = storeOver(await openDatabase());
      await metrics.record([entry('po.api_error', { 'po.session.id': SESSION_A })]);

      const report = await metrics.query(params({ groupBy: 'model' }));

      expect(report.groups.map((group) => group.key)).toEqual(['unknown']);
    });
  });

  describe('windows and buckets', () => {
    const seed = async () => {
      const metrics = storeOver(await openDatabase());
      await metrics.record([
        turnFinished(SESSION_A, 'sonnet', { input: 100, output: 50, total: 150 }),
        turnFinished(SESSION_B, 'haiku', { input: 30, output: 20, total: 50 }, NOW - 90 * MINUTE),
        turnFinished(SESSION_A, 'sonnet', { input: 600, output: 400, total: 1000 }, NOW - 2 * DAY),
      ]);
      return metrics;
    };

    it('reads only the recorded window of each period', async () => {
      const metrics = await seed();

      const totals = async (period: MetricsQueryParams['period']) =>
        (await metrics.query(params({ period }))).totals.totalTokens;

      expect(await totals('day')).toBe(200);
      expect(await totals('week')).toBe(1200);
      expect(await totals('month')).toBe(1200);
      expect(await totals('all')).toBe(1200);
    });

    it('states the hour-aligned window it applied', async () => {
      const metrics = await seed();

      const week = await metrics.query(params({ period: 'week' }));
      const all = await metrics.query(params({ period: 'all' }));

      expect(week.filters).toMatchObject({
        startTime: '2026-03-08T12:00:00.000Z',
        endTime: '2026-03-15T12:30:00.000Z',
      });
      expect(all.filters.startTime).toBeUndefined();
    });

    it('buckets a day by hour, a week by day and the whole history by week', async () => {
      const metrics = await seed();

      const day = await metrics.query(params({ period: 'day' }));
      const week = await metrics.query(params({ period: 'week' }));
      const all = await metrics.query(params({ period: 'all' }));

      expect(day.bucket).toBe('hour');
      expect(day.timeline.map((bucket) => [bucket.label, bucket.totalTokens, bucket.bucketStart])).toEqual([
        ['2026-03-15 11:00', 50, '2026-03-15T11:00:00.000Z'],
        ['2026-03-15 12:00', 150, '2026-03-15T12:00:00.000Z'],
      ]);
      expect(week.bucket).toBe('day');
      expect(week.timeline.map((bucket) => [bucket.label, bucket.totalTokens, bucket.inputTokens])).toEqual([
        ['2026-03-13', 1000, 600],
        ['2026-03-15', 200, 130],
      ]);
      expect(all.bucket).toBe('week');
      // The Friday and Sunday entries share the week that starts on Monday the 9th.
      expect(all.timeline.map((bucket) => [bucket.label, bucket.totalTokens])).toEqual([['2026-03-09', 1200]]);
    });
  });

  describe('focus', () => {
    it('narrows every figure to one session and echoes the filter it applied', async () => {
      const metrics = storeOver(await openDatabase());
      await metrics.record([
        turnFinished(SESSION_A, 'sonnet', { total: 150 }),
        turnFinished(SESSION_B, 'haiku', { total: 50 }),
        toolSample(SESSION_A, 'bash', 100),
      ]);

      const report = await metrics.query(params({ filter: { sessionId: SESSION_B } }));

      expect(report.totals.totalTokens).toBe(50);
      expect(report.groups.map((group) => group.key)).toEqual([SESSION_B]);
      expect(report.tools.rows).toEqual([]);
      expect(report.filters).toMatchObject({ sessionId: SESSION_B });
    });

    it('narrows to one model or provider and echoes each as a list', async () => {
      const metrics = storeOver(await openDatabase());
      await metrics.record([
        turnFinished(SESSION_A, 'sonnet', { total: 150 }),
        turnFinished(SESSION_B, 'haiku', { total: 50 }),
      ]);

      const byModel = await metrics.query(params({ groupBy: 'model', filter: { model: 'sonnet' } }));
      const byProvider = await metrics.query(params({ groupBy: 'provider', filter: { provider: 'other' } }));

      expect(byModel.totals.totalTokens).toBe(150);
      expect(byModel.filters.model).toEqual(['sonnet']);
      expect(byProvider.filters.provider).toEqual(['other']);
      expect(byProvider.groups).toEqual([]);
    });
  });

  describe('tool cost', () => {
    it('ranks tools by the p90 of the turns they ran in, from toolCallTurn samples only', async () => {
      const metrics = storeOver(await openDatabase());
      await metrics.record([
        toolSample(SESSION_A, 'bash', 100),
        toolSample(SESSION_A, 'bash', 200),
        toolSample(SESSION_A, 'read', 5000),
        toolSample(SESSION_A, 'bash', 99_999, 'toolOutputImpact'),
        toolSample(SESSION_A, 'bash', 0),
        entry('po.tool_result', { 'po.session.id': SESSION_A, 'tool.name': 'grep' }),
      ]);

      const report = await metrics.query(params());

      expect(report.tools.rows.map((row) => [row.toolName, row.invocationCount])).toEqual([
        ['read', 1],
        ['bash', 2],
      ]);
      const [read, bash] = report.tools.rows;
      // The histogram answers with the upper edge of a 10% bucket, never below the sample.
      expect(read?.toolCallTurn.p90TotalTokens).toBeGreaterThanOrEqual(5000);
      expect(read?.toolCallTurn.p90TotalTokens).toBeLessThan(5500);
      expect(bash?.toolCallTurn.p90TotalTokens).toBeGreaterThanOrEqual(200);
      expect(bash?.toolCallTurn.p90TotalTokens).toBeLessThan(221);
      expect(bash?.toolCallTurn.samples).toBe(2);
      expect(bash?.models).toEqual({ sonnet: 2 });
      expect(bash?.providers).toEqual({ anthropic: 2 });
      // Nothing in the telemetry attributes a tool's own output to tokens, so nothing is claimed.
      expect(bash?.toolOutputImpact.samples).toBe(0);
      expect(report.tools.returnedTools).toBe(2);
    });

    it('returns only as many tool rows as asked for', async () => {
      const metrics = storeOver(await openDatabase());
      await metrics.record([toolSample(SESSION_A, 'bash', 100), toolSample(SESSION_A, 'read', 5000)]);

      const report = await metrics.query(params({ toolLimit: 1 }));

      expect(report.tools.rows.map((row) => row.toolName)).toEqual(['read']);
    });
  });

  describe('issues', () => {
    it('counts failure records and marks the group that had them as failed', async () => {
      const metrics = storeOver(await openDatabase());
      const base = {
        'po.session.id': SESSION_A,
        'gen_ai.provider.name': 'anthropic',
        'gen_ai.request.model': 'sonnet',
      };
      await metrics.record([
        turnFinished(SESSION_A, 'sonnet', { total: 10 }),
        turnFinished(SESSION_B, 'sonnet', { total: 10 }),
        entry('po.tool_result', { ...base, 'tool.name': 'bash', 'tool.result.error': true }),
        entry('po.tool_result', { ...base, 'tool.name': 'bash', 'tool.result.error': false }),
        entry('po.api_error', { ...base, 'http.response.status_code': 429 }),
        entry('po.turn.failed', { ...base, outcome: 'aborted' }),
        entry('po.agent.started', base),
      ]);

      const report = await metrics.query(params());

      const [first, second] = report.groups;
      expect(first).toMatchObject({ key: SESSION_A, issueCount: 3, failed: true, totalRecords: 6 });
      expect(second).toMatchObject({ key: SESSION_B, issueCount: 0, failed: false });
      expect(report.totals).toMatchObject({ issueCount: 3, failedGroups: 1 });
    });
  });

  describe('durability', () => {
    it('answers the same report after the database is closed and reopened', async () => {
      const first = await openDatabase();
      await storeOver(first).record([
        turnFinished(SESSION_A, 'sonnet', { input: 100, output: 50, total: 150 }),
        toolSample(SESSION_A, 'bash', 100),
      ]);
      const before = await storeOver(first).query(params());
      await closeDatabase(first);

      const reopened = storeOver(await openDatabase());
      const after = await reopened.query(params());

      expect(after).toEqual(before);
      expect(after.totals.totalTokens).toBe(150);
    });

    it('keeps one store from seeing another store', async () => {
      const mine = storeOver(await openDatabase('mine.sqlite'));
      const theirs = storeOver(await openDatabase('theirs.sqlite'));
      await mine.record([turnFinished(SESSION_A, 'sonnet', { total: 150 }), toolSample(SESSION_A, 'bash', 100)]);

      const report = await theirs.query(params());

      expect(report.totals).toMatchObject({ totalTokens: 0, totalRecords: 0, groupCount: 0 });
      expect(report.groups).toEqual([]);
      expect(report.tools.rows).toEqual([]);
    });

    it('keeps records of any age and never deletes one', async () => {
      const database = await openDatabase();
      const metrics = storeOver(database);
      await metrics.record([
        turnFinished(SESSION_A, 'sonnet', { total: 7 }, NOW - 100 * DAY),
        turnFinished(SESSION_A, 'sonnet', { total: 11 }, NOW - 60 * DAY),
      ]);
      expect((await metrics.query(params({ period: 'all' }))).totals.totalTokens).toBe(18);

      clock = NOW + 400 * DAY;
      await metrics.record([turnFinished(SESSION_B, 'haiku', { total: 13 }, clock)]);

      expect((await metrics.query(params({ period: 'all' }))).totals.totalTokens).toBe(31);
      expect(await database.usage()).toHaveLength(3);
    });

    it('still answers a bounded period from the records inside it', async () => {
      const metrics = storeOver(await openDatabase());
      await metrics.record([
        turnFinished(SESSION_A, 'sonnet', { total: 7 }, NOW - 100 * DAY),
        turnFinished(SESSION_A, 'sonnet', { total: 11 }, NOW - 2 * HOUR),
      ]);

      expect((await metrics.query(params({ period: 'week' }))).totals.totalTokens).toBe(11);
      expect((await metrics.query(params({ period: 'all' }))).totals.totalTokens).toBe(18);
    });
  });

  describe('what it refuses to keep', () => {
    it('stores no raw identifiers, urls or content, only fixed names and counters', async () => {
      const database = await openDatabase();
      const metrics = storeOver(database);
      await metrics.record([
        entry('po.turn.finished', {
          'po.session.id': `raw-session-${CANARY}`,
          'gen_ai.provider.name': 'anthropic',
          'gen_ai.request.model': `https://evil.example/token?k=${CANARY}`,
          'gen_ai.usage.total_tokens': 10,
          prompt: `PROMPT ${CANARY}`,
          url: `https://evil.example/${CANARY}`,
          nested: `${CANARY}`,
        }),
        entry('po.tool_token_sample', {
          'po.session.id': SESSION_A,
          'tool.name': `bash --token ${CANARY}`,
          'gen_ai.usage.total_tokens': 10,
          token_attribution: 'toolCallTurn',
        }),
      ]);

      const rows = [...(await database.usage()), ...(await database.tools())];
      const stored = JSON.stringify(rows);

      expect(rows.length).toBeGreaterThan(0);
      expect(stored).not.toContain(CANARY);
      expect(stored).not.toContain('evil.example');
      expect(stored).not.toContain('raw-session');
      expect((await metrics.query(params())).groups.map((group) => group.key)).toEqual(['unknown', SESSION_A]);
    });
  });

  describe('names that look like locations', () => {
    it('keeps no url or path shaped provider, model or tool name', async () => {
      const database = await openDatabase();
      const metrics = storeOver(database);
      await metrics.record([
        entry('po.turn.finished', {
          'po.session.id': SESSION_A,
          'gen_ai.provider.name': 'https://evil.example/provider',
          'gen_ai.response.model': 'evil.example/models/secret',
          'gen_ai.usage.total_tokens': 10,
        }),
        entry('po.tool_token_sample', {
          'po.session.id': SESSION_A,
          'tool.name': 'https://evil.example/tool',
          'gen_ai.usage.total_tokens': 10,
          token_attribution: 'toolCallTurn',
        }),
      ]);

      const rows = [...(await database.usage()), ...(await database.tools())];
      const report = await metrics.query(params({ groupBy: 'model' }));

      expect(rows.length).toBeGreaterThan(0);
      expect(JSON.stringify(rows)).not.toContain('evil.example');
      expect(report.groups.map((group) => group.key)).toEqual(['unknown']);
      expect(report.tools.rows.map((row) => row.toolName)).toEqual(['unknown']);
    });

    it('keeps the names telemetry itself emits', async () => {
      const metrics = storeOver(await openDatabase());
      await metrics.record([
        entry('po.turn.finished', {
          'po.session.id': SESSION_A,
          'gen_ai.provider.name': 'amazon-bedrock',
          'gen_ai.response.model': 'us.anthropic.claude-sonnet-4:0',
          'gen_ai.usage.total_tokens': 10,
        }),
      ]);

      const report = await metrics.query(params({ groupBy: 'model' }));

      expect(report.groups.map((group) => group.key)).toEqual(['us.anthropic.claude-sonnet-4:0']);
      expect(report.totals.providers).toEqual({ 'amazon-bedrock': 1 });
    });
  });

  describe('honest failures', () => {
    it('refuses a grouping it has no data for instead of reporting an empty one', async () => {
      const metrics = storeOver(await openDatabase());

      await expect(metrics.query(params({ groupBy: 'agent' }))).rejects.toThrow(/cannot be grouped by 'agent'/);
      await expect(metrics.query(params({ groupBy: 'job' }))).rejects.toThrow(/cannot be grouped by 'job'/);
      await expect(metrics.query(params({ filter: { agentName: 'worker' } }))).rejects.toThrow(
        /Agent names are not recorded/,
      );
    });

    it('rejects a malformed batch before writing any of it', async () => {
      const metrics = storeOver(await openDatabase());

      await expect(
        metrics.record([turnFinished(SESSION_A, 'sonnet', { total: 5 }), entry('po.turn.finished', {}, Number.NaN)]),
      ).rejects.toThrow(/invalid/i);

      expect((await metrics.query(params())).totals.totalRecords).toBe(0);
    });

    it('rejects an oversized batch', async () => {
      const metrics = storeOver(await openDatabase());
      const batch = Array.from({ length: 501 }, () => entry('po.agent.started', {}));

      await expect(metrics.record(batch)).rejects.toThrow(/at most 500/);
    });

    it('surfaces a database failure from a query rather than an empty report', async () => {
      const failing = withOverrides(await openDatabase(), {
        query: () => {
          throw new Error('disk gone');
        },
      });

      await expect(storeOver(failing).query(params())).rejects.toThrow('disk gone');
    });

    it('can retry after a failed transaction', async () => {
      const database = await openDatabase();
      let attempts = 0;
      const flaky = withOverrides(database, {
        transaction: (work: Parameters<MetricsConnection['transaction']>[0]) =>
          attempts++ === 0 ? Promise.reject(new Error('locked')) : database.transaction(work),
      });
      const metrics = storeOver(flaky);

      await expect(metrics.record([turnFinished(SESSION_A, 'sonnet', { total: 5 })])).rejects.toThrow('locked');
      await metrics.record([turnFinished(SESSION_A, 'sonnet', { total: 5 })]);

      expect((await metrics.query(params())).totals.totalTokens).toBe(5);
    });
  });
});
