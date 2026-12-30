import { constants, monitorEventLoopDelay, performance, PerformanceObserver } from 'node:perf_hooks';
import process from 'node:process';
import { getHeapSpaceStatistics, getHeapStatistics } from 'node:v8';

import type { PoRuntimeMetricsService } from '@agimon-ai/po-contract';
import { Effect } from 'effect';

import { RuntimeMetricsError } from '../../dataTypes/hostErrors';

const GC_KINDS: Record<number, 'major' | 'minor' | 'incremental' | 'weakcb'> = {
  [constants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
  [constants.NODE_PERFORMANCE_GC_MINOR]: 'minor',
  [constants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental',
  [constants.NODE_PERFORMANCE_GC_WEAKCB]: 'weakcb',
};

export const nodeRuntimeMetrics: PoRuntimeMetricsService = {
  cpuUsage: () => process.cpuUsage(),
  activeResources: () => process.getActiveResourcesInfo(),
  listenerCount: () => process.eventNames().reduce<number>((n, event) => n + process.listenerCount(event), 0),
  eventLoopUtilization: (current, previous) => performance.eventLoopUtilization(current, previous),
  observeGc: (onEntry) =>
    Effect.acquireRelease(
      Effect.try({
        try: () => {
          const observer = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              const { detail } = entry as { detail?: { kind?: number } };
              const kind = detail?.kind === undefined ? undefined : GC_KINDS[detail.kind];
              onEntry({
                duration: entry.duration,
                major: detail?.kind === constants.NODE_PERFORMANCE_GC_MAJOR,
                ...(kind === undefined ? {} : { kind }),
              });
            }
          });
          observer.observe({ entryTypes: ['gc'] });
          return observer;
        },
        catch: (cause) => new RuntimeMetricsError({ cause }),
      }),
      (observer) => Effect.sync(() => observer.disconnect()),
    ).pipe(Effect.asVoid),
  eventLoopDelay: (resolution) =>
    Effect.acquireRelease(
      Effect.try({
        try: () => {
          const histogram = monitorEventLoopDelay({ resolution });
          histogram.enable();
          return histogram;
        },
        catch: (cause) => new RuntimeMetricsError({ cause }),
      }),
      (histogram) => Effect.sync(() => histogram.disable()),
    ),
  heapStats() {
    const stats = getHeapStatistics();
    return {
      largeObjectBytes:
        getHeapSpaceStatistics().find((space) => space.space_name === 'large_object_space')?.space_used_size ?? 0,
      heapSizeLimit: stats.heap_size_limit,
      usedHeapSize: stats.used_heap_size,
      totalHeapSize: stats.total_heap_size,
    };
  },
  memoryUsage: () => process.memoryUsage(),
};
