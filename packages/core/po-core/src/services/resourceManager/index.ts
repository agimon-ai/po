import type { PoHostProcessService } from '@agimon-ai/po-contract';

import { defineServiceContract } from '../../schemas/serverScope';
import type { PoResourceManager, PoResourceSnapshot } from './type';

export const PO_RESOURCE_MANAGER_CONTRACT = defineServiceContract<PoResourceManager>()('po/resource-manager', {
  scope: 'host',
  description: 'Inspect system CPU and memory pressure, size idle retention and Runner work, and admit code-mode runs.',
});

type Sample = ReturnType<NonNullable<PoHostProcessService['systemResources']>>;
const GIB = 1024 ** 3;
const SAMPLE_MS = 2_000;
const FALLBACK: PoResourceSnapshot = Object.freeze({
  cpuPressure: false,
  memoryPressure: false,
  heavyJobs: 2,
  sessionExecs: 8,
  hostExecs: 128,
});

function valid(sample: Sample): boolean {
  const { cpuIdleMs, cpuTotalMs, parallelism, totalMemoryBytes, availableMemoryBytes } = sample;
  return (
    Number.isFinite(cpuTotalMs) &&
    cpuTotalMs > 0 &&
    cpuIdleMs >= 0 &&
    cpuIdleMs <= cpuTotalMs &&
    Number.isSafeInteger(parallelism) &&
    parallelism > 0 &&
    Number.isFinite(totalMemoryBytes) &&
    totalMemoryBytes > 0 &&
    availableMemoryBytes >= 0 &&
    availableMemoryBytes <= totalMemoryBytes
  );
}

function policy(sample: Sample, previous: Sample | undefined, last: PoResourceSnapshot): PoResourceSnapshot {
  const { parallelism, totalMemoryBytes, availableMemoryBytes } = sample;
  const total = sample.cpuTotalMs - (previous?.cpuTotalMs ?? sample.cpuTotalMs);
  const idle = sample.cpuIdleMs - (previous?.cpuIdleMs ?? sample.cpuIdleMs);
  const cpuUtilization = total > 0 && idle >= 0 && idle <= total ? 1 - idle / total : undefined;
  // Separate enter/exit thresholds keep a busy machine from oscillating on every sample.
  const cpuPressure =
    cpuUtilization === undefined ? last.cpuPressure : cpuUtilization >= (last.cpuPressure ? 0.7 : 0.9);
  // Scale down only on tiny hosts where a fixed reserve would permanently block work.
  const floor = Math.min(2 * GIB, totalMemoryBytes / 2);
  const paused = availableMemoryBytes <= floor * (last.heavyJobs === 0 ? 1.25 : 1);
  const reserve = Math.min(4 * GIB, Math.max(floor, totalMemoryBytes * 0.1));
  const memoryPressure = availableMemoryBytes <= reserve * (last.memoryPressure ? 1.5 : 1);
  const constrained = cpuPressure || memoryPressure;
  return Object.freeze({
    // No per-command predictions. Only the RAM floor pauses new heavy jobs.
    heavyJobs: paused ? 0 : Number.MAX_SAFE_INTEGER,
    runnerWorkerBudget: constrained ? 1 : parallelism,
    sessionExecs: Number.MAX_SAFE_INTEGER,
    hostExecs: Number.MAX_SAFE_INTEGER,
    parallelism,
    totalMemoryBytes,
    availableMemoryBytes,
    ...(cpuUtilization === undefined ? {} : { cpuUtilization }),
    cpuPressure,
    memoryPressure,
    // CPU contention alone does not justify throwing away warm, idle sessions.
    idleAfterMs: memoryPressure ? 60_000 : 60 * 60_000,
  });
}

/** One host owns the counters and samples. The server's existing heartbeat and demand
 * refresh the same cache; no per-session monitors or timers need disposal. */
export function createResourceManager(
  host?: Pick<PoHostProcessService, 'systemResources'>,
  now: () => number = () => performance.now(),
): PoResourceManager {
  let previous: Sample | undefined;
  let current = FALLBACK;
  let next = 0;
  const reset = () => {
    previous = undefined;
    current = FALLBACK;
    return current;
  };
  const snapshot = (): PoResourceSnapshot => {
    if (!host?.systemResources) return FALLBACK;
    const at = now();
    if (at < next) return current;
    next = at + SAMPLE_MS;
    let sample: Sample;
    try {
      sample = host.systemResources();
    } catch {
      // Missing OS telemetry must not break admission or leave stale high limits in effect.
      return reset();
    }
    if (!valid(sample)) return reset();
    current = policy(sample, previous, current);
    previous = sample;
    return current;
  };

  const sessions = new Map<string | symbol, number>();
  let active = 0;
  return {
    snapshot,
    tryAcquireExec(session) {
      const { sessionExecs, hostExecs } = snapshot();
      const count = sessions.get(session) ?? 0;
      if (count >= sessionExecs) return { scope: 'session', active: count, limit: sessionExecs };
      if (active >= hostExecs) return { scope: 'host', active, limit: hostExecs };
      active++;
      sessions.set(session, count + 1);
      let held = true;
      return {
        release() {
          if (!held) return;
          held = false;
          active--;
          const remaining = sessions.get(session)! - 1;
          if (remaining === 0) sessions.delete(session);
          else sessions.set(session, remaining);
        },
      };
    },
  };
}
