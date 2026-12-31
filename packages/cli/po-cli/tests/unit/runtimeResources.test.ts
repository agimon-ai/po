import { HostProcess, RuntimeMetrics, type PoRuntimeMetricsService } from '@agimon-ai/po-contract';
import {
  memoryDiagnosticAttributes,
  recordBoundedRead,
  recordRipgrepOutput,
  recordTranscriptProjection,
} from '@agimon-ai/po-core/platform';
import { Effect, Exit, Scope } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  activeResourceAttributes,
  createStartupStageReporter,
  monitorRuntimeResources,
  recordGcEntry,
  resourceAttributes,
  sessionTotals,
  type GcIntervalStats,
} from '../../src/builders/server/runtimeResources';

const memory = { rss: 1024, heapTotal: 512, heapUsed: 256, external: 128, arrayBuffers: 64 };

function startMonitor(options: Parameters<typeof monitorRuntimeResources>[0], metrics?: PoRuntimeMetricsService) {
  const scope = Scope.makeUnsafe();
  const monitor = monitorRuntimeResources(options).pipe(
    Effect.provideService(HostProcess, { pid: 42, platform: 'fixture', cwd: () => '/' }),
    Scope.provide(scope),
  );
  Effect.runSync(metrics ? Effect.provideService(monitor, RuntimeMetrics, metrics) : monitor);
  return () => Effect.runSync(Scope.close(scope, Exit.void));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('startup and session telemetry', () => {
  it('numbers stages and times each from the one before', async () => {
    const record = vi.fn();
    const report = createStartupStageReporter(record, performance.now());
    await vi.advanceTimersByTimeAsync(30);
    report('host_runtime_ready');
    await vi.advanceTimersByTimeAsync(12);
    report('http_listening');
    expect(record.mock.calls).toEqual([
      [{ stage: 'host_runtime_ready', sequence: 1, elapsed_ms: 30, duration_ms: 30 }],
      [{ stage: 'http_listening', sequence: 2, elapsed_ms: 42, duration_ms: 12 }],
    ]);
  });

  it('counts a saved session as dormant only while it is not live', () => {
    expect(sessionTotals([], [])).toEqual({ live_sessions: 0, dormant_sessions: 0 });
    expect(sessionTotals(['a', 'unsaved'], ['a', 'b', 'c', 'c'])).toEqual({ live_sessions: 2, dormant_sessions: 2 });
  });
});

describe('bounded runtime resource telemetry', () => {
  it('reports interval CPU rather than cumulative lifetime usage', () => {
    const attributes = resourceAttributes(
      42,
      { monotonicMs: 1000, cpu: { user: 9_000_000, system: 1_000_000 }, memory },
      { monotonicMs: 2000, cpu: { user: 9_250_000, system: 1_250_000 }, memory },
    );
    expect(attributes.cpu_percent).toBe(50);
    expect(attributes.cpu_user_ms).toBe(250);
    expect(attributes.cpu_system_ms).toBe(250);
    expect(attributes.rss_bytes).toBe(1024);
    expect(attributes.heap_used_bytes).toBe(256);
  });

  it('keeps zero-duration and reset counters finite', () => {
    const attributes = resourceAttributes(
      42,
      { monotonicMs: 0, cpu: { user: 10, system: 10 }, memory },
      { monotonicMs: 0, cpu: { user: 0, system: 0 }, memory },
    );
    expect(attributes.cpu_percent).toBe(0);
    expect(Object.values(attributes).every(Number.isFinite)).toBe(true);
  });

  it('aggregates active resource kinds without exposing names', () => {
    expect(activeResourceAttributes(['FSEventWrap', 'StatWatcher', 'TCPSocketWrap', 'private-name'])).toEqual({
      active_resource_count: 4,
      active_fs_watcher_count: 2,
      active_tcp_socket_count: 1,
    });
  });

  it('exposes bounded registry counts separately from process watchers', async () => {
    const record = vi.fn(async () => {});
    const stop = startMonitor({
      record,
      warn: vi.fn(),
      intervalMs: 10,
      counts: () => ({}),
      watchStats: () => ({
        opens: 5,
        acknowledgedCloses: 1,
        sharedHits: 2,
        idleHits: 1,
        evictions: 0,
        upgradeFailures: 0,
        errors: 0,
        workerRestarts: 0,
        logicalSubscriptions: 7,
        pendingOpens: 0,
        physicalActive: 3,
        physicalIdle: 1,
        physicalClosing: 0,
        path: 'private',
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({ fs_watch_opens: 5, fs_watch_physical_active: 3, fs_watch_logical_subscriptions: 7 }),
      );
      expect(JSON.stringify(record.mock.calls)).not.toContain('private');
    } finally {
      stop();
    }
  });

  it('redacts sampling errors and resumes on the next interval', async () => {
    const warn = vi.fn();
    const record = vi.fn(async () => {});
    const counts = vi
      .fn(() => ({}))
      .mockImplementationOnce(() => {
        throw new Error('private value');
      });
    const stop = startMonitor({ counts, record, warn, intervalMs: 10 });
    try {
      await vi.advanceTimersByTimeAsync(20);
      expect(warn.mock.calls).toEqual([['Resource sampling failed']]);
      expect(record).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });

  it('rejects invalid intervals and attaches the supplied run identity', async () => {
    const record = vi.fn(async () => {});
    const options = { record, counts: () => ({}), warn: vi.fn(), hostRunId: 'fixture' };
    expect(() => monitorRuntimeResources({ ...options, intervalMs: 0 })).toThrow(RangeError);
    const stop = startMonitor(options);
    try {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ host_run_id: 'fixture', host_pid: 42 }));
    } finally {
      stop();
    }
  });

  it('reports a memory spike that builds over several samples and again as it keeps growing', async () => {
    const mb = 1024 * 1024;
    // 300 MB per sample: no two neighbours differ by the threshold.
    const rss = [1000, 1010, 1310, 1610, 1910, 2210, 2215].map((value) => value * mb);
    const memoryUsage = vi.fn(() => {
      const value = rss.length > 1 ? rss.shift()! : rss[0]!;
      return { ...memory, rss: value, heapTotal: value / 2 };
    });
    const record = vi.fn(async () => {});
    const recordSpike = vi.fn(async () => {});
    const stop = startMonitor({ record, recordSpike, counts: () => ({ sessions: 3 }), warn: vi.fn() }, { memoryUsage });
    try {
      await vi.advanceTimersByTimeAsync(100_000);
      expect(record).toHaveBeenCalledTimes(10);
      expect(recordSpike.mock.calls).toEqual([
        [
          expect.objectContaining({
            sessions: 3,
            growth_window_ms: 20_000,
            rss_growth_bytes: 600 * mb,
            heap_growth_bytes: 300 * mb,
            external_growth_bytes: 0,
          }),
        ],
        [expect.objectContaining({ rss_bytes: 2210 * mb, rss_growth_bytes: 600 * mb })],
      ]);
    } finally {
      stop();
    }
  });

  it('ignores the same growth when it is slower than the window', async () => {
    let rss = 0;
    const recordSpike = vi.fn(async () => {});
    const stop = startMonitor(
      { record: vi.fn(async () => {}), recordSpike, counts: () => ({}), warn: vi.fn() },
      { memoryUsage: () => ({ ...memory, rss: (rss += 50 * 1024 * 1024) }) },
    );
    try {
      await vi.advanceTimersByTimeAsync(300_000);
      expect(recordSpike).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it('separates major GC pauses from minor ones', () => {
    const stats: GcIntervalStats = {
      gc_count: 0,
      gc_pause_ms: 0,
      gc_max_pause_ms: 0,
      gc_major_count: 0,
      gc_major_max_pause_ms: 0,
    };
    const heap = vi.fn(() => 321);
    recordGcEntry(stats, { duration: 2, major: false }, heap);
    recordGcEntry(stats, { duration: 900, major: true }, heap);
    expect(heap).toHaveBeenCalledOnce();
    recordGcEntry(stats, { duration: 5, major: false });
    expect(stats).toEqual({
      gc_count: 3,
      gc_pause_ms: 907,
      gc_max_pause_ms: 900,
      gc_major_count: 1,
      gc_major_max_pause_ms: 900,
      heap_after_major_gc_observer_bytes: 321,
    });
  });

  it('keeps at most one export outstanding and stops its timer on cleanup', async () => {
    let complete: (() => void) | undefined;
    const record = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    const stop = startMonitor({ record, counts: () => ({ sessions: 100 }), warn: vi.fn(), intervalMs: 10 });
    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(record).toHaveBeenCalledOnce();
      expect(record.mock.calls[0]).toBeDefined();
      complete?.();
      await vi.advanceTimersByTimeAsync(10);
      expect(record).toHaveBeenCalledTimes(2);
      stop();
      complete?.();
      await vi.advanceTimersByTimeAsync(100);
      expect(record).toHaveBeenCalledTimes(2);
    } finally {
      stop();
      complete?.();
    }
  });

  it('exports fixed numeric memory counters without tool inputs', async () => {
    const before = memoryDiagnosticAttributes();
    recordBoundedRead(123, 'read');
    recordBoundedRead(456, 'edit');
    recordBoundedRead(0, 'grep', true);
    recordRipgrepOutput(789, true);
    recordTranscriptProjection(1024);
    const record = vi.fn(async (_attributes: Record<string, number | string>) => {});
    const disconnect = vi.fn();
    const disable = vi.fn();
    const reset = vi.fn();
    const stop = startMonitor(
      {
        record,
        counts: () => ({ superseded_module_count: 2, idle_restart_pending_age_ms: 50 }),
        warn: vi.fn(),
        intervalMs: 10,
      },
      {
        memoryUsage: () => memory,
        heapStats: () => ({ heapSizeLimit: 900, usedHeapSize: 100, totalHeapSize: 200, largeObjectBytes: 50 }),
        activeResources: () => ['TCPWrap'],
        listenerCount: () => 11,
        eventLoopUtilization: (current, previous) => ({
          idle: 1,
          active: 2,
          utilization: current && previous ? 0.25 : 0.5,
        }),
        eventLoopDelay: () =>
          Effect.acquireRelease(Effect.succeed({ max: 2e6, mean: 1e6, count: 1, percentile: () => 1e6, reset }), () =>
            Effect.sync(disable),
          ),
        observeGc: (onEntry) =>
          Effect.acquireRelease(
            Effect.sync(() => onEntry({ duration: 8, major: true })),
            () => Effect.sync(disconnect),
          ),
      },
    );
    try {
      await vi.advanceTimersByTimeAsync(10);
      const attributes = record.mock.calls[0]![0];
      expect(attributes).toMatchObject({
        native_read_count: before.native_read_count! + 1,
        native_read_bytes: before.native_read_bytes! + 123,
        native_read_refusals: before.native_read_refusals,
        native_edit_count: before.native_edit_count! + 1,
        native_edit_bytes: before.native_edit_bytes! + 456,
        native_edit_refusals: before.native_edit_refusals,
        native_grep_count: before.native_grep_count! + 1,
        native_grep_bytes: before.native_grep_bytes,
        native_grep_refusals: before.native_grep_refusals! + 1,
        ripgrep_collected_bytes: before.ripgrep_collected_bytes! + 789,
        ripgrep_truncations: before.ripgrep_truncations! + 1,
        largest_transcript_entry_projected_bytes: Math.max(before.largest_transcript_entry_projected_bytes!, 1024),
        superseded_module_count: 2,
        rss_bytes: 1024,
        active_tcp_socket_count: 1,
        process_listener_count: 11,
        gc_count: 1,
        gc_major_max_pause_ms: 8,
        heap_after_major_gc_observer_bytes: 100,
        heap_size_limit_bytes: 900,
        heap_large_object_bytes: 50,
        event_loop_utilization: 0.25,
        event_loop_p99_ms: 1,
        event_loop_max_ms: 2,
        idle_restart_pending_age_ms: 50,
      });
      expect(Object.values(attributes).every((value) => typeof value === 'number' && Number.isFinite(value))).toBe(
        true,
      );
      expect(JSON.stringify(attributes)).not.toContain('/private/canary-path');
      expect(JSON.stringify(attributes)).not.toContain('canary-pattern');
    } finally {
      stop();
    }
    expect(reset).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(disable).toHaveBeenCalledOnce();
  });

  it('reports exporter failure without preventing later samples', async () => {
    const record = vi.fn(async () => {
      throw new Error('collector unavailable');
    });
    const warn = vi.fn();
    const stop = startMonitor({ record, counts: () => ({}), warn, intervalMs: 10 });
    try {
      await vi.advanceTimersByTimeAsync(20);
      expect(record).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith('Resource telemetry export failed');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('collector unavailable');
    } finally {
      stop();
    }
  });
});
