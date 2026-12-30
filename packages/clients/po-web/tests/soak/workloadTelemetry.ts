import { constants, monitorEventLoopDelay, performance, PerformanceObserver } from 'node:perf_hooks';
import { getHeapSpaceStatistics, getHeapStatistics } from 'node:v8';

export type TelemetryComponent = 'presentation' | 'headless_worker' | 'frontend';

export type WorkloadScenarioName = 'idle' | 'active_browsing' | 'concurrent_sessions' | 'reconnect' | 'workspace_churn';

export type TelemetryPhase = 'baseline' | 'after_workload' | 'settled';

export interface ObservedComponentCounters {
  attribution: 'observed_fixture';
  activeSockets: number;
  httpRequests: number;
  wsMessages: number;
  syntheticFrameBytes: number;
  tempBytes: number;
  workerGeneration: number;
  workerRecoveryMs: number;
}

export interface ProcessSnapshot {
  monotonicMs: number;
  cpu: NodeJS.CpuUsage;
  memory: NodeJS.MemoryUsage;
}

export interface GcIntervalStats {
  gcCount: number;
  gcPauseMs: number;
  gcMaxPauseMs: number;
  gcMajorCount: number;
  gcMajorMaxPauseMs: number;
}

/** Metrics sampled once per phase from the single shared Node process. */
export interface SharedProcessSample {
  scope: 'shared_node_process';
  pid: number;
  scenario: WorkloadScenarioName;
  phase: TelemetryPhase;
  timestampMs: number;
  elapsedMs: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  cpuPercent: number;
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  externalBytes: number;
  arrayBuffersBytes: number;
  heapSizeLimitBytes: number;
  heapLargeObjectBytes: number;
  eventLoopUtilization: number;
  eventLoopP99Ms: number;
  eventLoopMaxMs: number;
  gcCount: number;
  gcPauseMs: number;
  gcMaxPauseMs: number;
  gcMajorCount: number;
  gcMajorMaxPauseMs: number;
  activeResources: number;
  activeResourceKinds: Record<string, number>;
}

export interface SharedProcessDelta {
  rssBytes: number;
  heapUsedBytes: number;
  externalBytes: number;
  arrayBuffersBytes: number;
  activeResources: number;
}

export interface ComponentCounterDelta {
  activeSockets: number;
  httpRequests: number;
  wsMessages: number;
  syntheticFrameBytes: number;
  tempBytes: number;
  workerGeneration: number;
}

export interface LatencySummary {
  count: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface ScenarioBaselineResult {
  scenario: WorkloadScenarioName;
  measurementMode: 'single_process_loopback_fixture';
  durationMs: number;
  operations: number;
  errors: number;
  latencyMs: LatencySummary;
  process: {
    baseline: SharedProcessSample;
    afterWorkload: SharedProcessSample;
    settled: SharedProcessSample;
    delta: SharedProcessDelta;
  };
  components: Record<
    TelemetryComponent,
    {
      baseline: ObservedComponentCounters;
      afterWorkload: ObservedComponentCounters;
      settled: ObservedComponentCounters;
      delta: ComponentCounterDelta;
    }
  >;
  notes: string[];
}

export interface WorkloadBaselineReport {
  schemaVersion: 2;
  attributionModel: 'shared_process_once_per_phase';
  capturedAt: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  mode: 'fast' | 'soak';
  limitations: string[];
  scenarios: ScenarioBaselineResult[];
}

export const PROHIBITED_PII_KEYS: ReadonlySet<string> = new Set([
  'token',
  'cookie',
  'cookies',
  'password',
  'authorization',
  'rawUrl',
  'raw_url',
  'imageBytes',
  'image_bytes',
  'typedValue',
  'typed_value',
  'secret',
  'credentials',
]);

export function emptyComponentCounters(): ObservedComponentCounters {
  return {
    attribution: 'observed_fixture',
    activeSockets: 0,
    httpRequests: 0,
    wsMessages: 0,
    syntheticFrameBytes: 0,
    tempBytes: 0,
    workerGeneration: 1,
    workerRecoveryMs: 0,
  };
}

function emptyGcStats(): GcIntervalStats {
  return {
    gcCount: 0,
    gcPauseMs: 0,
    gcMaxPauseMs: 0,
    gcMajorCount: 0,
    gcMajorMaxPauseMs: 0,
  };
}

function recordGcEntry(stats: GcIntervalStats, entry: { duration: number; detail?: unknown }): void {
  stats.gcCount += 1;
  stats.gcPauseMs += entry.duration;
  stats.gcMaxPauseMs = Math.max(stats.gcMaxPauseMs, entry.duration);
  if ((entry.detail as { kind?: number } | undefined)?.kind !== constants.NODE_PERFORMANCE_GC_MAJOR) return;
  stats.gcMajorCount += 1;
  stats.gcMajorMaxPauseMs = Math.max(stats.gcMajorMaxPauseMs, entry.duration);
}

function heapAttributes(): { heapSizeLimitBytes: number; heapLargeObjectBytes: number } {
  const large = getHeapSpaceStatistics().find((space) => space.space_name === 'large_object_space');
  return {
    heapSizeLimitBytes: getHeapStatistics().heap_size_limit,
    heapLargeObjectBytes: large?.space_used_size ?? 0,
  };
}

function activeResourceSummary(): { total: number; kinds: Record<string, number> } {
  const info = typeof process.getActiveResourcesInfo === 'function' ? process.getActiveResourcesInfo() : [];
  const kinds: Record<string, number> = {};
  for (const kind of info) {
    kinds[kind] = (kinds[kind] ?? 0) + 1;
  }
  return { total: info.length, kinds };
}

export function summarizeLatencies(samples: readonly number[]): LatencySummary {
  if (samples.length === 0) {
    return { count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (fraction: number): number => {
    const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(fraction * (sorted.length - 1))));
    return Number((sorted[index] ?? 0).toFixed(3));
  };
  return {
    count: sorted.length,
    minMs: pick(0),
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    maxMs: pick(1),
  };
}

export function computeProcessDelta(baseline: SharedProcessSample, settled: SharedProcessSample): SharedProcessDelta {
  return {
    rssBytes: settled.rssBytes - baseline.rssBytes,
    heapUsedBytes: settled.heapUsedBytes - baseline.heapUsedBytes,
    externalBytes: settled.externalBytes - baseline.externalBytes,
    arrayBuffersBytes: settled.arrayBuffersBytes - baseline.arrayBuffersBytes,
    activeResources: settled.activeResources - baseline.activeResources,
  };
}

export function computeComponentDelta(
  baseline: ObservedComponentCounters,
  settled: ObservedComponentCounters,
): ComponentCounterDelta {
  return {
    activeSockets: settled.activeSockets - baseline.activeSockets,
    httpRequests: settled.httpRequests - baseline.httpRequests,
    wsMessages: settled.wsMessages - baseline.wsMessages,
    syntheticFrameBytes: settled.syntheticFrameBytes - baseline.syntheticFrameBytes,
    tempBytes: settled.tempBytes - baseline.tempBytes,
    workerGeneration: settled.workerGeneration - baseline.workerGeneration,
  };
}

export function findProhibitedPiiKeys(value: unknown, trail = ''): string[] {
  if (value === null || typeof value !== 'object') return [];
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) => findProhibitedPiiKeys(entry, `${trail}[${index}]`));
  }
  const findings: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const path = trail ? `${trail}.${key}` : key;
    if (PROHIBITED_PII_KEYS.has(key)) {
      findings.push(path);
    }
    findings.push(...findProhibitedPiiKeys(entry, path));
  }
  return findings;
}

export interface ProcessTelemetrySampler {
  sampleProcess(scenario: WorkloadScenarioName, phase: TelemetryPhase): SharedProcessSample;
  dispose(): void;
}

export function createProcessTelemetrySampler(): ProcessTelemetrySampler {
  const snapshot = (): ProcessSnapshot => ({
    monotonicMs: performance.now(),
    cpu: process.cpuUsage(),
    memory: process.memoryUsage(),
  });
  let previous = snapshot();
  let utilization = performance.eventLoopUtilization();
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  let gc = emptyGcStats();
  const gcObserver = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      recordGcEntry(gc, entry);
    }
  });
  gcObserver.observe({ entryTypes: ['gc'] });

  return {
    sampleProcess(scenario: WorkloadScenarioName, phase: TelemetryPhase): SharedProcessSample {
      const current = snapshot();
      const currentUtilization = performance.eventLoopUtilization();
      const deltaUtilization = performance.eventLoopUtilization(currentUtilization, utilization);
      const elapsedMs = Math.max(1, current.monotonicMs - previous.monotonicMs);
      const userUs = Math.max(0, current.cpu.user - previous.cpu.user);
      const systemUs = Math.max(0, current.cpu.system - previous.cpu.system);
      const heap = heapAttributes();
      const resources = activeResourceSummary();
      const result: SharedProcessSample = {
        scope: 'shared_node_process',
        pid: process.pid,
        scenario,
        phase,
        timestampMs: Date.now(),
        elapsedMs: Number(elapsedMs.toFixed(2)),
        cpuUserMs: Number((userUs / 1_000).toFixed(3)),
        cpuSystemMs: Number((systemUs / 1_000).toFixed(3)),
        cpuPercent: Number((((userUs + systemUs) / (elapsedMs * 1_000)) * 100).toFixed(2)),
        rssBytes: current.memory.rss,
        heapUsedBytes: current.memory.heapUsed,
        heapTotalBytes: current.memory.heapTotal,
        externalBytes: current.memory.external,
        arrayBuffersBytes: current.memory.arrayBuffers,
        heapSizeLimitBytes: heap.heapSizeLimitBytes,
        heapLargeObjectBytes: heap.heapLargeObjectBytes,
        eventLoopUtilization: Number(deltaUtilization.utilization.toFixed(4)),
        eventLoopP99Ms: Number((histogram.count ? histogram.percentile(99) / 1e6 : 0).toFixed(3)),
        eventLoopMaxMs: Number((histogram.count ? histogram.max / 1e6 : 0).toFixed(3)),
        gcCount: gc.gcCount,
        gcPauseMs: Number(gc.gcPauseMs.toFixed(3)),
        gcMaxPauseMs: Number(gc.gcMaxPauseMs.toFixed(3)),
        gcMajorCount: gc.gcMajorCount,
        gcMajorMaxPauseMs: Number(gc.gcMajorMaxPauseMs.toFixed(3)),
        activeResources: resources.total,
        activeResourceKinds: resources.kinds,
      };
      previous = current;
      utilization = currentUtilization;
      histogram.reset();
      gc = emptyGcStats();
      return result;
    },
    dispose(): void {
      histogram.disable();
      gcObserver.disconnect();
    },
  };
}
