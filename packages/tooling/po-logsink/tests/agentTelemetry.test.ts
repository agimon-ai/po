/**
 * Agent telemetry integration tests.
 *
 * Verifies the pieces that let agents (vibe-lint, the launcher hop-proxy) ship
 * agent-run telemetry to log-sink and review it:
 *  - ingest-enrichment headers (x-agent-session-id, x-workflow-*) -> queryable columns
 *  - x-agent service fallback when the payload has no service.name
 *  - query filters (session / workflow run / workflow name / job)
 *  - analyze_agent_issues classification
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, resolve } from 'node:path';

import { Layer } from 'effect';
import type { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

import { createNodeLogSinkHost } from '../src/bin/nodeHost.js';
import { createNodeTelemetryHost } from '../src/bin/telemetryHost.js';
import {
  type Container,
  createContainer,
  LogQueryServiceTag,
  LogSinkHostTag,
  LogStorageServiceTag,
} from '../src/container/index.js';
import { createHttpServer } from '../src/server/http.js';
import type { LogQueryService } from '../src/services/LogQueryService.js';
import type { LogStorageService } from '../src/services/LogStorageService.js';
import { hashIdentifier, sanitizeTelemetryAttributes } from '../src/telemetry/core/sanitize.js';
import { buildNodeTelemetryResourceAttributes, createNodeTelemetry } from '../src/telemetry/node.js';

it('preserves redaction boundaries and metadata exceptions across separators', () => {
  expect(
    sanitizeTelemetryAttributes({
      'job.SECRET_name': 'private',
      'job-prompt.name': 'private',
      payload_count: 2,
      'payload-count': 3,
      jobname: 'private',
      'job-name': 'private',
      job_name: 'demo',
      'job.ID': 'raw',
      'tool.result.spill': 'disk',
      'message.duration_ms': 4,
    }),
  ).toEqual({
    payload_count: 2,
    job_name: 'demo',
    'job.ID': hashIdentifier('raw'),
    'tool.result.spill': 'disk',
    'message.duration_ms': 4,
  });
});

const NOW_NANOS = `${Date.now()}000000`;

const enrichmentHeaders = {
  'Content-Type': 'application/json',
  'x-agent-session-id': 'sess-itest',
  'x-workflow-run-id': 'run-itest',
  'x-workflow-name': 'Development',
  'x-workflow-job-name': 'development',
  'x-workflow-job-id': 'job-1',
  'x-agent-parent-session-id': 'sess-parent',
  'x-workflow-run-key': 'run-key-itest',
  'x-workflow-id': 'dev-full',
  'x-workflow-workspace': 'agiflow',
  'x-workflow-step-name': 'Implement',
  'x-workflow-phase': 'job',
  'x-agent': 'claude-code',
};

describe('Node telemetry identity', () => {
  it('builds sanitized process identity resource attributes', () => {
    expect(
      buildNodeTelemetryResourceAttributes('workflow-mcp', '0.22.1', {
        pid: 4321,
        parentPid: 1234,
        startedAt: '2026-08-07T10:00:00.000Z',
      }),
    ).toEqual({
      'service.name': 'workflow-mcp',
      'service.version': '0.22.1',
      'process.pid': 4321,
      'process.parent_pid': 1234,
      'process.start_time': '2026-08-07T10:00:00.000Z',
    });
  });

  it('prefers an explicit component service name over an inherited agent service name', async () => {
    const logDir = mkdtempSync(resolve(tmpdir(), 'log-sink-service-name-'));
    const telemetry = await createNodeTelemetry({
      serviceName: 'browse-tool-http',
      env: { OTEL_SERVICE_NAME: 'codex' },
      discoverEndpoint: false,
      enableTraces: false,
      logDir,
      host: createNodeTelemetryHost(),
    });

    expect(telemetry.backend).toBe('file');
    expect(basename(telemetry.filePath ?? '')).toBe('browse-tool-http.jsonl');

    await telemetry.shutdown();
    rmSync(logDir, { recursive: true, force: true });
  });
});

describe('Node telemetry flush failures', () => {
  /**
   * A rate-limited collector is the realistic failure: OpenTelemetry abandons the
   * retry when Retry-After exceeds the export deadline, then BasicTracerProvider
   * rejects with an *array* of errors rather than an Error. Callers must still
   * receive something they can read.
   */
  it('surfaces OTLP export failures as an AggregateError carrying the cause', async () => {
    const collector = createServer((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '19' });
      res.end('{}');
    });
    await new Promise<void>((ready) => collector.listen(0, '127.0.0.1', ready));
    const { port } = collector.address() as AddressInfo;
    const logDir = mkdtempSync(resolve(tmpdir(), 'log-sink-flush-'));

    try {
      const telemetry = await createNodeTelemetry({
        serviceName: 'flush-test',
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}` },
        discoverEndpoint: false,
        enableTraces: true,
        enableLogs: false,
        logDir,
        host: createNodeTelemetryHost(),
      });

      await telemetry.runInSpan('flush-test.span', {}, async () => undefined);

      const failure = await telemetry.flush().catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure).toBeInstanceOf(Error);
      const aggregate = failure as AggregateError;
      expect(aggregate.errors.length).toBeGreaterThan(0);
      // Flattened, so the array never leaks through as a nested element.
      expect(aggregate.errors.every((entry) => !Array.isArray(entry))).toBe(true);
      expect(aggregate.message).toContain('log-sink telemetry flush failed');

      await telemetry.shutdown();
    } finally {
      await new Promise<void>((closed) => collector.close(() => closed()));
      rmSync(logDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('Agent telemetry', () => {
  let container: Container;
  let app: Hono;
  let storage: LogStorageService;
  let query: LogQueryService;

  beforeEach(async () => {
    container = createContainer(Layer.succeed(LogSinkHostTag, createNodeLogSinkHost()));
    storage = container.get(LogStorageServiceTag);
    query = container.get(LogQueryServiceTag);
    await storage.initializeDatabase(':memory:', true);
    app = createHttpServer(container);
  });

  describe('ingest-enrichment headers', () => {
    it('persists session/workflow headers as queryable columns on /v1/logs', async () => {
      const body = {
        resourceLogs: [
          {
            resource: {
              attributes: [
                { key: 'service.name', value: { stringValue: 'claude-code' } },
                { key: 'service.version', value: { stringValue: '0.28.1' } },
                { key: 'process.pid', value: { intValue: '2468' } },
                { key: 'process.parent_pid', value: { intValue: '1357' } },
                { key: 'process.pgid', value: { intValue: '2400' } },
                { key: 'process.start_time', value: { stringValue: '2026-08-07T10:00:00.000Z' } },
              ],
            },
            scopeLogs: [
              {
                logRecords: [
                  { timeUnixNano: NOW_NANOS, severityNumber: 9, severityText: 'INFO', body: { stringValue: 'hello' } },
                ],
              },
            ],
          },
        ],
      };

      const res = await app.request('/v1/logs', {
        method: 'POST',
        headers: enrichmentHeaders,
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);

      const rows = await query.filterBySession('sess-itest');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        service: 'claude-code',
        sessionId: 'sess-itest',
        workflowRunId: 'run-itest',
        workflowName: 'Development',
        jobName: 'development',
        jobId: 'job-1',
        agentName: 'claude-code',
        parentSessionId: 'sess-parent',
        workflowRunKey: 'run-key-itest',
        workflowId: 'dev-full',
        workflowWorkspace: 'agiflow',
        stepName: 'Implement',
        phase: 'job',
        signalType: 'log',
        pid: 2468,
      });
      expect(rows[0].metadata).toMatchObject({
        'resource.service.version': '0.28.1',
        'process.parent_pid': 1357,
        'process.pgid': 2400,
        'process.start_time': '2026-08-07T10:00:00.000Z',
      });
    });

    it.each([
      {
        name: 'prefers exception attributes over error type and status message',
        status: { code: 2, message: 'status failure' },
        attributes: [
          { key: 'error.type', value: { stringValue: 'FallbackError' } },
          { key: 'exception.type', value: { stringValue: 'TypeError' } },
          { key: 'exception.message', value: { stringValue: 'exception failure' } },
        ],
        errorType: 'TypeError',
        errorMessage: 'exception failure',
      },
      {
        name: 'falls back to error.type and an error status message',
        status: { code: 2, message: 'request aborted' },
        attributes: [{ key: 'error.type', value: { stringValue: 'AbortError' } }],
        errorType: 'AbortError',
        errorMessage: 'request aborted',
      },
      {
        name: 'does not treat an OK status message as an error',
        status: { code: 1, message: 'completed' },
        attributes: [],
        errorType: null,
        errorMessage: null,
      },
      {
        name: 'does not treat an unset status message as an error',
        status: { code: 0, message: 'pending' },
        attributes: [],
        errorType: null,
        errorMessage: null,
      },
      {
        name: 'keeps an exception message even without an error status',
        status: { code: 1, message: 'completed' },
        attributes: [{ key: 'exception.message', value: { stringValue: 'handled exception' } }],
        errorType: null,
        errorMessage: 'handled exception',
      },
    ])('$name on /v1/traces', async ({ status, attributes, errorType, errorMessage }) => {
      const traceId = 'a1b2c3d4e5f6789012345678901234ab';
      const response = await app.request('/v1/traces', {
        method: 'POST',
        headers: enrichmentHeaders,
        body: JSON.stringify({
          resourceSpans: [
            {
              resource: { attributes: [{ key: 'service.name', value: { stringValue: 'po' } }] },
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId,
                      spanId: '1234567890abcdef',
                      name: 'agent.turn',
                      startTimeUnixNano: NOW_NANOS,
                      endTimeUnixNano: NOW_NANOS,
                      status,
                      attributes: [...attributes, { key: 'session_id', value: { stringValue: 'snake-session' } }],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      });

      expect(response.status).toBe(201);
      const [row] = await query.filterBySession('snake-session');
      expect(row).toMatchObject({ signalType: 'span', errorType, errorMessage });
    });

    it.each([
      { attributes: [], errorType: 'AbortError', sessionId: 'snake-session' },
      {
        attributes: [
          { key: 'exception.type', value: { stringValue: 'TypeError' } },
          { key: 'session.id', value: { stringValue: 'dot-session' } },
        ],
        errorType: 'TypeError',
        sessionId: 'dot-session',
      },
      {
        attributes: [
          { key: 'session.id', value: { stringValue: 'dot-session' } },
          { key: 'agent.session.id', value: { stringValue: 'agent-session' } },
        ],
        errorType: 'AbortError',
        sessionId: 'agent-session',
      },
      {
        attributes: [{ key: 'po.session.id', value: { stringValue: 'pi-session' } }],
        errorType: 'AbortError',
        sessionId: 'pi-session',
      },
    ])('maps OTLP log errors and sessions ($sessionId)', async ({ attributes, errorType, sessionId }) => {
      const response = await app.request('/v1/logs', {
        method: 'POST',
        headers: enrichmentHeaders,
        body: JSON.stringify({
          resourceLogs: [
            {
              resource: { attributes: [{ key: 'service.name', value: { stringValue: 'po' } }] },
              scopeLogs: [
                {
                  logRecords: [
                    {
                      timeUnixNano: NOW_NANOS,
                      severityText: 'ERROR',
                      body: { stringValue: 'operation failed' },
                      attributes: [
                        ...attributes,
                        { key: 'error.type', value: { stringValue: 'AbortError' } },
                        { key: 'session_id', value: { stringValue: 'snake-session' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      });

      expect(response.status).toBe(201);
      const [row] = await query.filterBySession(sessionId);
      expect(row).toMatchObject({ signalType: 'log', errorType, sessionId });
      expect(row.metadata).toMatchObject({ 'error.type': 'AbortError' });
    });

    it('redacts sensitive metadata and summarizes prompt payloads by default', async () => {
      const body = {
        resourceLogs: [
          {
            resource: { attributes: [{ key: 'service.name', value: { stringValue: 'claude-code' } }] },
            scopeLogs: [
              {
                logRecords: [
                  {
                    timeUnixNano: NOW_NANOS,
                    severityText: 'INFO',
                    body: { stringValue: 'user test@example.com token=abc123' },
                    attributes: [
                      { key: 'user.email', value: { stringValue: 'test@example.com' } },
                      { key: 'user.prompt', value: { stringValue: 'implement private feature' } },
                      { key: 'process.stdout', value: { stringValue: 'private command output' } },
                      { key: 'gen_ai.usage.input_tokens', value: { intValue: '123' } },
                      { key: 'largest_transcript_entry_projected_bytes', value: { intValue: '4096' } },
                      { key: 'autocompact.tokens_before', value: { intValue: '5000' } },
                      { key: 'auth.token', value: { intValue: '42' } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      };

      const response = await app.request('/v1/logs', {
        method: 'POST',
        headers: enrichmentHeaders,
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(201);

      const [row] = await query.filterBySession('sess-itest');
      const metadata = row.metadata as Record<string, unknown> | null;
      expect(row.message).toContain('[REDACTED_EMAIL]');
      expect(row.message).toContain('token=[REDACTED]');
      expect(metadata?.['user.email']).toBe('[REDACTED]');
      expect(metadata?.['user.prompt']).toMatchObject({ length: 25 });
      expect(metadata?.['process.stdout']).toMatchObject({ length: 22 });
      expect(metadata?.['gen_ai.usage.input_tokens']).toBe('123');
      expect(metadata?.['largest_transcript_entry_projected_bytes']).toBe('4096');
      expect(metadata?.['autocompact.tokens_before']).toBe('5000');
      expect(metadata?.['auth.token']).toBe('[REDACTED]');
    });

    it('serves workflow metrics filtered by model and provider', async () => {
      await storage.insertBatch([
        {
          level: 'info',
          message: 'model_proxy.llm_usage',
          service: '@agimon-ai/model-proxy-mcp',
          workflowRunKey: 'metrics-run-a',
          workflowName: 'Development',
          metadata: {
            'model_proxy.provider': 'openai',
            'model_proxy.model': 'gpt-5.3-codex',
            'gen_ai.usage.input_tokens': 100,
            'gen_ai.usage.output_tokens': 50,
          },
        },
        {
          level: 'info',
          message: 'model_proxy.llm_usage',
          service: '@agimon-ai/model-proxy-mcp',
          workflowRunKey: 'metrics-run-b',
          workflowName: 'Development',
          metadata: {
            'model_proxy.provider': 'gemini',
            'model_proxy.model': 'gemini-2.5-flash',
            'gen_ai.usage.input_tokens': 20,
            'gen_ai.usage.output_tokens': 5,
          },
        },
      ]);

      const response = await app.request('/api/metrics?model=gpt-5.3-codex&provider=openai');
      expect(response.status).toBe(200);
      const body = await response.json();

      expect(body.totals.totalTokens).toBe(150);
      expect(body.groups).toHaveLength(1);
      expect(body.groups[0].key).toBe('metrics-run-a');
    });

    it('passes a bounded timelineLimit through GET /api/metrics', async () => {
      const response = await app.request('/api/metrics?timelineLimit=7');
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.pagination.timeline.limit).toBe(7);

      const tooLarge = await app.request('/api/metrics?timelineLimit=1001');
      expect(tooLarge.status).toBe(500);
    });

    it('joins scalar arrayValue log bodies from Effect OtlpLogger (/v1/logs)', async () => {
      const body = {
        resourceLogs: [
          {
            resource: { attributes: [{ key: 'service.name', value: { stringValue: 'po-server' } }] },
            scopeLogs: [
              {
                logRecords: [
                  {
                    timeUnixNano: NOW_NANOS,
                    severityNumber: 13,
                    severityText: 'WARN',
                    traceId: 'a1b2c3d4e5f6789012345678901234ac',
                    spanId: '1234567890abcdee',
                    body: {
                      arrayValue: {
                        values: [
                          { stringValue: 'binding finalizer failed' },
                          { intValue: 3 },
                          { arrayValue: { values: [{ stringValue: 'nested' }] } },
                          { boolValue: true },
                        ],
                      },
                    },
                  },
                ],
              },
            ],
          },
        ],
      };

      const res = await app.request('/v1/logs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);

      const rows = await query.filterByTrace('a1b2c3d4e5f6789012345678901234ac');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        level: 'warn',
        message: 'binding finalizer failed 3 true',
        spanId: '1234567890abcdee',
      });
    });

    it('reads an Effect exception event only when span attributes lack the error (/v1/traces)', async () => {
      const traceId = 'eeee5555ffff66661111222233335555';
      const exceptionEvent = {
        name: 'exception',
        attributes: [
          { key: 'exception.type', value: { stringValue: 'TimeoutError' } },
          { key: 'exception.message', value: { stringValue: 'upstream timed out' } },
          { key: 'exception.stacktrace', value: { stringValue: 'TimeoutError: upstream timed out\n  at call' } },
        ],
      };
      const span = (spanId: string, attributes: Array<{ key: string; value: { stringValue: string } }>) => ({
        traceId,
        spanId,
        name: `effect span ${spanId}`,
        kind: 1,
        startTimeUnixNano: NOW_NANOS,
        endTimeUnixNano: NOW_NANOS,
        attributes,
        events: [exceptionEvent],
        status: { code: 2, message: 'upstream timed out' },
      });
      const body = {
        resourceSpans: [
          {
            resource: { attributes: [{ key: 'service.name', value: { stringValue: 'po-server' } }] },
            scopeSpans: [
              {
                spans: [
                  span('1111111111111111', []),
                  span('2222222222222222', [{ key: 'exception.type', value: { stringValue: 'LegacyError' } }]),
                ],
              },
            ],
          },
        ],
      };

      const res = await app.request('/v1/traces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);

      const rows = await query.filterByTrace(traceId);
      const fromEvent = rows.find((row) => row.spanId === '1111111111111111');
      const fromAttribute = rows.find((row) => row.spanId === '2222222222222222');
      expect(fromEvent).toMatchObject({
        level: 'error',
        errorType: 'TimeoutError',
        errorMessage: 'upstream timed out',
      });
      expect(fromEvent?.errorStack).toContain('TimeoutError: upstream timed out');
      expect(fromAttribute?.errorType).toBe('LegacyError');
    });

    it('uses x-agent as the service when the payload has no service.name (/v1/traces)', async () => {
      const traceId = 'a1b2c3d4e5f6789012345678901234ab';
      const body = {
        resourceSpans: [
          {
            resource: { attributes: [] },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId,
                    spanId: '1234567890abcdef',
                    name: 'claude_code.tool',
                    startTimeUnixNano: NOW_NANOS,
                    endTimeUnixNano: NOW_NANOS,
                    status: { code: 1 },
                  },
                ],
              },
            ],
          },
        ],
      };

      const res = await app.request('/v1/traces', {
        method: 'POST',
        headers: { ...enrichmentHeaders, 'x-agent': 'codex' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);

      const rows = await query.filterByTrace(traceId);
      expect(rows).toHaveLength(1);
      expect(rows[0].service).toBe('codex');
      expect(rows[0].sessionId).toBe('sess-itest');
    });

    it('enriches the custom /logs endpoint as well', async () => {
      const body = { logs: [{ level: 'info', message: 'custom', service: 'vibe-lint' }] };

      const res = await app.request('/logs', {
        method: 'POST',
        headers: enrichmentHeaders,
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);

      const rows = await query.filterBySession('sess-itest');
      expect(rows).toHaveLength(1);
      expect(rows[0].service).toBe('vibe-lint');
      expect(rows[0].workflowName).toBe('Development');
    });
  });

  describe('query filters', () => {
    beforeEach(async () => {
      await storage.insertBatch([
        {
          level: 'info',
          message: 'a',
          service: 'vibe-lint',
          sessionId: 's1',
          workflowRunId: 'r1',
          workflowName: 'Development',
          jobName: 'dev',
        },
        {
          level: 'info',
          message: 'b',
          service: 'vibe-lint',
          sessionId: 's1',
          workflowRunId: 'r1',
          workflowName: 'Development',
          jobName: 'dev',
        },
        {
          level: 'info',
          message: 'c',
          service: 'codex',
          sessionId: 's2',
          workflowRunId: 'r2',
          workflowName: 'QA',
          jobName: 'qa',
        },
      ]);
    });

    it('filters by session id', async () => {
      expect(await query.filterBySession('s1')).toHaveLength(2);
      expect(await query.filterBySession('s2')).toHaveLength(1);
    });

    it('filters by workflow run id, workflow name, and job name', async () => {
      expect(await query.filterByWorkflowRun('r1')).toHaveLength(2);
      expect(await query.filterByWorkflowName('Development')).toHaveLength(2);
      expect(await query.filterByWorkflowName('QA')).toHaveLength(1);
      expect(await query.filterByJob('qa')).toHaveLength(1);
    });

    it('LogStorageService.queryLogs honors the new filters', async () => {
      const rows = await storage.queryLogs({ sessionId: 's1', jobName: 'dev' });
      expect(rows).toHaveLength(2);
      const none = await storage.queryLogs({ sessionId: 's1', workflowName: 'QA' });
      expect(none).toHaveLength(0);
    });

    it('treats legacy rows without a signal type as logs', async () => {
      storage.getSqliteClient().exec("UPDATE logs SET signal_type = NULL WHERE message = 'a'");

      const rows = await storage.queryLogs({ signalType: 'log' });

      expect(rows).toHaveLength(3);
      expect(rows.find((row) => row.message === 'a')?.signalType).toBe('log');
    });
  });

  describe('analyze_agent_issues', () => {
    beforeEach(async () => {
      await storage.insertBatch([
        {
          level: 'info',
          message: 'claude_code.tool_result',
          service: 'claude-code',
          sessionId: 's1',
          metadata: { success: false, tool_name: 'Read', error_type: 'NotFound', tool_input: '{"file_path":"/x"}' },
        },
        {
          level: 'info',
          message: 'claude_code.tool_result',
          service: 'claude-code',
          sessionId: 's1',
          metadata: { success: true, tool_name: 'Bash' },
        },
        {
          level: 'warn',
          message: 'browse-tool HTTP execute returned tool error',
          service: 'browse-tool-http',
          sessionId: 's1',
          metadata: { 'tool.result.error': true, 'tool.name': 'browser_click' },
        },
        {
          level: 'error',
          message: 'claude_code.api_error',
          service: 'claude-code',
          sessionId: 's1',
          metadata: { error: 'overloaded', status_code: '529', model: 'claude-sonnet-4-5' },
        },
        { level: 'info', message: 'claude_code.user_prompt', service: 'claude-code', sessionId: 's1', metadata: {} },
      ]);
    });

    it('classifies tool failures and API errors, ignoring healthy events', async () => {
      const report = await query.analyzeAgentIssues({ sessionId: 's1' });

      expect(report.totalIssues).toBe(3);
      expect(report.byCategory.tool_failure).toBe(2);
      expect(report.byCategory.api_error).toBe(1);
      expect(report.byTool.Read).toBe(1);
      expect(report.byTool.browser_click).toBe(1);
      expect(report.matchingLogs).toBe(5);
      expect(report.truncated).toBe(false);
      expect(report.coveragePercent).toBe(100);
      expect(report.oldestScannedTimestamp).toBeInstanceOf(Date);

      const failure = report.issues.find((issue) => issue.category === 'tool_failure' && issue.tool === 'Read');
      expect(failure?.tool).toBe('Read');
      expect(failure?.errorType).toBe('NotFound');
    });

    it('keeps caller, page-state, spec, and infrastructure outcomes separate', async () => {
      await storage.insertBatch([
        {
          level: 'warn',
          message: 'browse-tool HTTP execute returned expected failed outcome',
          service: 'browse-tool-http',
          sessionId: 'classified',
          metadata: {
            'browse_tool.error.category': 'caller_execution',
            'tool.name': 'browser_evaluate_script',
          },
        },
        {
          level: 'warn',
          message: 'browse-tool HTTP execute returned expected failed outcome',
          service: 'browse-tool-http',
          sessionId: 'classified',
          metadata: { 'browse_tool.error.category': 'page_state', 'tool.name': 'browser_fill' },
        },
        {
          level: 'warn',
          message: 'browse-tool HTTP execute returned expected failed outcome',
          service: 'browse-tool-http',
          sessionId: 'classified',
          metadata: { 'browse_tool.error.category': 'spec_failure', 'tool.name': 'run_spec' },
        },
        {
          level: 'warn',
          message: 'browse-tool HTTP execute returned tool error',
          service: 'browse-tool-http',
          sessionId: 'classified',
          metadata: {
            'browse_tool.error.category': 'infrastructure_failure',
            'tool.result.error': true,
            'tool.name': 'browser_snapshot',
          },
        },
        {
          level: 'info',
          message: 'po.tool_result',
          service: 'pi',
          sessionId: 'classified',
          metadata: { 'tool.result.error': true, 'tool.name': 'edit', 'failure.kind': 'validation' },
        },
        {
          level: 'info',
          message: 'po.tool_result',
          service: 'pi',
          sessionId: 'classified',
          metadata: { 'tool.result.error': true, 'tool.name': 'bash', 'failure.kind': 'exit_code', exit_code: 1 },
        },
      ]);

      const report = await query.analyzeAgentIssues({ sessionId: 'classified' });

      expect(report.byCategory).toMatchObject({
        caller_error: 2,
        page_state: 1,
        expected_failure: 1,
        infrastructure_failure: 1,
        tool_failure: 1,
      });
    });

    it('scopes issues to the requested session', async () => {
      await storage.insertBatch([
        {
          level: 'info',
          message: 'claude_code.tool_result',
          service: 'claude-code',
          sessionId: 's2',
          metadata: { success: false, tool_name: 'Edit' },
        },
      ]);

      const report = await query.analyzeAgentIssues({ sessionId: 's2' });
      expect(report.totalIssues).toBe(1);
      expect(report.byTool.Edit).toBe(1);
    });

    it('reports partial coverage when scan limit truncates matching logs', async () => {
      const report = await query.analyzeAgentIssues({ sessionId: 's1' }, { scanLimit: 2 });

      expect(report.scanned).toBe(2);
      expect(report.matchingLogs).toBe(5);
      expect(report.truncated).toBe(true);
      expect(report.coveragePercent).toBe(40);
    });

    it('deduplicates repeated events into incidents while retaining occurrence counts', async () => {
      await storage.insertBatch([
        {
          level: 'error',
          message: 'claude_code.api_error',
          service: 'claude-code',
          sessionId: 'dedupe-session',
          metadata: { error: 'request 123 overloaded' },
        },
        {
          level: 'error',
          message: 'claude_code.api_error',
          service: 'claude-code',
          sessionId: 'dedupe-session',
          metadata: { error: 'request 456 overloaded' },
        },
      ]);

      const report = await query.analyzeAgentIssues({ sessionId: 'dedupe-session' });

      expect(report.totalIssues).toBe(2);
      expect(report.uniqueIncidents).toBe(1);
      expect(report.issues).toHaveLength(1);
      expect(report.issues[0].occurrenceCount).toBe(2);
    });

    it('counts terminal exec origins once per call, without attributing unknown exceptions to tools', async () => {
      await storage.insertBatch(
        ['script', 'internal', 'expected', undefined, 'internal'].map((origin, i) => ({
          level: 'info' as const,
          message: 'po.tool_result',
          sessionId: 'origin',
          service: 'pi',
          metadata: {
            success: false,
            'tool.call.id': String(i === 4 ? 1 : i),
            'tool.name': 'exec',
            'failure.origin': origin,
            'failure.reason': 'TypeError',
            tool_input: 'SECRET_SENTINEL',
          },
        })),
      );
      const report = await query.analyzeAgentIssues({ sessionId: 'origin' });
      expect(report.byCategory).toEqual({
        caller_error: 1,
        tool_failure: 1,
        expected_failure: 1,
        unresolved_failure: 1,
      });
      expect(JSON.stringify(report)).not.toContain('SECRET_SENTINEL');
    });
    it('groups redacted tool failures by structured cause without collapsing exit codes or counting spans', async () => {
      const failures = [
        { 'tool.name': 'exec', 'failure.kind': 'validation', 'failure.reason': 'SyntaxError' },
        { 'tool.name': 'exec', 'failure.kind': 'validation', 'failure.reason': 'SyntaxError' },
        { 'tool.name': 'exec', 'failure.kind': 'unknown', 'failure.reason': 'TypeError' },
        { 'tool.name': 'bash', 'failure.kind': 'exit_code', exit_code: 1 },
        { 'tool.name': 'bash', 'failure.kind': 'exit_code', exit_code: 2 },
      ];
      await storage.insertBatch([
        ...failures.map((failure) => ({
          level: 'info' as const,
          message: 'po.tool_result',
          service: 'pi',
          sessionId: 'structured-failures',
          traceId: 'shared-trace',
          metadata: { success: false, tool_input: 'SECRET_SENTINEL', ...failure },
        })),
        {
          level: 'info',
          message: '[SPAN] codemode.exec',
          signalType: 'span',
          service: 'po-codemode',
          sessionId: 'structured-failures',
          errorType: 'ExecFailed',
        },
        {
          level: 'info',
          message: '[SPAN] po.tool_result',
          signalType: 'span',
          service: 'pi',
          sessionId: 'structured-failures',
          traceId: 'shared-trace',
          metadata: { success: false, ...failures[0] },
        },
      ]);

      const report = await query.analyzeAgentIssues({ sessionId: 'structured-failures' });

      expect(report.totalIssues).toBe(5);
      expect(report.uniqueIncidents).toBe(4);
      expect(report.byTool).toEqual({ exec: 3, bash: 2 });
      expect(report.issues.map((issue) => issue.occurrenceCount).sort((left, right) => left - right)).toEqual([
        1, 1, 1, 2,
      ]);
      expect(report.issues.map((issue) => issue.detail)).toEqual(
        expect.arrayContaining([
          'kind=validation;reason=SyntaxError',
          'kind=unknown;reason=TypeError',
          'kind=exit_code;exit_code=1',
          'kind=exit_code;exit_code=2',
        ]),
      );
      expect(new Set(report.issues.map((issue) => issue.fingerprint)).size).toBe(4);
      expect(JSON.stringify(report)).not.toContain('SECRET_SENTINEL');
    });

    it('rejects malformed structured failure values and retains legacy grouping fallback', async () => {
      await storage.insertBatch([
        {
          level: 'info',
          message: 'po.tool_result',
          service: 'pi',
          sessionId: 'invalid-failures',
          metadata: {
            success: false,
            'tool.name': 'exec',
            'failure.kind': 'SECRET_SENTINEL invalid',
            'failure.reason': 'SECRET_SENTINEL invalid',
            exit_code: 'SECRET_SENTINEL',
          },
        },
        {
          level: 'info',
          message: 'po.tool_result',
          service: 'pi',
          sessionId: 'invalid-failures',
          metadata: { success: false, 'tool.name': 'exec' },
        },
      ]);

      const report = await query.analyzeAgentIssues({ sessionId: 'invalid-failures' });

      expect(report.totalIssues).toBe(2);
      expect(report.uniqueIncidents).toBe(1);
      expect(report.issues[0]).toMatchObject({ detail: null, occurrenceCount: 2 });
      expect(JSON.stringify(report)).not.toContain('SECRET_SENTINEL');
    });

    it('keeps nested browser timeouts deduplicated and recovery failures distinct', async () => {
      await storage.insertBatch([
        {
          level: 'warn',
          message: 'browse-tool HTTP execute returned tool error',
          service: 'browse-tool-http',
          sessionId: 'browser-recovery-session',
          traceId: 'timeout-trace',
          errorMessage: 'Task 11111111-1111-1111-1111-111111111111 timed out after 10000ms',
          metadata: {
            'tool.result.error': true,
            'tool.name': 'browser_wait_for',
            'browser.error.code': 'BROWSER_EXTENSION_TASK_TIMEOUT',
          },
        },
        {
          level: 'warn',
          message: 'browse-tool HTTP execute returned tool error',
          service: 'browse-tool-http',
          sessionId: 'browser-recovery-session',
          traceId: 'timeout-trace',
          errorMessage: 'Task 22222222-2222-2222-2222-222222222222 timed out after 10000ms',
          metadata: {
            'tool.result.error': true,
            'tool.name': 'browser_wait_for',
            'browser.error.code': 'BROWSER_EXTENSION_TASK_TIMEOUT',
          },
        },
        {
          level: 'warn',
          message: 'browse-tool HTTP execute returned tool error',
          service: 'browse-tool-http',
          sessionId: 'browser-recovery-session',
          traceId: 'recovery-trace',
          errorMessage: 'Browser target page-1 is recovering. Retry after 9312ms.',
          metadata: {
            'tool.result.error': true,
            'tool.name': 'browser_list_console_messages',
            'browser.error.code': 'BROWSER_EXTENSION_TARGET_RECOVERING',
          },
        },
      ]);

      const report = await query.analyzeAgentIssues({ sessionId: 'browser-recovery-session' });

      expect(report.totalIssues).toBe(3);
      expect(report.uniqueIncidents).toBe(2);
      expect(report.issues.map((issue) => issue.occurrenceCount).sort((left, right) => left - right)).toEqual([1, 2]);
    });
  });
});
