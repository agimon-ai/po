/**
 * The fixed performance metric catalog. Producers record only these names and labels, and the
 * collector stores only points that match, so any session may read them: no session ids, paths,
 * commands or content can enter a metric row.
 */

export type PoMetricKind = 'gauge' | 'sum' | 'histogram';

export interface PoMetricDefinition {
  readonly unit: string;
  readonly kind: PoMetricKind;
  /** Every allowed label and its allowed values. Points with other labels lose them; bad values are rejected. */
  readonly labels: Readonly<Record<string, readonly string[]>>;
}

export const PO_OPERATIONS = ['codemode.exec', 'transcript.page', 'grep'] as const;
export const PO_OPERATION_OUTCOMES = ['success', 'error', 'cancelled'] as const;
export type PoOperationName = (typeof PO_OPERATIONS)[number];
export type PoOperationOutcome = (typeof PO_OPERATION_OUTCOMES)[number];

export const PO_OBJECT_KINDS = ['session', 'running_job', 'queued_job', 'job_limit', 'superseded_module'] as const;
export type PoObjectKind = (typeof PO_OBJECT_KINDS)[number];

export const PO_GC_KINDS = ['major', 'minor', 'incremental', 'weakcb'] as const;

export const PO_METRIC_CATALOG = {
  'po.runtime.memory': {
    unit: 'By',
    kind: 'gauge',
    labels: { kind: ['rss', 'heap_used', 'heap_total', 'external', 'array_buffers'] },
  },
  'po.runtime.cpu.time': { unit: 's', kind: 'sum', labels: { mode: ['user', 'system'] } },
  'po.runtime.event_loop.utilization': { unit: '1', kind: 'gauge', labels: {} },
  /** p99 and max over one export interval. Interval summaries, so a gauge rather than a histogram. */
  'po.runtime.event_loop.delay': { unit: 's', kind: 'gauge', labels: { statistic: ['p99', 'max'] } },
  'po.runtime.gc.duration': { unit: 's', kind: 'histogram', labels: { kind: PO_GC_KINDS } },
  'po.runtime.objects': { unit: '{object}', kind: 'gauge', labels: { kind: PO_OBJECT_KINDS } },
  'po.runtime.restart.pending_age': { unit: 's', kind: 'gauge', labels: {} },
  'po.io.operations': { unit: '{operation}', kind: 'sum', labels: { family: ['read', 'edit', 'grep'] } },
  'po.io.bytes': { unit: 'By', kind: 'sum', labels: { family: ['read', 'edit', 'grep', 'ripgrep'] } },
  'po.io.limit_hits': { unit: '{hit}', kind: 'sum', labels: { family: ['read', 'edit', 'grep', 'ripgrep'] } },
  'po.transcript.projected_entry.max': { unit: 'By', kind: 'gauge', labels: {} },
  'po.operation.duration': {
    unit: 's',
    kind: 'histogram',
    labels: { operation: PO_OPERATIONS, outcome: PO_OPERATION_OUTCOMES },
  },
} as const satisfies Record<string, PoMetricDefinition>;

export type PoMetricName = keyof typeof PO_METRIC_CATALOG;

export const PO_OPERATION_BUCKETS_SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120];
export const PO_GC_BUCKETS_SECONDS = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1];

export function poMetricDefinition(name: string): PoMetricDefinition | undefined {
  return Object.hasOwn(PO_METRIC_CATALOG, name) ? PO_METRIC_CATALOG[name as PoMetricName] : undefined;
}
