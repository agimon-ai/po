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

// Producer-only comparison. No external collector, timing assertions or production policy changes.
it.runIf(process.env.PROBE_TELEMETRY === '1')(
  'measures unchanged wake event producers',
  async () => {
    expect(process.env.PROBE_ENVIRONMENT).toBe('test');
    for (const minimumLogLevel of ['info', 'debug'] as const) {
      for (const policy of ['current', 'debug', 'changes'] as const) {
        const { backend } = createMockBackend();
        let emitted = 0,
          bytes = 0,
          pending = 0,
          maxPending = 0,
          attributes = 0,
          info = 0;
        const telemetry = createPoTelemetryService({
          serviceName: 'test',
          env: {},
          minimumLogLevel,
          backend: {
            ...backend,
            log(level, event, fields) {
              emitted++;
              if (level === 'info') info++;
              bytes += Buffer.byteLength(JSON.stringify({ level, event, fields }));
              pending--;
            },
          },
        });
        const start = process.cpuUsage();
        for (let session = 0; session < 30; session++) {
          const writes: Promise<void>[] = [];
          for (let pass = 0; pass < 10; pass++) {
            if (policy === 'changes' && pass > 0) continue;
            if (policy === 'debug' && !telemetry.isLevelEnabled('debug')) continue;
            const send = (event: string, fields: Record<string, unknown>) => {
              attributes++;
              maxPending = Math.max(maxPending, ++pending);
              const data = { session_id: 'test-' + session, ...fields };
              writes.push(policy === 'debug' ? telemetry.recordDebug(event, data) : telemetry.recordEvent(event, data));
            };
            for (let pkg = 0; pkg < 67; pkg++) {
              const name = 'pkg-' + pkg;
              send('po_server.session_selection_step', { phase: 'select', 'selection.package': name, duration_ms: 1 });
              send('po_server.package_build', { name, outcome: 'cache_reuse' });
              send('po_server.package_install', {
                'package.name': name,
                'package.outcome': 'borrowed',
                duration_ms: 1,
                scope: 'session',
              });
            }
            send('po_server.tool_surface_refresh', { trigger: 'selection', outcome: 'unchanged', count: pass + 1 });
          }
          await Promise.all(writes);
        }
        const cpu = process.cpuUsage(start);
        process.stdout.write(
          JSON.stringify({
            minimumLogLevel,
            policy,
            emitted,
            info,
            attributes,
            bytes,
            maxPending,
            cpuUs: cpu.user + cpu.system,
          }) + '\n',
        );
        expect(pending).toBe(0);
        expect(emitted).toBe(attributes);
      }
    }
  },
  30000,
);
it.each(['info', 'debug'] as const)(
  'keeps correlation and redacted failures after dedup overflow at %s',
  async (minimumLogLevel) => {
    const { backend, log } = createMockBackend();
    const telemetry = createPoTelemetryService({ serviceName: 'test', env: {}, backend, minimumLogLevel });
    const fields = { session_id: 'private-session', prompt: 'secret-text', count: 1 };
    await telemetry.recordDebug('step', fields);
    await telemetry.recordEvent('step', fields);
    await telemetry.recordWarning('warning', new Error('secret-text'), fields);
    for (let count = 0; count <= 500; count++) {
      await telemetry.recordError('failure', new Error('secret-text'), { ...fields, count });
    }
    await telemetry.recordError('failure', new Error('secret-text'), { ...fields, count: 0 });
    const levels = log.mock.calls.map(([level]) => level);
    expect(levels.filter((level) => level === 'debug')).toHaveLength(minimumLogLevel === 'debug' ? 1 : 0);
    expect(levels).toContain('info');
    expect(levels).toContain('warn');
    expect(levels.filter((level) => level === 'error')).toHaveLength(502);
    const records = JSON.stringify(log.mock.calls);
    expect(records).not.toContain('secret-text');
    expect(records).not.toContain('private-session');
    const ids = new Set(log.mock.calls.map(([, , attributes]) => attributes.session_id));
    expect([...ids]).toEqual([expect.stringMatching(/^id_/)]);
  },
);
