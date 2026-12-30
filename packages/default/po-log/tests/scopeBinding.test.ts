import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';

import {
  PoHeadlessHost,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
} from '@agimon-ai/po-core/headless';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { Context, Effect, Path } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import route from '../src/extensions/(backend)/api/log/route.server';
import { createLogServerRoot } from '../src/extensions/workspaces/sessions/(backend)/_lib/serverRoot';
import { PO_LOG_METRICS_CONTRACT } from '../src/schemas/metricsContract';
import { createLogMetricsStore } from '../src/services/metricsStore';
import type { IssuesSource } from '../src/types/issuesSource';
import type { MetricsSource } from '../src/types/metricsSource';
import type { MetricsReport } from '../src/types/webMetrics';
import { buildSurface, openEffect } from './helpers/effectRoot';
import { openMetricsConnection, type MetricsConnection } from './helpers/metricsConnection';
import { createMetricsForwarder } from './helpers/telemetryScope';

const { createIssuesSourceMock, createMetricsSourceMock } = vi.hoisted(() => ({
  createIssuesSourceMock: vi.fn(),
  createMetricsSourceMock: vi.fn(),
}));

vi.mock('../src/services/issuesSource', () => ({
  createIssuesSource: createIssuesSourceMock,
  ISSUES_SOURCE_SUPPORTED: true,
}));
vi.mock('../src/services/metricsSource', () => ({ createMetricsSource: createMetricsSourceMock }));

const SESSION = 'id_0000000a';
const TURN = {
  'po.session.id': SESSION,
  'gen_ai.provider.name': 'anthropic',
  'gen_ai.response.model': 'sonnet',
  'gen_ai.usage.total_tokens': 42,
};

let directory: string;
let database: MetricsConnection;
const scopes: PoServerScope[] = [];

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'po-log-scope-'));
  database = await openMetricsConnection(join(directory, 'org.sqlite'));
  createIssuesSourceMock.mockReturnValue({ query: vi.fn() } as unknown as IssuesSource);
});

afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
  await database.close();
  rmSync(directory, { recursive: true, force: true });
  vi.clearAllMocks();
});

/** The server tree a host runs: one global scope, a workspace below it and a session below that. */
async function openTree() {
  const global = await PoServerScope.open('host');
  const workspace = await PoServerScope.open('workspace', global);
  const session = await PoServerScope.open('session', workspace);
  scopes.push(global);
  return { global, session };
}

const sink = (): MetricsSource =>
  ({
    query: vi.fn().mockResolvedValue({
      generatedAt: new Date('2026-01-02T03:04:05.000Z'),
      groupBy: 'session',
      period: 'week',
      bucket: 'day',
      filters: {},
      timeline: [],
      totals: { totalTokens: 7, inputTokens: 4, outputTokens: 3, groupCount: 0, failedGroups: 0, issueCount: 0 },
      groups: [],
      tools: { returnedTools: 0, rows: [] },
    }),
    lastTransport: () => 'http',
  }) as unknown as MetricsSource;

describe('metrics bound to a real server scope after everything mounted', () => {
  it('reaches the session that recorded before it existed and the log API that was asked before it existed', async () => {
    createMetricsSourceMock.mockReturnValue(sink());
    const { global, session } = await openTree();
    const forwarder = createMetricsForwarder({
      resolve: () => session.resolve(PO_LOG_METRICS_CONTRACT),
    });
    const context = Context.empty().pipe(
      Context.add(PO_SERVER_SCOPE_CONTRACT, global.service()),
      Context.add(Path.Path, path.win32 as unknown as Path.Path),
    ) as Context.Context<unknown>;
    const api = await buildSurface(route, context);
    const handler = api.start({ scope: 'host', environment: {}, onNotice: vi.fn() });
    const ask = async () =>
      (await (
        await handler.fetch(new Request('http://hub/metrics?dimension=session&period=week'))
      ).json()) as MetricsReport;

    // Nothing is bound yet: the session queues nothing and the API answers from the sink it falls back to.
    forwarder.record('po.turn.finished', TURN);
    await forwarder.flush();
    const before = await ask();
    expect(before.transport).toBe('http');
    expect(before.totals.totalTokens).toBe(7);
    expect(createMetricsSourceMock).toHaveBeenCalledWith(expect.objectContaining({ path: path.win32 }));

    await global.bind(PO_LOG_METRICS_CONTRACT, createLogMetricsStore(database));
    forwarder.record('po.turn.finished', TURN);
    await forwarder.flush();
    const after = await ask();

    // Only the record made after the bind was kept, and the API now answers from the bound store, not the sink.
    expect(after.transport).toBeUndefined();
    expect(after.totals.totalTokens).toBe(42);
    expect(after.groups.map((group) => group.key)).toEqual([SESSION]);
    handler.close();
  });

  it('forwards what the real session root records once a store is bound, without restarting the session', async () => {
    const { global, session } = await openTree();
    const store = createLogMetricsStore(database);
    // No session id: the root builds telemetry only, without Log Sink queries.
    const agent = { context: { sessionId: undefined }, assertActive: vi.fn() } as unknown as PoHeadlessHostService;
    const host = { context: { onNotice: vi.fn(), homeDirectory: directory } } as unknown as PoServerHostService;
    const root = await openEffect(
      createLogServerRoot,
      Context.make(PoHeadlessHost, agent).pipe(
        Context.add(PO_SERVER_HOST_CONTRACT, host),
        Context.add(PO_SERVER_SCOPE_CONTRACT, session.service()),
        Context.add(PoInvocation, { runExit: (program) => Effect.runPromiseExit(program) }),
      ) as Context.Context<unknown>,
    );
    const execution = {
      cwd: '/workspace',
      sessionId: 'session-raw-name',
      // Export is off, as on a host with no collector: only the metrics observer sees the records.
      environment: { AGENT_TELEMETRY_DISABLED: '1' },
      model: { provider: 'anthropic', id: 'sonnet' },
      client: { setStatus: vi.fn(), notify: vi.fn() },
    } as unknown as PoHeadlessExecutionContext;
    const stop = await root.value.activities[0]!.start(execution);
    const turnEnd = root.value.hooks.find((hook) => hook.event === 'turn_end');
    expect(turnEnd).toBeDefined();
    const finishTurn = () =>
      turnEnd!.handle(
        {
          turnIndex: 0,
          message: {
            role: 'assistant',
            provider: 'anthropic',
            model: 'sonnet',
            stopReason: 'stop',
            usage: { input: 100, output: 50, totalTokens: 150 },
          },
          toolResults: [],
        } as never,
        execution,
      );
    const query = () => store.query({ groupBy: 'session', period: 'week', limit: 20 });

    await finishTurn();
    await global.bind(PO_LOG_METRICS_CONTRACT, store);
    expect((await query()).totals.totalRecords).toBe(0);
    await finishTurn();

    await vi.waitFor(async () => expect((await query()).totals.totalTokens).toBe(150));
    const report = await query();
    expect(report.groups.map((group) => group.key)).toEqual([expect.stringMatching(/^id_[0-9a-f]{8}$/)]);
    expect(JSON.stringify(report)).not.toContain('session-raw-name');
    await stop();
    await root.close();
  });

  it('stops using the store once the host withdraws it', async () => {
    createMetricsSourceMock.mockReturnValue(sink());
    const { global } = await openTree();
    const unbind = await global.bind(PO_LOG_METRICS_CONTRACT, createLogMetricsStore(database));
    const context = Context.empty().pipe(
      Context.add(PO_SERVER_SCOPE_CONTRACT, global.service()),
      Context.add(Path.Path, path.win32 as unknown as Path.Path),
    ) as Context.Context<unknown>;
    const api = await buildSurface(route, context);
    const handler = api.start({ scope: 'host', environment: {}, onNotice: vi.fn() });
    const ask = async () => (await (await handler.fetch(new Request('http://hub/metrics'))).json()) as MetricsReport;

    expect((await ask()).transport).toBeUndefined();
    await unbind();

    expect((await ask()).transport).toBe('http');
    handler.close();
  });
});
