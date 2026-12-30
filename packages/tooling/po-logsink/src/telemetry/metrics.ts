import type { PoRuntimeMetricsService } from '@agimon-ai/po-contract';
import { diag } from '@opentelemetry/api';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  AggregationTemporality,
  MeterProvider,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
} from '@opentelemetry/sdk-metrics';

import {
  PO_GC_BUCKETS_SECONDS,
  PO_METRIC_CATALOG,
  PO_OBJECT_KINDS,
  PO_OPERATION_BUCKETS_SECONDS,
  PO_OPERATION_OUTCOMES,
  PO_OPERATIONS,
  type PoMetricName,
  type PoObjectKind,
  type PoOperationName,
  type PoOperationOutcome,
} from './metricsCatalog.js';
import {
  buildNodeTelemetryResourceAttributes,
  getLogSinkOtelEndpoint,
  type NodeTelemetryProcessIdentity,
} from './node.js';
import { startRuntimeObservers } from './standalone.js';

export {
  PO_GC_BUCKETS_SECONDS,
  PO_GC_KINDS,
  PO_METRIC_CATALOG,
  PO_OBJECT_KINDS,
  PO_OPERATION_BUCKETS_SECONDS,
  PO_OPERATION_OUTCOMES,
  PO_OPERATIONS,
  poMetricDefinition,
  type PoMetricDefinition,
  type PoMetricKind,
  type PoMetricName,
  type PoObjectKind,
  type PoOperationName,
  type PoOperationOutcome,
} from './metricsCatalog.js';

const EXPORT_INTERVAL_MS = 30_000;
const SHUTDOWN_TIMEOUT_MS = 2_000;
type ExportResult = Parameters<Parameters<PushMetricExporter['export']>[1]>[0];
const EXPORT_FAILED = { code: 1 } as ExportResult;

export interface NodeMetricsServerSource {
  objects(): Record<PoObjectKind, number>;
  restartPendingAgeMs(): number;
  /** The fixed process counters from `memoryDiagnosticAttributes()` in po-core. */
  diagnostics(): Record<string, number>;
}

export interface NodeMetricsOptions {
  serviceName: string;
  serviceVersion?: string;
  environment: Readonly<Record<string, string | undefined>>;
  packageName?: string;
  cwd?: string;
  workspaceRoot?: string;
  /** Present only in the Po server: objects, restart age and I/O counters. */
  server?: NodeMetricsServerSource;
  /** Injected runtime metrics host capability for memory, CPU, and event loop signals. */
  runtimeMetrics?: PoRuntimeMetricsService;
  /** Injected process identity metadata for OTLP resource attributes. */
  processIdentity?: NodeTelemetryProcessIdentity;
  /** Tests inject an in-memory exporter; production resolves the OTLP collector lazily. */
  exporter?: PushMetricExporter;
  exportIntervalMs?: number;
}

export interface NodeMetricsHandle {
  /** Never throws: unknown names, outcomes and bad durations are dropped. */
  recordOperation(operation: PoOperationName, durationMs: number, outcome: PoOperationOutcome): void;
  shutdown(): Promise<void>;
}

const NOOP_METRICS: NodeMetricsHandle = { recordOperation: () => undefined, shutdown: async () => undefined };

/** Diagnostic keys from po-core mapped onto the catalog's I/O families. */
const IO_COUNTERS: Array<[PoMetricName, string, string]> = [
  ['po.io.operations', 'read', 'native_read_count'],
  ['po.io.operations', 'edit', 'native_edit_count'],
  ['po.io.operations', 'grep', 'native_grep_count'],
  ['po.io.bytes', 'read', 'native_read_bytes'],
  ['po.io.bytes', 'edit', 'native_edit_bytes'],
  ['po.io.bytes', 'grep', 'native_grep_bytes'],
  ['po.io.bytes', 'ripgrep', 'ripgrep_collected_bytes'],
  ['po.io.limit_hits', 'read', 'native_read_refusals'],
  ['po.io.limit_hits', 'edit', 'native_edit_refusals'],
  ['po.io.limit_hits', 'grep', 'native_grep_refusals'],
  ['po.io.limit_hits', 'ripgrep', 'ripgrep_truncations'],
];

function isTruthy(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes(value?.toLowerCase() ?? '');
}

export function metricsDisabled(environment: Readonly<Record<string, string | undefined>>): boolean {
  return (
    isTruthy(environment.OTEL_SDK_DISABLED) ||
    isTruthy(environment.AGENT_TELEMETRY_DISABLED) ||
    environment.OTEL_METRICS_EXPORTER?.trim().toLowerCase() === 'none'
  );
}

function withMetricsPath(base: string): string {
  const normalized = base.endsWith('/') ? base : `${base}/`;
  return normalized.endsWith('/v1/metrics/') ? base : new URL('v1/metrics', normalized).toString();
}

/** Explicit metrics endpoint, then the general OTLP endpoint, then the discovered log sink. */
export async function resolveMetricsEndpoint(
  options: Pick<NodeMetricsOptions, 'environment' | 'serviceName' | 'packageName' | 'cwd' | 'workspaceRoot'>,
): Promise<string | undefined> {
  const env = options.environment;
  if (env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT) return env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT;
  const base =
    env.OTEL_EXPORTER_OTLP_ENDPOINT ??
    env.LOG_SINK_ENDPOINT ??
    (await getLogSinkOtelEndpoint({
      env,
      serviceName: options.serviceName,
      packageName: options.packageName,
      cwd: options.cwd,
      workspaceRoot: options.workspaceRoot,
      healthCheck: true,
    }));
  return base ? withMetricsPath(base) : undefined;
}

/** Re-resolves the collector after a failed export, so a restarted log sink on a new port is found again. */
function createLazyOtlpExporter(resolveUrl: () => Promise<string | undefined>): PushMetricExporter {
  let current: { url: string; exporter: OTLPMetricExporter } | undefined;
  return {
    export(metrics, done) {
      void (async () => {
        const url = current?.url ?? (await resolveUrl().catch(() => undefined));
        if (!url) return done(EXPORT_FAILED);
        if (current?.url !== url) current = { url, exporter: new OTLPMetricExporter({ url }) };
        const active = current;
        active.exporter.export(metrics, (result) => {
          if (result.code !== 0 && current === active) {
            current = undefined;
            void active.exporter
              .shutdown()
              .catch((error) => diag.warn('po metrics: failed to close a stale OTLP exporter', error));
          }
          done(result);
        });
      })();
    },
    forceFlush: async () => current?.exporter.forceFlush(),
    shutdown: async () => current?.exporter.shutdown(),
    selectAggregationTemporality: () => AggregationTemporality.DELTA,
  };
}

/**
 * One metrics owner per process: a MeterProvider exporting the fixed catalog every 30 s with delta
 * temporality. Not registered globally, so nothing outside this owner can add instruments or labels.
 */
export function createNodeMetrics(options: NodeMetricsOptions): NodeMetricsHandle {
  if (metricsDisabled(options.environment)) return NOOP_METRICS;

  const exporter = options.exporter ?? createLazyOtlpExporter(() => resolveMetricsEndpoint(options));
  const reader = new PeriodicExportingMetricReader({
    exporter,
    exportIntervalMillis: options.exportIntervalMs ?? EXPORT_INTERVAL_MS,
  });
  const provider = new MeterProvider({
    resource: resourceFromAttributes(
      buildNodeTelemetryResourceAttributes(options.serviceName, options.serviceVersion, options.processIdentity),
    ),
    readers: [reader],
  });
  const meter = provider.getMeter('@agimon-ai/po-logsink/metrics');
  const describe = (name: PoMetricName) => ({ unit: PO_METRIC_CATALOG[name].unit });

  const runtimeMetrics = options.runtimeMetrics;
  const pending: Promise<void>[] = [];

  if (runtimeMetrics?.memoryUsage) {
    meter.createObservableGauge('po.runtime.memory', describe('po.runtime.memory')).addCallback((result) => {
      const memory = runtimeMetrics.memoryUsage?.();
      if (!memory) return;
      result.observe(memory.rss, { kind: 'rss' });
      result.observe(memory.heapUsed, { kind: 'heap_used' });
      result.observe(memory.heapTotal, { kind: 'heap_total' });
      result.observe(memory.external, { kind: 'external' });
      result.observe(memory.arrayBuffers, { kind: 'array_buffers' });
    });
  }

  if (runtimeMetrics?.cpuUsage) {
    meter.createObservableCounter('po.runtime.cpu.time', describe('po.runtime.cpu.time')).addCallback((result) => {
      const cpu = runtimeMetrics.cpuUsage?.();
      if (!cpu) return;
      result.observe(cpu.user / 1e6, { mode: 'user' });
      result.observe(cpu.system / 1e6, { mode: 'system' });
    });
  }

  if (runtimeMetrics?.eventLoopUtilization) {
    let utilization = runtimeMetrics.eventLoopUtilization();
    meter
      .createObservableGauge('po.runtime.event_loop.utilization', describe('po.runtime.event_loop.utilization'))
      .addCallback((result) => {
        const current = runtimeMetrics.eventLoopUtilization?.();
        if (!current) return;
        const delta = runtimeMetrics.eventLoopUtilization?.(current, utilization);
        if (delta) result.observe(delta.utilization);
        utilization = current;
      });
  }

  const gc = meter.createHistogram('po.runtime.gc.duration', {
    ...describe('po.runtime.gc.duration'),
    advice: { explicitBucketBoundaries: PO_GC_BUCKETS_SECONDS },
  });
  const observers =
    runtimeMetrics &&
    startRuntimeObservers(runtimeMetrics, ({ kind, duration }) => {
      if (kind) gc.record(duration / 1e3, { kind });
    });
  if (observers?.delay) {
    pending.push(
      observers.delay
        .then((delay) => {
          meter
            .createObservableGauge('po.runtime.event_loop.delay', describe('po.runtime.event_loop.delay'))
            .addCallback((result) => {
              if ((delay.count ?? 0) > 0) {
                result.observe(delay.percentile(99) / 1e9, { statistic: 'p99' });
                result.observe(delay.max / 1e9, { statistic: 'max' });
              }
              delay.reset();
            });
        })
        .catch((error) => diag.warn('po metrics: event loop monitor unavailable', error)),
    );
  }

  if (observers?.gc) {
    pending.push(observers.gc.catch((error) => diag.warn('po metrics: GC observer unavailable', error)));
  }

  const server = options.server;
  if (server) {
    meter.createObservableGauge('po.runtime.objects', describe('po.runtime.objects')).addCallback((result) => {
      const objects = server.objects();
      for (const kind of PO_OBJECT_KINDS) result.observe(objects[kind] ?? 0, { kind });
    });
    meter
      .createObservableGauge('po.runtime.restart.pending_age', describe('po.runtime.restart.pending_age'))
      .addCallback((result) => result.observe(server.restartPendingAgeMs() / 1e3));
    const projected = meter.createObservableGauge(
      'po.transcript.projected_entry.max',
      describe('po.transcript.projected_entry.max'),
    );
    const io = new Map(
      (['po.io.operations', 'po.io.bytes', 'po.io.limit_hits'] as const).map((name) => [
        name,
        meter.createObservableCounter(name, describe(name)),
      ]),
    );
    meter.addBatchObservableCallback(
      (result) => {
        const diagnostics = server.diagnostics();
        for (const [name, family, key] of IO_COUNTERS) {
          const instrument = io.get(name as 'po.io.operations');
          const value = diagnostics[key];
          if (instrument && Number.isFinite(value)) result.observe(instrument, value, { family });
        }
        result.observe(projected, diagnostics.largest_transcript_entry_projected_bytes ?? 0);
      },
      [...io.values(), projected],
    );
  }

  const operations = meter.createHistogram('po.operation.duration', {
    ...describe('po.operation.duration'),
    advice: { explicitBucketBoundaries: PO_OPERATION_BUCKETS_SECONDS },
  });

  let shutdown: Promise<void> | undefined;
  return {
    recordOperation(operation, durationMs, outcome) {
      try {
        if (shutdown || !Number.isFinite(durationMs) || durationMs < 0) return;
        if (!PO_OPERATIONS.includes(operation) || !PO_OPERATION_OUTCOMES.includes(outcome)) return;
        operations.record(durationMs / 1e3, { operation, outcome });
      } catch (error) {
        // Metrics never break the operation they measure; report through the OTEL diagnostic channel.
        diag.warn('po metrics: failed to record operation duration', error);
      }
    },
    shutdown() {
      shutdown ??= (async () => {
        await Promise.all(pending);
        await provider
          .forceFlush({ timeoutMillis: SHUTDOWN_TIMEOUT_MS })
          .catch((error) => diag.warn('po metrics: final flush failed', error));
        await provider
          .shutdown({ timeoutMillis: SHUTDOWN_TIMEOUT_MS })
          .catch((error) => diag.warn('po metrics: provider shutdown failed', error));
        if (observers) {
          await observers.close().catch((error) => diag.warn('po metrics: runtime metrics scope close failed', error));
        }
      })();
      return shutdown;
    },
  };
}
