import type { PoHostTelemetryService } from '@agimon-ai/po-contract';
import { leveledLogger, sanitizedLogger, type TelemetrySanitizer } from '@agimon-ai/po-contract/observability';
import { errorAttributes, sanitizeTelemetryAttributes } from '@agimon-ai/po-logsink/telemetry/core';
import { Effect, Logger, References, Tracer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { hostTelemetryBackend } from '../../src/services/hostTelemetry';

const ITERATIONS = 100_000;

describe('log level drop performance', () => {
  it('drops 100_000 debug calls in hostTelemetryBackend in < 10 ms with 0 sanitizer/exporter invocations', () => {
    const sanitizeAttributes = vi.fn((attrs: Readonly<Record<string, unknown>>) => sanitizeTelemetryAttributes(attrs));
    const sanitizeError = vi.fn((error: unknown) => errorAttributes(error));
    const exporterLog = vi.fn();
    const sanitize: TelemetrySanitizer = {
      attributes: sanitizeAttributes,
      error: sanitizeError,
    };
    const logger = leveledLogger(
      'info',
      sanitizedLogger(
        sanitize,
        Logger.make(() => {
          exporterLog();
        }),
      ),
    );
    const host: PoHostTelemetryService = {
      consoleLogs: false,
      minimumLogLevel: 'info',
      tracer: Tracer.make({ span: () => ({}) as Tracer.Span }),
      logger,
      endpointSource: 'none',
      flush: async () => undefined,
    };
    const backend = hostTelemetryBackend(host, 'po-server');
    const attributes = { session_id: 'perf-session', payload: 'large-diagnostic-payload' };

    // Warm up JIT.
    for (let i = 0; i < 1_000; i += 1) {
      backend.log('debug', 'po_server.perf_warmup', attributes);
    }

    // The fastest sample measures the code; slower ones measure a busy shared runner.
    let elapsedMs = Number.POSITIVE_INFINITY;
    for (let sample = 0; sample < 5; sample += 1) {
      const started = performance.now();
      for (let i = 0; i < ITERATIONS; i += 1) {
        backend.log('debug', 'po_server.perf_debug', attributes);
      }
      elapsedMs = Math.min(elapsedMs, performance.now() - started);
    }

    expect(sanitizeAttributes).toHaveBeenCalledTimes(0);
    expect(sanitizeError).toHaveBeenCalledTimes(0);
    expect(exporterLog).toHaveBeenCalledTimes(0);
    expect(elapsedMs).toBeLessThan(10);
  });

  it('drops Effect.logDebug under References.MinimumLogLevel = Info with 0 sanitizedLogger calls and >= 5x speedup over Debug', () => {
    let sanitizeCalls = 0;
    let innerCalls = 0;
    const sanitize: TelemetrySanitizer = {
      attributes: (attrs) => {
        sanitizeCalls += 1;
        return sanitizeTelemetryAttributes(attrs);
      },
      error: errorAttributes,
    };
    const logger = sanitizedLogger(
      sanitize,
      Logger.make(() => {
        innerCalls += 1;
      }),
    );
    const loggers = new Set([logger]);
    const effectIterations = 10_000;

    const runLoop = (minimum: 'Info' | 'Debug') => {
      const program = Effect.gen(function* () {
        for (let i = 0; i < effectIterations; i += 1) {
          yield* Effect.logDebug('po_server.perf_effect_debug');
        }
      }).pipe(
        Effect.annotateLogs({ session_id: 'perf-session', component: 'po-core', token: 'sk-test-redacted-value' }),
        Effect.provideService(Logger.CurrentLoggers, loggers),
        Effect.provideService(References.MinimumLogLevel, minimum),
      );
      const started = performance.now();
      Effect.runSync(program);
      return performance.now() - started;
    };

    // Warm up JIT.
    runLoop('Info');
    runLoop('Debug');
    // The fastest sample measures the code; slower ones measure a busy shared runner.
    let infoMs = Number.POSITIVE_INFINITY;
    let debugMs = Number.POSITIVE_INFINITY;
    for (let sample = 0; sample < 5; sample += 1) {
      sanitizeCalls = 0;
      innerCalls = 0;

      infoMs = Math.min(infoMs, runLoop('Info'));
      expect(sanitizeCalls).toBe(0);
      expect(innerCalls).toBe(0);

      debugMs = Math.min(debugMs, runLoop('Debug'));
      expect(sanitizeCalls).toBe(effectIterations);
      expect(innerCalls).toBe(effectIterations);
    }
    expect(debugMs / Math.max(infoMs, 0.001)).toBeGreaterThanOrEqual(5);
  });
});
