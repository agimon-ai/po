import { describe, expect, it, vi } from 'vitest';

import { createAsyncLogMetricsReader } from '../../src/api/metrics.js';
import { createAsyncLogQueryReader } from '../../src/api/queries.js';
import { createPoTelemetryService } from '../../src/telemetry/core/index.js';
import type { PoTelemetryBackend, PoTelemetryRecord } from '../../src/telemetry/core/types.js';
import { createLogSinkLogger } from '../../src/utils/logger.js';

function createMockBackend() {
  const log = vi.fn<PoTelemetryBackend['log']>();
  const backend: PoTelemetryBackend = {
    endpoint: 'http://127.0.0.1:4318',
    endpointSource: 'logsink',
    log,
    runInSpan: async (_name, _attributes, _parent, cb) =>
      cb({
        setAttribute: () => {},
        setError: () => {},
      }),
    flush: async () => {},
  };
  return { backend, log };
}

describe('po-logsink leveled logging', () => {
  it('defaults minimumLogLevel to info in production and drops debug/trace before observer or backend', async () => {
    const records: PoTelemetryRecord[] = [];
    const { backend, log } = createMockBackend();
    const telemetry = createPoTelemetryService({
      serviceName: 'po-logsink-test',
      env: {},
      backend,
      onRecord: (record) => records.push(record),
    });

    expect(telemetry.status().minimumLogLevel).toBe('info');
    expect(telemetry.isLevelEnabled('trace')).toBe(false);
    expect(telemetry.isLevelEnabled('debug')).toBe(false);
    expect(telemetry.isLevelEnabled('info')).toBe(true);

    await telemetry.recordTrace('po.trace.event', { step: 1 });
    await telemetry.recordDebug('po.debug.event', { step: 2 });
    expect(records).toHaveLength(0);
    expect(log).not.toHaveBeenCalled();

    await telemetry.recordEvent('po.info.event', { step: 3 });
    expect(records.map((record) => record.event)).toEqual(['po.info.event']);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('info', 'po.info.event', expect.objectContaining({ step: 3 }), undefined);
  });

  it('defaults minimumLogLevel to debug in named PO_ENVIRONMENT and honors PO_LOG_LEVEL override', async () => {
    const { backend, log } = createMockBackend();
    const devTelemetry = createPoTelemetryService({
      serviceName: 'po-logsink-dev',
      env: { PO_ENVIRONMENT: 'dev' },
      backend,
    });
    expect(devTelemetry.status().minimumLogLevel).toBe('debug');
    expect(devTelemetry.isLevelEnabled('debug')).toBe(true);
    expect(devTelemetry.isLevelEnabled('trace')).toBe(false);
    await devTelemetry.recordDebug('po.dev.debug', { ok: true });
    expect(log).toHaveBeenCalledWith('debug', 'po.dev.debug', expect.objectContaining({ ok: true }), undefined);

    const traceTelemetry = createPoTelemetryService({
      serviceName: 'po-logsink-trace',
      env: { PO_ENVIRONMENT: 'dev', PO_LOG_LEVEL: 'trace' },
      backend,
    });
    expect(traceTelemetry.status().minimumLogLevel).toBe('trace');
    await traceTelemetry.recordTrace('po.dev.trace', { frame: 1 });
    expect(log).toHaveBeenCalledWith('trace', 'po.dev.trace', expect.objectContaining({ frame: 1 }), undefined);
  });

  it('passes minimumLogLevel inside workerData for query and metrics workers', async () => {
    const capturedWorkerData: unknown[] = [];
    const fakeWorkerFactory = vi.fn((_url: URL, options: { workerData?: unknown }) => {
      capturedWorkerData.push(options.workerData);
      const listeners: Array<(message: unknown) => void> = [];
      return {
        on: vi.fn((event: string, listener: (message: unknown) => void) => {
          if (event === 'message') listeners.push(listener);
        }),
        once: vi.fn(),
        postMessage: vi.fn((message: unknown) => {
          const record = message as { id?: number; kind?: string };
          if (record.kind === 'close' && typeof record.id === 'number') {
            for (const listener of listeners) {
              listener({ id: record.id, kind: 'closed', ok: true });
            }
          }
        }),
        terminate: vi.fn(async () => 0),
      };
    });

    const queryReader = createAsyncLogQueryReader({
      dbPath: '/tmp/po-logsink-query.db',
      minimumLogLevel: 'warn',
      workerFactory: fakeWorkerFactory,
    });
    const statusPromise = queryReader.status().catch(() => undefined);
    await queryReader.close();
    await statusPromise;

    const metricsReader = createAsyncLogMetricsReader({
      dbPath: '/tmp/po-logsink-metrics.db',
      minimumLogLevel: 'error',
      workerFactory: fakeWorkerFactory,
    });
    const metricsPromise = metricsReader.getMetrics().catch(() => undefined);
    await metricsReader.close();
    await metricsPromise;

    expect(capturedWorkerData).toEqual([
      { dbPath: '/tmp/po-logsink-query.db', minimumLogLevel: 'warn' },
      { dbPath: '/tmp/po-logsink-metrics.db', inMemory: false, minimumLogLevel: 'error' },
    ]);
  });

  it('gates internal stderr logger by minimumLogLevel', () => {
    const lines: string[] = [];
    const logger = createLogSinkLogger({
      env: {},
      writeStderr: (message) => lines.push(message),
    });

    expect(logger.minimumLevel).toBe('info');
    logger.debug('hidden diagnostic');
    logger.warn('visible warning', { code: 42 });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('[po-logsink] [warn] visible warning code=42');
  });
});
