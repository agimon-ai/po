import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { win32 } from 'node:path';

import { expect, it, vi } from 'vitest';

import { createNodeTelemetryHost } from '../src/bin/telemetryHost.js';
import { createStandaloneTelemetry, type NodeTelemetryHost } from '../src/telemetry/node.js';

it('tolerates missing archives but reports failed rotation and preserves the active file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'logsink-rotation-'));
  const file = join(dir, 'rotate.jsonl');
  const report = vi.fn();
  try {
    const sink = await createStandaloneTelemetry({
      resolvedEndpoints: { endpointSource: 'none' },
      workspaceRoot: dir,
      logDir: dir,
      serviceName: 'rotate',
      env: {},
      maxFileSizeBytes: 1,
      maxFileCount: 3,
      host: createNodeTelemetryHost(),
      logger: { warn: vi.fn(), error: report },
    });
    try {
      sink.logger.info('first');
      sink.logger.info('second');
      await sink.flush();
      expect(await readFile(file + '.1', 'utf8')).toContain('first');
      expect(report).not.toHaveBeenCalled();
      await mkdir(file + '.3');
      sink.logger.info('third');
      sink.logger.info('fourth');
      await sink.flush();
      expect(report).toHaveBeenCalledWith(
        expect.stringContaining(file),
        expect.objectContaining({ syscall: 'rename' }),
      );
      expect(await readFile(file, 'utf8')).toContain('third');
    } finally {
      await sink.shutdown();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each([false, true])(
  'drains correlated signals once with isolated credentials (shared URL: %s)',
  async (sharedUrl) => {
    const records: Array<{ path?: string; authorization?: string; body: string }> = [];
    const collector = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += String(chunk);
      records.push({ path: request.url, authorization: request.headers.authorization, body });
      response.setHeader('content-type', 'application/json');
      response.end('{}');
    });
    collector.listen(0, '127.0.0.1');
    await once(collector, 'listening');
    const address = collector.address();
    if (!address || typeof address === 'string') throw new Error('Missing collector address');
    const base = `http://127.0.0.1:${address.port}`;
    const telemetry = await createStandaloneTelemetry({
      serviceName: 'test',
      env: {
        OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'authorization=trace-only',
        OTEL_EXPORTER_OTLP_LOGS_HEADERS: 'authorization=log-only',
      },
      resolvedEndpoints: {
        endpointSource: 'env',
        tracesEndpoint: `${base}${sharedUrl ? '/otlp' : '/v1/traces'}`,
        logsEndpoint: `${base}${sharedUrl ? '/otlp' : '/v1/logs'}`,
      },
      host: createNodeTelemetryHost(),
    });
    const stdout = vi.spyOn(process.stdout, 'write');
    try {
      const failure = new Error('private failure detail');
      let traceId: string | undefined;
      await expect(
        telemetry.runInSpan('test.operation', { attributes: { 'user.prompt': 'private prompt' } }, async () => {
          traceId = telemetry.getTraceContext().traceId;
          telemetry.logger.error('test.failed', { exception: failure });
          throw failure;
        }),
      ).rejects.toBe(failure);
      const closing = telemetry.shutdown();
      expect(telemetry.shutdown()).toBe(closing);
      await closing;
      expect(traceId).toMatch(/^[0-9a-f]{32}$/u);
      expect(records).toHaveLength(2);
      expect(records.map(({ path, authorization }) => [path, authorization])).toEqual(
        expect.arrayContaining([
          [sharedUrl ? '/otlp' : '/v1/logs', 'log-only'],
          [sharedUrl ? '/otlp' : '/v1/traces', 'trace-only'],
        ]),
      );
      for (const { body, authorization } of records) {
        expect(body).toContain(authorization === 'log-only' ? 'resourceLogs' : 'resourceSpans');
        expect(body).toContain(traceId);
        expect(body).not.toContain('private');
      }
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
      await telemetry.shutdown();
      await new Promise<void>((resolve) => collector.close(() => resolve()));
    }
  },
);

it('reports exporter startup failure without exposing secrets and keeps logging locally', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'logsink-fallback-'));
  const report = vi.fn();
  vi.doMock('../src/telemetry/standalone.js', () => ({
    createEffectSignals: async () => {
      throw new TypeError('private token');
    },
  }));
  try {
    const sink = await createStandaloneTelemetry({
      workspaceRoot: dir,
      logDir: dir,
      serviceName: 'fallback',
      env: {},
      resolvedEndpoints: { endpointSource: 'env', logsEndpoint: 'https://example.invalid/logs' },
      host: createNodeTelemetryHost(),
      logger: { warn: vi.fn(), error: report },
    });
    try {
      expect(report).toHaveBeenCalledExactlyOnceWith(
        '[po telemetry] Standalone exporter could not start (type error); using local fallback.',
      );
      sink.logger.info('local record');
      await sink.flush();
      expect(await readFile(join(dir, 'fallback.jsonl'), 'utf8')).toContain('local record');
    } finally {
      await sink.shutdown();
    }
  } finally {
    vi.doUnmock('../src/telemetry/standalone.js');
    await rm(dir, { recursive: true, force: true });
  }
});

it('bounds shutdown against an unresponsive collector', async () => {
  let received = 0;
  const collector = createServer((request) => {
    received += 1;
    request.resume();
  });
  collector.listen(0, '127.0.0.1');
  await once(collector, 'listening');
  const address = collector.address();
  if (!address || typeof address === 'string') throw new Error('Missing collector address');
  const telemetry = await createStandaloneTelemetry({
    serviceName: 'test',
    env: {},
    resolvedEndpoints: { endpointSource: 'env', logsEndpoint: `http://127.0.0.1:${address.port}/v1/logs` },
    host: createNodeTelemetryHost(),
  });
  try {
    telemetry.logger.info('test.hanging');
    const start = performance.now();
    await telemetry.shutdown();
    expect(received).toBe(1);
    expect(performance.now() - start).toBeLessThan(3500);
  } finally {
    await telemetry.shutdown();
    collector.closeAllConnections();
    await new Promise<void>((resolve) => collector.close(() => resolve()));
  }
});

it('requires an explicit NodeTelemetryHost instead of creating a runtime default', async () => {
  await expect(
    createStandaloneTelemetry({
      serviceName: 'missing-host',
      env: {},
      resolvedEndpoints: { endpointSource: 'none' },
    }),
  ).rejects.toThrow(/NodeTelemetryHost/);
});

it('preserves injected Windows path semantics and async context', async () => {
  const calls: Array<{ op: string; path: string }> = [];
  const winHost: NodeTelemetryHost = {
    asyncContext: createNodeTelemetryHost().asyncContext,
    fs: {
      access: async () => undefined,
      appendFile: async (filePath) => {
        calls.push({ op: 'appendFile', path: filePath });
      },
      mkdir: async (dirPath) => {
        calls.push({ op: 'mkdir', path: dirPath });
      },
      rename: async () => undefined,
      stat: async () => ({ size: 0 }),
    },
    path: win32,
    cwd: () => 'C:\\workspace',
    env: {},
  };
  const sink = await createStandaloneTelemetry({
    serviceName: 'win-app',
    env: {},
    resolvedEndpoints: { endpointSource: 'none' },
    host: winHost,
  });
  try {
    expect(sink.filePath).toBe('C:\\workspace\\logs\\telemetry\\win-app.jsonl');
    sink.logger.info('hello windows');
    await sink.flush();
    expect(calls).toEqual([
      { op: 'mkdir', path: 'C:\\workspace\\logs\\telemetry' },
      { op: 'appendFile', path: 'C:\\workspace\\logs\\telemetry\\win-app.jsonl' },
    ]);
  } finally {
    await sink.shutdown();
  }
});
