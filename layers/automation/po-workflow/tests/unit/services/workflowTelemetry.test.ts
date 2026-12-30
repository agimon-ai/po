import { createPoTelemetry } from '@agimon-ai/po-core/telemetry';
import { Logger, Tracer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import {
  createWorkflowLogger,
  createWorkflowTelemetry,
  runWorkflowSpan,
} from '../../../src/services/workflowTelemetry';

function baseLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    event: vi.fn(async () => undefined),
    flush: vi.fn(async () => undefined),
  };
}

describe('scoped workflow telemetry', () => {
  it('runs a step once when the borrowed Effect tracer fails and never flushes the host', async () => {
    const span = vi.fn(() => {
      throw new Error('Tracer unavailable');
    });
    const flush = vi.fn(async () => undefined);
    const telemetry = createWorkflowTelemetry(
      {
        cwd: '/workspace',
        baseEnvironment: {},
        telemetryHost: {
          tracer: Tracer.make({ span }),
          logger: Logger.make(() => undefined),
          endpointSource: 'none',
          flush,
        },
      },
      true,
    );
    const logger = createWorkflowLogger({ ...baseLogger(), runInSpan: telemetry.runInSpan, flush: telemetry.flush });
    const step = vi.fn(async () => 'completed');
    await expect(runWorkflowSpan(logger, 'workflow.step', {}, step)).resolves.toBe('completed');
    expect(step).toHaveBeenCalledOnce();
    expect(span).toHaveBeenCalledOnce();
    await logger.flush?.();
    await telemetry.shutdown();
    expect(flush).not.toHaveBeenCalled();
  });
  it.each(['before', 'after'])('executes work once when the exporter fails %s the callback', async (stage) => {
    const telemetry = createPoTelemetry({
      serviceName: 'test',
      env: {},
      warn: () => {},
      telemetryFactory: async () =>
        ({
          backend: 'otel',
          enabled: true,
          runInSpan: async (_name: string, _options: unknown, work: (span?: unknown) => Promise<unknown>) => {
            if (stage === 'after') await work();
            throw new Error('Exporter unavailable');
          },
        }) as never,
    });
    const logger = createWorkflowLogger({ ...baseLogger(), runInSpan: telemetry.runInSpan });
    const work = vi.fn(async () => 'completed');
    await expect(runWorkflowSpan(logger, 'workflow.run', {}, work)).resolves.toBe('completed');
    expect(work).toHaveBeenCalledOnce();
  });

  it('never retries a failed engine callback', async () => {
    const work = vi.fn(async () => {
      throw new Error('engine failed');
    });
    const runInSpan = vi.fn(async (_name, _attributes, callback) => callback());
    await expect(runWorkflowSpan({ ...baseLogger(), runInSpan }, 'workflow.run', {}, work)).rejects.toThrow(
      'engine failed',
    );
    expect(work).toHaveBeenCalledOnce();
  });

  it('forwards events and cleanup only to the supplied logger', async () => {
    const first = baseLogger();
    const second = baseLogger();
    const firstRun = createWorkflowLogger(first);
    const secondRun = createWorkflowLogger(second);
    const metadata = { attributes: { 'workflow.run.id': 'run-1' } };
    firstRun.info('started');
    firstRun.warn('warning');
    firstRun.error('failed');
    await firstRun.event?.('info', 'workflow.run.started', metadata);
    await firstRun.flush?.();
    await secondRun.event?.('warn', 'workflow.run.paused');
    expect(first.info).toHaveBeenCalledWith('started');
    expect(first.warn).toHaveBeenCalledWith('warning');
    expect(first.error).toHaveBeenCalledWith('failed');
    expect(first.event).toHaveBeenCalledExactlyOnceWith('info', 'workflow.run.started', metadata);
    expect(first.flush).toHaveBeenCalledOnce();
    expect(second.event).toHaveBeenCalledExactlyOnceWith('warn', 'workflow.run.paused');
    expect(second.flush).not.toHaveBeenCalled();
  });

  it('isolates exporter failures without hiding ordinary engine logger failures', async () => {
    const base = baseLogger();
    base.event.mockRejectedValue(new Error('exporter offline'));
    base.flush.mockRejectedValue(new Error('flush unavailable'));
    base.error.mockImplementation(() => {
      throw new Error('engine log unavailable');
    });
    const logger = createWorkflowLogger(base);
    await expect(logger.event?.('error', 'workflow.run.failed')).resolves.toBeUndefined();
    await expect(logger.flush?.()).resolves.toBeUndefined();
    expect(base.warn.mock.calls).toEqual([
      ['Workflow telemetry event could not be recorded.'],
      ['Workflow telemetry could not be flushed.'],
    ]);
    base.warn.mockImplementation(() => {
      throw new Error('diagnostic sink unavailable');
    });
    await expect(logger.flush?.()).resolves.toBeUndefined();
    expect(() => logger.error('engine error')).toThrow('engine log unavailable');
  });

  it('supports callers without an exporter, without creating a process-global client', async () => {
    const base = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const logger = createWorkflowLogger(base);
    await expect(logger.event?.('debug', 'workflow.step.started')).resolves.toBeUndefined();
    await expect(logger.flush?.()).resolves.toBeUndefined();
    expect(base.info).not.toHaveBeenCalled();
    expect(base.warn).not.toHaveBeenCalled();
    expect(base.error).not.toHaveBeenCalled();
  });

  it('defaults debug to a no-op and forwards debug/trace when provided', () => {
    const minimal = createWorkflowLogger({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });
    expect(() => minimal.debug?.('internal tick')).not.toThrow();

    const debug = vi.fn();
    const trace = vi.fn();
    const full = createWorkflowLogger({ ...baseLogger(), debug, trace });
    full.debug?.('scheduler tick');
    full.trace?.('wire frame');
    expect(debug).toHaveBeenCalledExactlyOnceWith('scheduler tick');
    expect(trace).toHaveBeenCalledExactlyOnceWith('wire frame');
  });

  it('forwards host minimumLogLevel so debug records drop at info and emit at debug', async () => {
    const infoLogs = vi.fn();
    const infoTelemetry = createWorkflowTelemetry({
      cwd: '/workspace',
      baseEnvironment: {},
      telemetryHost: {
        minimumLogLevel: 'info',
        tracer: Tracer.nativeTracer,
        logger: Logger.make(({ message }) => infoLogs(message)),
        endpointSource: 'none',
        flush: async () => undefined,
      },
    });
    await infoTelemetry.recordDebug?.('po_workflow.debug_dropped');
    await infoTelemetry.recordEvent('po_workflow.info_kept');
    await infoTelemetry.shutdown();
    expect(infoLogs.mock.calls.flat(2)).not.toContain('po_workflow.debug_dropped');
    expect(infoLogs.mock.calls.flat(2)).toContain('po_workflow.info_kept');

    const debugLogs = vi.fn();
    const debugTelemetry = createWorkflowTelemetry({
      cwd: '/workspace',
      baseEnvironment: {},
      telemetryHost: {
        minimumLogLevel: 'debug',
        tracer: Tracer.nativeTracer,
        logger: Logger.make(({ message }) => debugLogs(message)),
        endpointSource: 'none',
        flush: async () => undefined,
      },
    });
    await debugTelemetry.recordDebug?.('po_workflow.debug_emitted');
    await debugTelemetry.shutdown();
    expect(debugLogs.mock.calls.flat(2)).toContain('po_workflow.debug_emitted');
  });
});
