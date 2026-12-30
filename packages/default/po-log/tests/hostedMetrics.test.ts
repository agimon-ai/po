import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PoHeadlessEventName, PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as metricsStoreExports from '../src/exports/metricsStore';
import { PO_LOG_METRICS_CONTRACT, PO_LOG_METRICS_SERVICE } from '../src/schemas/metricsContract';
import { createLogHubApi } from '../src/services/hubApi';
import { createLogMetricsStore } from '../src/services/metricsStore';
import type { LogMetricsService } from '../src/services/metricsStore/type';
import type { IssuesSource } from '../src/types/issuesSource';
import type { MetricsSource } from '../src/types/metricsSource';
import type { MetricsReport } from '../src/types/webMetrics';
import { openMetricsConnection, type MetricsConnection } from './helpers/metricsConnection';
import { createMetricsForwarder, createServerTelemetry } from './helpers/telemetryScope';

const SESSION_IDS = ['session-alpha-raw', 'session-beta-raw'] as const;

let directory: string;
let database: MetricsConnection;
let store: LogMetricsService;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'po-log-hosted-'));
  database = await openMetricsConnection(join(directory, 'org.sqlite'));
  store = createLogMetricsStore(database);
});

afterEach(async () => {
  await database.close();
  rmSync(directory, { recursive: true, force: true });
});

/** One session's real telemetry hooks, as a session Durable Object runs them: export disabled, observer live. */
async function startSession(sessionId: string) {
  const forwarder = createMetricsForwarder({ resolve: () => store });
  const runtime = createServerTelemetry({ env: { AGENT_TELEMETRY_DISABLED: '1' }, metrics: forwarder });
  const execution = {
    cwd: '/workspace',
    sessionId,
    environment: {},
    model: { provider: 'anthropic', id: 'sonnet' },
    client: { setStatus: vi.fn(), notify: vi.fn() },
  } as unknown as PoHeadlessExecutionContext;
  const disposer = await runtime.activities[0]!.start(execution);
  return {
    async emit(name: PoHeadlessEventName, event: Record<string, unknown>) {
      const hook = runtime.hooks.find((candidate) => candidate.event === name);
      expect(hook, `missing ${name} hook`).toBeDefined();
      await hook!.handle(event as never, execution);
    },
    async close() {
      await forwarder.flush();
      await disposer();
    },
  };
}

const assistantTurn = (usage: Record<string, number>, toolNames: string[]) => ({
  turnIndex: 0,
  message: { role: 'assistant', provider: 'anthropic', model: 'sonnet', stopReason: 'stop', usage },
  toolResults: toolNames.map((toolName) => ({ toolName })),
});

function hubOver(metrics: () => LogMetricsService | undefined) {
  const source = { query: vi.fn(), lastTransport: () => undefined } as unknown as MetricsSource;
  const issues = { query: vi.fn() } as unknown as IssuesSource;
  return createLogHubApi({ source, issues, metrics });
}

describe('metrics captured on a host that exports no telemetry', () => {
  it('reports two sessions recorded through real hooks, read back through the hub API', async () => {
    const alpha = await startSession(SESSION_IDS[0]);
    const beta = await startSession(SESSION_IDS[1]);
    await alpha.emit(
      'turn_end',
      assistantTurn({ input: 100, output: 50, totalTokens: 150, cacheRead: 400 }, ['bash', 'read']),
    );
    await alpha.emit('tool_execution_end', { toolCallId: 'call-1', toolName: 'bash', isError: true, result: {} });
    await beta.emit('turn_end', assistantTurn({ input: 30, output: 20, totalTokens: 50 }, ['bash']));
    await alpha.close();
    await beta.close();
    const app = hubOver(() => store);

    const report = (await (
      await app.fetch(new Request('http://hub/metrics?dimension=session&period=week'))
    ).json()) as MetricsReport;

    expect(report.totals).toMatchObject({
      totalTokens: 200,
      inputTokens: 130,
      outputTokens: 70,
      cachedTokens: 400,
      usageEventCount: 2,
      groupCount: 2,
      failedGroups: 1,
      issueCount: 1,
    });
    expect(report.transport).toBeUndefined();
    expect(report.groups).toHaveLength(2);
    for (const group of report.groups) expect(group.key).toMatch(/^id_[0-9a-f]{8}$/);
    expect(report.groups.map((group) => [group.totalTokens, group.failed])).toEqual([
      [150, true],
      [50, false],
    ]);
    expect(
      report.tools.map((tool) => `${tool.name}:${tool.calls}`).sort((left, right) => left.localeCompare(right)),
    ).toEqual(['bash:2', 'read:1']);

    const second = report.groups[1]!.key;
    const focused = (await (
      await app.fetch(new Request(`http://hub/metrics?dimension=session&period=week&focus=${second}`))
    ).json()) as MetricsReport;
    expect(focused.focus).toBe(second);
    expect(focused.totals.totalTokens).toBe(50);
    expect(focused.tools.map((tool) => [tool.name, tool.calls])).toEqual([['bash', 1]]);
  });

  it('keeps the session names out of the store', async () => {
    const session = await startSession(SESSION_IDS[0]);
    await session.emit('turn_end', assistantTurn({ input: 1, output: 1, totalTokens: 2 }, ['bash']));
    await session.close();

    const rows = JSON.stringify([...(await database.usage()), ...(await database.tools())]);

    expect(rows).toContain('id_');
    expect(rows).not.toContain('session-alpha-raw');
  });
});

describe('the metrics service contract', () => {
  it('names the service a host binds and the log API reads', () => {
    expect(PO_LOG_METRICS_SERVICE).toBe('po/log-metrics');
    expect(PO_LOG_METRICS_CONTRACT).toMatchObject({ name: 'po/log-metrics', scope: 'host' });
    expect(PO_LOG_METRICS_CONTRACT.description?.trim()).toBeTruthy();
  });

  it('is published with the store factory on its own entry', () => {
    expect(Object.keys(metricsStoreExports).sort()).toEqual([
      'HOST_STORE_DIMENSIONS',
      'PO_LOG_HOST_USAGE_CONTRACT',
      'PO_LOG_HOST_USAGE_SERVICE',
      'PO_LOG_METRICS_CONTRACT',
      'PO_LOG_METRICS_SERVICE',
      'PO_RETAINED_LOG_QUERIES',
      'createLogMetricsStore',
      'createUnsupportedLogMetricsService',
      'isLogMetricsStoreError',
      'openLogMetricsStore',
    ]);
  });

  it('provides a refusing metrics service for shared signed-in hosts', async () => {
    const unsupported = metricsStoreExports.createUnsupportedLogMetricsService();
    await expect(unsupported.record([])).resolves.toBeUndefined();
    const app = hubOver(() => unsupported);
    const metricsRes = await app.fetch(new Request('http://hub/metrics?dimension=model&period=week'));
    expect(await metricsRes.json()).toMatchObject({ unavailable: 'unsupported' });
    const issuesRes = await app.fetch(new Request('http://hub/issues'));
    expect(await issuesRes.json()).toMatchObject({ unavailable: 'unsupported' });
  });
});
