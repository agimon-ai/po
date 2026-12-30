import type { PoRuntimeMetricsService } from '@agimon-ai/po-contract';
import { AggregationTemporality, DataPointType, InMemoryMetricExporter } from '@opentelemetry/sdk-metrics';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import {
  createNodeMetrics,
  PO_OPERATION_BUCKETS_SECONDS,
  type PoOperationName,
  resolveMetricsEndpoint,
} from '../../src/telemetry/metrics.js';

/** Every exported point of one metric, across all periodic and shutdown exports. */
function points(exporter: InMemoryMetricExporter, name: string) {
  return exporter
    .getMetrics()
    .flatMap((resource) => resource.scopeMetrics.flatMap((scope) => scope.metrics))
    .filter((metric) => metric.descriptor.name === name);
}

function deltaTotal(exporter: InMemoryMetricExporter, name: string, attributes: object): number {
  return points(exporter, name)
    .flatMap((metric) => metric.dataPoints as Array<{ attributes: object; value: unknown }>)
    .filter((point) => JSON.stringify(point.attributes) === JSON.stringify(attributes))
    .reduce((sum, point) => sum + (point.value as number), 0);
}

describe('createNodeMetrics', () => {
  it('exports the catalog with bounded labels and delta operation histograms', async () => {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.DELTA);
    const diagnostics = { native_read_count: 3, native_read_bytes: 100, ripgrep_truncations: 0 };
    let delayDisabled = false;
    const disconnect = vi.fn();
    let cpuTick = 0;
    const runtimeMetrics: PoRuntimeMetricsService = {
      observeGc: (record) =>
        Effect.acquireRelease(
          Effect.sync(() => record({ duration: 25, major: false, kind: 'minor' })),
          () =>
            Effect.sync(() => {
              disconnect();
            }),
        ),
      memoryUsage: () => ({ rss: 100, heapTotal: 80, heapUsed: 60, external: 10, arrayBuffers: 5 }),
      cpuUsage: () => {
        cpuTick += 1;
        return { user: cpuTick * 1_000_000, system: cpuTick * 500_000 };
      },
      eventLoopUtilization: (current, previous) =>
        current && previous ? { idle: 1, active: 1, utilization: 0.5 } : { idle: 1, active: 0, utilization: 0 },
      eventLoopDelay: () =>
        Effect.acquireRelease(
          Effect.succeed({
            count: 2,
            max: 25_000_000,
            mean: 10_000_000,
            percentile: () => 20_000_000,
            reset: () => undefined,
          }),
          () =>
            Effect.sync(() => {
              delayDisabled = true;
            }),
        ),
    };
    const metrics = createNodeMetrics({
      serviceName: 'po-test',
      environment: {},
      runtimeMetrics,
      exporter,
      exportIntervalMs: 20,
      server: {
        objects: () => ({ session: 2, running_job: 1, queued_job: 0, job_limit: 4, superseded_module: 0 }),
        restartPendingAgeMs: () => 1_500,
        diagnostics: () => diagnostics,
      },
    });
    // Cumulative process counters leave as deltas that sum back to the latest cumulative value.
    await vi.waitFor(() => expect(exporter.getMetrics().length).toBeGreaterThan(0));
    diagnostics.native_read_bytes = 220;
    diagnostics.ripgrep_truncations = 1;

    metrics.recordOperation('codemode.exec', 2_600, 'success');
    metrics.recordOperation('grep', -1, 'success');
    metrics.recordOperation('/secret/path' as PoOperationName, 10, 'success');
    metrics.recordOperation('grep', Number.NaN, 'error');
    await metrics.shutdown();
    await metrics.shutdown();

    const operations = points(exporter, 'po.operation.duration');
    expect(operations[0]?.aggregationTemporality).toBe(AggregationTemporality.DELTA);
    expect(operations[0]?.dataPointType).toBe(DataPointType.HISTOGRAM);
    const recorded = operations.flatMap((metric) => metric.dataPoints as unknown[]) as Array<{
      attributes: object;
      value: { count: number; buckets: { boundaries: number[] } };
    }>;
    expect(recorded.filter((point) => point.value.count > 0)).toEqual([
      expect.objectContaining({ attributes: { operation: 'codemode.exec', outcome: 'success' } }),
    ]);
    expect(recorded[0]?.value.buckets.boundaries).toEqual(PO_OPERATION_BUCKETS_SECONDS);

    const latest = (name: string) => points(exporter, name).at(-1)?.dataPoints ?? [];
    expect(latest('po.runtime.memory').map((point) => point.attributes.kind)).toContain('heap_used');
    expect(latest('po.runtime.objects')).toContainEqual(
      expect.objectContaining({ attributes: { kind: 'session' }, value: 2 }),
    );
    expect(latest('po.runtime.restart.pending_age')[0]?.value).toBe(1.5);
    expect(deltaTotal(exporter, 'po.io.bytes', { family: 'read' })).toBe(220);
    expect(deltaTotal(exporter, 'po.io.limit_hits', { family: 'ripgrep' })).toBe(1);
    expect(points(exporter, 'po.runtime.cpu.time')[0]?.aggregationTemporality).toBe(AggregationTemporality.DELTA);
    expect(delayDisabled).toBe(true);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(points(exporter, 'po.runtime.gc.duration')[0]?.dataPoints[0]).toMatchObject({
      attributes: { kind: 'minor' },
      value: { sum: 0.025, count: 1 },
    });
    // Recording after shutdown is a silent no-op.
    expect(() => metrics.recordOperation('grep', 1, 'success')).not.toThrow();
  });

  it('returns a no-op owner when metrics are disabled', async () => {
    for (const environment of [{ OTEL_SDK_DISABLED: 'true' }, { OTEL_METRICS_EXPORTER: 'none' }]) {
      const exporter = new InMemoryMetricExporter(AggregationTemporality.DELTA);
      const metrics = createNodeMetrics({ serviceName: 'po-test', environment, exporter });
      metrics.recordOperation('grep', 5, 'success');
      await metrics.shutdown();
      expect(exporter.getMetrics()).toEqual([]);
    }
  });
});

describe('resolveMetricsEndpoint', () => {
  it('prefers the metrics endpoint, then the general endpoint, then LOG_SINK_ENDPOINT', async () => {
    const resolve = (environment: NodeJS.ProcessEnv) => resolveMetricsEndpoint({ serviceName: 'po', environment });
    expect(
      await resolve({
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://metrics:1/custom',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://general:2',
      }),
    ).toBe('http://metrics:1/custom');
    expect(await resolve({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://general:2/base' })).toBe(
      'http://general:2/base/v1/metrics',
    );
    expect(await resolve({ LOG_SINK_ENDPOINT: 'http://127.0.0.1:3/v1/metrics' })).toBe('http://127.0.0.1:3/v1/metrics');
  });
});
