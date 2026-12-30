import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import type { PoHeadlessExecutionContext, PoHeadlessEventName } from '@agimon-ai/po-core/headless';
import { createAsyncLogMetricsReader, createAsyncLogQueryReader } from '@agimon-ai/po-logsink';
import { expect, it, onTestFinished } from 'vitest';

import { createLogHubApi } from '../src/services/hubApi';
import { createLogsinkOperations } from '../src/services/logsink';
import { createMetricsSource } from '../src/services/metricsSource';
import type { MetricsReport } from '../src/types/webMetrics';
import { createServerTelemetry } from './helpers/telemetryScope';

it('exports headless and MCP tool records through a real sink and reads them through the settings API', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'po-metrics-pipeline-'));
  const dbPath = path.join(directory, 'session.db');
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const address = reservation.address();
  if (address === null || typeof address === 'string') throw new Error('No test TCP port');
  const port = address.port;
  await new Promise<void>((resolve, reject) => reservation.close((error) => (error ? reject(error) : resolve())));
  // Both real CLI processes register against this disposable host.
  const hostControlToken = randomBytes(32).toString('hex');
  const registry = createHttpServer((request, response) => {
    request.resume();
    if (
      request.method !== 'POST' ||
      request.headers['x-po-host-control'] !== hostControlToken ||
      request.headers['x-po-csrf'] !== '1'
    ) {
      response.writeHead(403).end();
      return;
    }
    const expiresAt = Date.now() + 60_000;
    const lease = { leaseId: randomUUID(), generation: 1 };
    const replies: Record<string, unknown> = {
      '/api/registry/v1/lock/acquire': { fencingToken: 1, expiresAt },
      '/api/registry/v1/port/claim': { ...lease, port, expiresAt },
      '/api/registry/v1/port/confirm': { confirmed: true },
      '/api/registry/v1/process/register': lease,
      '/api/registry/v1/lock/confirm': { confirmed: true },
      '/api/registry/v1/port/release': { released: true },
      '/api/registry/v1/lock/release': { released: true },
      '/api/registry/v1/process/release': { released: true },
    };
    const reply = replies[request.url ?? ''];
    response.writeHead(reply ? 200 : 404, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
  });
  registry.listen(0, '127.0.0.1');
  onTestFinished(async () => {
    await new Promise<void>((resolve) => registry.close(() => resolve()));
  });
  await once(registry, 'listening');
  const host = registry.address();
  if (!host || typeof host === 'string') throw new Error('No test registry port');
  const server = path.join(directory, '.po', 'agent', 'server');
  await mkdir(server, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(server, 'host-control.json'),
    JSON.stringify({ port: host.port, hostControlToken, bootId: randomUUID() }),
    { mode: 0o600 },
  );
  const endpoint = `http://127.0.0.1:${port}`;
  const require = createRequire(import.meta.url);
  const sinkRoot = path.dirname(require.resolve('@agimon-ai/po-logsink/package.json'));
  const sink = spawn(
    process.execPath,
    [path.join(sinkRoot, 'dist/cli.mjs'), 'http-serve', '--port', String(port), '--db-path', dbPath],
    {
      cwd: directory,
      env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let diagnostics = '';
  sink.stdout.on('data', (chunk: Buffer) => {
    diagnostics = (diagnostics + chunk.toString()).slice(-4000);
  });
  sink.stderr.on('data', (chunk: Buffer) => {
    diagnostics = (diagnostics + chunk.toString()).slice(-4000);
  });
  const exit = once(sink, 'exit');
  const reader = createAsyncLogMetricsReader({ dbPath });
  const source = createMetricsSource({
    cwd: directory,
    env: {},
    packageName: '@agimon-ai/po-log',
    serviceName: 'po',
    workerReader: reader,
    // Never consult another repository's daemon. This tests the offline worker path.
    fetchImpl: async () => {
      throw new Error('Use isolated history');
    },
  });
  const runtime = createServerTelemetry({ minimumLogLevel: 'debug' });
  const execution = {
    cwd: directory,
    sessionId: 'pipeline-session',
    environment: {
      OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
      AGENT_OTEL_TRACES: 'false',
      AGENT_SESSION_ID: 'inherited-parent-must-not-own-this-session',
    },
    model: { provider: 'pipeline-provider', id: 'pipeline-model' },
    client: { setStatus() {}, async notify() {} },
  } as unknown as PoHeadlessExecutionContext;
  let dispose: (() => void | Promise<void>) | undefined;
  const emit = async (event: PoHeadlessEventName, payload: Record<string, unknown> = {}) => {
    const hook = runtime.hooks.find((candidate) => candidate.event === event);
    if (!hook) throw new Error(`Missing telemetry hook ${event}`);
    await hook.handle(payload as never, execution);
  };
  try {
    await expect
      .poll(
        async () => {
          if (sink.exitCode !== null) throw new Error(`Sink exited: ${diagnostics}`);
          try {
            return (await fetch(`${endpoint}/health`, { signal: AbortSignal.timeout(500) })).ok;
          } catch {
            return false;
          }
        },
        { timeout: 10_000 },
      )
      .toBe(true);
    dispose = await runtime.activities[0]!.start(execution);
    await emit('session_start');
    await emit('turn_start', { turnId: 'turn-a' });
    await emit('turn_end', {
      turnId: 'turn-a',
      message: {
        role: 'assistant',
        model: 'pipeline-model',
        provider: 'pipeline-provider',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'private response must not be exported' }],
        usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 5, totalTokens: 135, cost: { total: 0.02 } },
      },
      toolResults: [{ toolName: 'read' }],
    });
    for (const [index, failure] of [
      { kind: 'timeout', reason: 'TimeoutError', exit_code: 124 },
      { kind: 'unknown', reason: 'TypeError' },
      { kind: 'timeout', reason: 'TimeoutError', exit_code: 124 },
    ].entries()) {
      const toolCallId = `external-pipeline-${index}`;
      await emit('tool_execution_start', {
        toolCallId,
        toolName: 'external-read',
        args: { path: 'private-path' },
      });
      await emit('tool_execution_end', {
        toolCallId,
        toolName: 'external-read',
        isError: true,
        result: {
          content: [{ type: 'text', text: 'SECRET_SENTINEL' }],
          details: {
            failure: { kind: failure.kind, reason: failure.reason, message: 'SECRET_SENTINEL' },
            ...(failure.exit_code === undefined ? {} : { exit_code: failure.exit_code }),
            path: 'SECRET_SENTINEL',
          },
        },
      });
    }
    for (const isError of [false, true]) {
      await emit('tool_execution_end', {
        toolCallId: isError ? 'external-bash-error' : 'external-bash-success',
        toolName: 'bash',
        isError,
        result: { details: { expected_exit_count: isError ? 1 : 2, stages: ['SECRET_SENTINEL'] } },
      });
    }
    await emit('agent_settled');
    const app = createLogHubApi({ source });
    await expect
      .poll(
        async () => {
          const response = await app.request('/metrics?dimension=model&period=week');
          const body = (await response.json()) as MetricsReport;
          return { tokens: body.totals?.totalTokens, tools: body.tools?.map((tool) => [tool.name, tool.calls]) };
        },
        { timeout: 10_000 },
      )
      .toEqual({ tokens: 135, tools: [['read', 1]] });
    const response = await app.request('/metrics?dimension=model&period=week');
    const report = (await response.json()) as MetricsReport;
    expect(report.totals).toMatchObject({ inputTokens: 100, outputTokens: 20, totalTokens: 135 });
    expect(report.tools.some((tool) => tool.name === 'read')).toBe(true);
    expect(source.lastTransport()).toBe('worker');
    expect(JSON.stringify(report)).not.toContain('private');
    const http = await fetch(`${endpoint}/api/metrics?groupBy=model&period=week`);
    expect(http.ok).toBe(true);
    expect(((await http.json()) as { totals: { totalTokens: number } }).totals.totalTokens).toBe(135);
    const queries = createLogsinkOperations({
      sessionId: execution.sessionId,
      authorize: (signal) => signal ?? new AbortController().signal,
      createReader: () => createAsyncLogQueryReader({ dbPath }),
    });
    const agentReport = await queries.read('metrics', { period: 'week' });
    expect(agentReport.data.totals.totalTokens).toBe(135);
    const sessionLogs = await queries.read('search', {});
    expect(sessionLogs.data.count).toBeGreaterThan(0);
    expect(sessionLogs.data.results.every((entry) => entry.sessionId === sessionLogs.scope.sessionId)).toBe(true);
    expect(sessionLogs.data.results.map((entry) => entry.metadata)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ 'tool.name': 'bash', success: true, expected_exit_count: 2 }),
        expect.objectContaining({ 'tool.name': 'bash', success: false, expected_exit_count: 1 }),
      ]),
    );
    expect(JSON.stringify(sessionLogs)).not.toContain('SECRET_SENTINEL');
    const issues = await queries.read('agentIssues', {});
    expect(issues.data).toMatchObject({
      totalIssues: 4,
      uniqueIncidents: 3,
      byTool: { 'external-read': 3, bash: 1 },
      truncated: false,
    });
    expect(issues.data.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ detail: expect.stringContaining('TimeoutError'), occurrenceCount: 2 }),
        expect.objectContaining({ detail: expect.stringContaining('TypeError'), occurrenceCount: 1 }),
      ]),
    );
    expect(JSON.stringify(issues)).not.toContain('SECRET_SENTINEL');
    const other = createLogsinkOperations({
      sessionId: 'another-session',
      authorize: (signal) => signal ?? new AbortController().signal,
      createReader: () => createAsyncLogQueryReader({ dbPath }),
    });
    expect((await other.read('search', {})).data.count).toBe(0);
    const historical = await other.read('metrics', {
      scope: 'history',
      startTime: new Date(Date.now() - 86400000).toISOString(),
      endTime: new Date().toISOString(),
      period: 'week',
    });
    expect(historical.data.totals.totalTokens).toBe(135);
    // Query the real stdio MCP server too. External calls are retained as
    // call/result records, not invented token-attribution samples.
    const { stdout: logs } = await promisify(execFile)(
      process.execPath,
      [
        path.join(import.meta.dirname, 'helpers/queryLogSinkMcp.cjs'),
        path.join(sinkRoot, 'package.json'),
        dbPath,
        directory,
      ],
      {
        cwd: directory,
        env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    expect(logs).toContain('po.tool_call');
    expect(logs).toContain('po.tool_result');
    expect(logs).toContain('external-read');
    expect(logs).not.toContain('private');
    expect(logs).toContain('failure.kind');
    expect(logs).toContain('timeout');
    expect(logs).not.toContain('SECRET_SENTINEL');
    await emit('session_shutdown');
  } finally {
    await dispose?.();
    await source.close?.();
    sink.kill('SIGTERM');
    const timer = setTimeout(() => sink.kill('SIGKILL'), 3000);
    try {
      await exit;
    } finally {
      clearTimeout(timer);
    }
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
