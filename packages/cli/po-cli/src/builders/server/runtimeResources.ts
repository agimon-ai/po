import { HostProcess, RuntimeMetrics, type PoRuntimeMetricsService } from '@agimon-ai/po-contract';
import { memoryDiagnosticAttributes } from '@agimon-ai/po-core/platform';
import { wireMetricAttributes } from '@agimon-ai/po-core/server';
import { Effect, Option } from 'effect';

/** Server startup in the order it runs. `http_listening` is last; workspace and session restore follow it. */
export type StartupStage =
  | 'host_runtime_ready'
  | 'publications_ready'
  | 'host_packages_loaded'
  | 'host_scope_served'
  | 'host_mounts_published'
  | 'workspaces_registered'
  | 'services_ready'
  | 'http_listening';

/** Exports are asynchronous, so `sequence` keeps the order when a collector receives them out of turn. */
export function createStartupStageReporter(
  record: (attributes: Record<string, number | string>) => void,
  startedAt: number,
) {
  let previous = startedAt;
  let sequence = 0;
  return (stage: StartupStage): void => {
    const now = performance.now();
    record({
      stage,
      sequence: ++sequence,
      elapsed_ms: Math.round(now - startedAt),
      duration_ms: Math.round(now - previous),
    });
    previous = now;
  };
}

/** A saved record outlives its session's wake, so a session counts as dormant only while nothing runs it. */
export function sessionTotals(
  live: readonly string[],
  saved: readonly string[],
): { live_sessions: number; dormant_sessions: number } {
  const liveIds = new Set(live);
  return {
    live_sessions: liveIds.size,
    dormant_sessions: new Set(saved.filter((id) => !liveIds.has(id))).size,
  };
}

export interface RuntimeResourceSample {
  monotonicMs: number;
  cpu?: ReturnType<NonNullable<PoRuntimeMetricsService['cpuUsage']>>;
  memory?: ReturnType<NonNullable<PoRuntimeMetricsService['memoryUsage']>>;
}

/** Process CPU percent uses one logical core as 100%, not the whole host. */
export function resourceAttributes(
  pid: number,
  previous: RuntimeResourceSample,
  current: RuntimeResourceSample,
): Record<string, number> {
  const elapsed = Math.max(1, current.monotonicMs - previous.monotonicMs);
  const attributes: Record<string, number> = { host_pid: pid, interval_ms: elapsed };
  if (current.cpu && previous.cpu) {
    const user = Math.max(0, current.cpu.user - previous.cpu.user);
    const system = Math.max(0, current.cpu.system - previous.cpu.system);
    attributes.cpu_percent = ((user + system) / (elapsed * 1_000)) * 100;
    attributes.cpu_user_ms = user / 1_000;
    attributes.cpu_system_ms = system / 1_000;
  }
  if (current.memory) {
    attributes.rss_bytes = current.memory.rss;
    attributes.heap_used_bytes = current.memory.heapUsed;
    attributes.heap_total_bytes = current.memory.heapTotal;
    attributes.external_bytes = current.memory.external;
    attributes.array_buffers_bytes = current.memory.arrayBuffers;
  }
  return attributes;
}

export interface GcIntervalStats {
  gc_count: number;
  gc_pause_ms: number;
  gc_max_pause_ms: number;
  gc_major_count: number;
  gc_major_max_pause_ms: number;
  heap_after_major_gc_observer_bytes?: number;
}

const emptyGcStats = (): GcIntervalStats => ({
  gc_count: 0,
  gc_pause_ms: 0,
  gc_max_pause_ms: 0,
  gc_major_count: 0,
  gc_major_max_pause_ms: 0,
});

/** Major is V8 mark-sweep-compact: the pause that stalls every session of the server at once. */
export function recordGcEntry(
  stats: GcIntervalStats,
  entry: { duration: number; major: boolean },
  observedHeap?: () => number,
): void {
  stats.gc_count += 1;
  stats.gc_pause_ms += entry.duration;
  stats.gc_max_pause_ms = Math.max(stats.gc_max_pause_ms, entry.duration);
  if (!entry.major) return;
  stats.gc_major_count += 1;
  // Observer delivery is asynchronous; do not force a collection.
  if (observedHeap) stats.heap_after_major_gc_observer_bytes = observedHeap();
  stats.gc_major_max_pause_ms = Math.max(stats.gc_major_max_pause_ms, entry.duration);
}

/** Active libuv resources are not a file descriptor count. Never export dynamic resource or event names. */
export function activeResourceAttributes(resources: readonly string[]): Record<string, number> {
  let watchers = 0;
  let sockets = 0;
  for (const kind of resources) {
    if (kind === 'FSEventWrap' || kind === 'StatWatcher') watchers++;
    if (kind === 'TCPSocketWrap' || kind === 'TCPWrap') sockets++;
  }
  return {
    active_resource_count: resources.length,
    active_fs_watcher_count: watchers,
    active_tcp_socket_count: sockets,
  };
}

type WatchStats = ReturnType<import('../../bin/hostBootstrap').NodePhysicalWatchRegistry['stats']>;

function watchAttributes(stats: WatchStats) {
  return {
    fs_watch_logical_subscriptions: stats.logicalSubscriptions,
    fs_watch_pending_opens: stats.pendingOpens,
    fs_watch_physical_active: stats.physicalActive,
    fs_watch_physical_idle: stats.physicalIdle,
    fs_watch_physical_closing: stats.physicalClosing,
    fs_watch_opens: stats.opens,
    fs_watch_acknowledged_closes: stats.acknowledgedCloses,
    fs_watch_shared_hits: stats.sharedHits,
    fs_watch_idle_hits: stats.idleHits,
    fs_watch_evictions: stats.evictions,
    fs_watch_upgrade_failures: stats.upgradeFailures,
    fs_watch_errors: stats.errors,
    fs_watch_worker_restarts: stats.workerRestarts,
  };
}

interface MemoryPoint {
  at: number;
  memory: NonNullable<RuntimeResourceSample['memory']>;
}

const MEMORY_SPIKE_BYTES = 512 * 1024 * 1024;
/** Seven points span one minute at the default interval: a spike builds over several samples, not one. */
const MEMORY_WINDOW_POINTS = 7;

/** Growth above the lowest RSS in the window. A report restarts the window, so continued growth reports again. */
function detectMemorySpike(
  window: MemoryPoint[],
  at: number,
  memory: MemoryPoint['memory'],
): Record<string, number> | undefined {
  window.push({ at, memory });
  if (window.length > MEMORY_WINDOW_POINTS) window.shift();
  const low = window.reduce((lowest, point) => (point.memory.rss < lowest.memory.rss ? point : lowest));
  if (memory.rss - low.memory.rss < MEMORY_SPIKE_BYTES) return undefined;
  window.splice(0, window.length, { at, memory });
  return {
    growth_window_ms: at - low.at,
    rss_growth_bytes: memory.rss - low.memory.rss,
    heap_growth_bytes: memory.heapTotal - low.memory.heapTotal,
    external_growth_bytes: memory.external - low.memory.external,
  };
}

/** One bounded exporter per server, never one stream or unbounded queue per session. */
export function monitorRuntimeResources(options: {
  record(attributes: Record<string, number | string>): Promise<unknown>;
  recordSpike?(attributes: Record<string, number | string>): Promise<unknown>;
  counts(): Record<string, number>;
  watchStats?(): WatchStats;
  warn(message: string): void;
  intervalMs?: number;
  hostRunId?: string;
}) {
  const interval = options.intervalMs ?? 10_000;
  if (!Number.isFinite(interval) || interval < 1) throw new RangeError('Resource interval must be positive');
  return Effect.gen(function* () {
    const { pid } = yield* HostProcess;
    const metrics = Option.getOrUndefined(yield* Effect.serviceOption(RuntimeMetrics));
    const snapshot = (): RuntimeResourceSample => ({
      monotonicMs: performance.now(),
      cpu: metrics?.cpuUsage?.(),
      memory: metrics?.memoryUsage?.(),
    });
    let previous = snapshot();
    let utilization = metrics?.eventLoopUtilization?.();
    let pending = false;
    const memoryWindow: MemoryPoint[] = [];
    const histogram = metrics?.eventLoopDelay ? yield* metrics.eventLoopDelay(20) : undefined;
    let gc = emptyGcStats();
    if (metrics?.observeGc) {
      const observedHeap = metrics.heapStats ? () => metrics.heapStats!().usedHeapSize : undefined;
      yield* metrics.observeGc((entry) => recordGcEntry(gc, entry, observedHeap));
    }
    const timer = setInterval(() => {
      if (pending) return;
      pending = true;
      try {
        const current = snapshot();
        const currentUtilization = metrics?.eventLoopUtilization?.();
        const deltaUtilization =
          currentUtilization && utilization
            ? metrics?.eventLoopUtilization?.(currentUtilization, utilization)
            : undefined;
        const heap = metrics?.heapStats?.();
        const attributes: Record<string, number | string> = {
          ...(options.hostRunId === undefined ? {} : { host_run_id: options.hostRunId }),
          ...resourceAttributes(pid, previous, current),
          ...(metrics?.activeResources && activeResourceAttributes(metrics.activeResources())),
          ...(metrics?.observeGc && gc),
          ...memoryDiagnosticAttributes(),
          ...wireMetricAttributes(true),
          ...options.counts(),
          ...(options.watchStats && watchAttributes(options.watchStats())),
        };
        if (heap) attributes.heap_size_limit_bytes = heap.heapSizeLimit;
        if (heap?.largeObjectBytes !== undefined) attributes.heap_large_object_bytes = heap.largeObjectBytes;
        if (metrics?.listenerCount) attributes.process_listener_count = metrics.listenerCount();
        if (deltaUtilization) attributes.event_loop_utilization = deltaUtilization.utilization;
        if (histogram) {
          attributes.event_loop_p99_ms = histogram.count === 0 ? 0 : histogram.percentile(99) / 1e6;
          attributes.event_loop_max_ms = histogram.count === 0 ? 0 : histogram.max / 1e6;
          histogram.reset();
        }
        previous = current;
        utilization = currentUtilization;
        gc = emptyGcStats();
        const spike = current.memory && detectMemorySpike(memoryWindow, current.monotonicMs, current.memory);
        void Promise.all([options.record(attributes), spike && options.recordSpike?.({ ...attributes, ...spike })])
          .catch(() => {
            options.warn('Resource telemetry export failed');
          })
          .finally(() => {
            pending = false;
          });
      } catch {
        // Discard this incomplete sample and allow the next tick to retry. Errors can contain private paths.
        pending = false;
        return options.warn('Resource sampling failed');
      }
    }, interval);
    timer.unref();
    yield* Effect.addFinalizer(() => Effect.sync(() => clearInterval(timer)));
  });
}
