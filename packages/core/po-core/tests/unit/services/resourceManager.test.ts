import { describe, expect, it, vi } from 'vitest';

import { createResourceManager } from '../../../src/services/resourceManager';

const GIB = 1024 ** 3;
function fixture() {
  let now = 0;
  let sample = {
    cpuTotalMs: 100_000,
    cpuIdleMs: 10_000,
    parallelism: 12,
    totalMemoryBytes: 32 * GIB,
    availableMemoryBytes: 24 * GIB,
  };
  const systemResources = vi.fn(() => sample);
  const manager = createResourceManager({ systemResources }, () => now);
  const tick = (busy: number, availableGiB = 24) => {
    now += 2_000;
    sample = {
      ...sample,
      cpuTotalMs: sample.cpuTotalMs + 100,
      cpuIdleMs: sample.cpuIdleMs + 100 - busy,
      availableMemoryBytes: availableGiB * GIB,
    };
    return manager.snapshot();
  };
  return { systemResources, manager, tick };
}

describe('host resource manager', () => {
  it('shares a sample and uses interval CPU, not boot averages or just Po CPU', () => {
    const { systemResources, manager, tick } = fixture();
    const baseline = manager.snapshot();
    expect(manager.snapshot()).toBe(baseline);
    expect(systemResources).toHaveBeenCalledTimes(1);
    expect(baseline.cpuUtilization).toBeUndefined();
    const free = tick(25);
    expect(free.cpuUtilization).toBe(0.25);
    expect(free.heavyJobs).toBeGreaterThan(2);
    expect(free.sessionExecs).toBeGreaterThan(8);
    expect(free.hostExecs).toBeGreaterThan(128);
    expect(free.idleAfterMs).toBeGreaterThan(600_000);
    expect(tick(95)).toMatchObject({ cpuPressure: true, runnerWorkerBudget: 1, idleAfterMs: free.idleAfterMs });
    expect(tick(80).cpuPressure).toBe(true);
    expect(tick(50).heavyJobs).toBe(free.heavyJobs);
  });

  it('responds to low RAM even on the first sample, and requires headroom before recovery', () => {
    const { tick } = fixture();
    const low = tick(0, 2);
    expect(low).toMatchObject({ memoryPressure: true, heavyJobs: 0, runnerWorkerBudget: 1 });
    expect(tick(0, 2.4).heavyJobs).toBe(0);
    expect(tick(0, 2.6).heavyJobs).toBeGreaterThan(0);
    expect(low.idleAfterMs).toBeLessThan(600_000);
    expect(tick(0, 4).memoryPressure).toBe(true);
    expect(tick(0, 10).memoryPressure).toBe(false);
    expect(tick(0, 10).heavyJobs).toBe(tick(0, 24).heavyJobs);
  });

  it('falls back on missing, throwing or invalid metrics and resets the CPU baseline', () => {
    const { systemResources, manager, tick } = fixture();
    const fallback = createResourceManager().snapshot();
    expect(fallback).toMatchObject({ heavyJobs: 2, sessionExecs: 8, hostExecs: 128 });
    expect(fallback.idleAfterMs).toBeUndefined();
    manager.snapshot();
    systemResources.mockImplementationOnce(() => {
      throw new Error('unsupported');
    });
    expect(tick(20)).toEqual(fallback);
    expect(tick(20, NaN)).toEqual(fallback);
    expect(tick(20).cpuUtilization).toBeUndefined();
    expect(tick(50).cpuUtilization).toBe(0.5);
  });

  it('keeps code mode available for recovery under pressure', () => {
    const { manager, tick } = fixture();
    tick(99, 1);
    const leases = Array.from({ length: 200 }, () => manager.tryAcquireExec('same'));
    for (const lease of leases) {
      if (!('release' in lease)) throw new Error('unexpected refusal');
      lease.release();
    }
  });
});
