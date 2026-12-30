import type { CircuitBreakerState, ContributorCircuitBreaker } from './types';

export interface CircuitBreakerOptions {
  /** Consecutive failures required to open the circuit. Defaults to 3. */
  readonly failureThreshold?: number;
  /** Base open duration in milliseconds before allowing a recovery probe. Defaults to 30_000. */
  readonly openDurationMs?: number;
  /** Maximum open duration in milliseconds when backing off repeated probe failures. Defaults to openDurationMs. */
  readonly maxOpenDurationMs?: number;
}

interface BreakerRecord {
  failures: number;
  openCount: number;
  openedAtMs?: number;
  openForMs?: number;
  probeInFlight: boolean;
  state: CircuitBreakerState;
}

/**
 * Per-contributor bounded circuit breaker with single-flight half-open recovery probes.
 */
export function createCircuitBreaker(options: CircuitBreakerOptions = {}): ContributorCircuitBreaker {
  const failureThreshold = Math.max(1, options.failureThreshold ?? 3);
  const baseOpenDurationMs = Math.max(0, options.openDurationMs ?? 30_000);
  const maxOpenDurationMs = Math.max(baseOpenDurationMs, options.maxOpenDurationMs ?? baseOpenDurationMs);
  const records = new Map<string, BreakerRecord>();

  return {
    state(contributorId) {
      return records.get(contributorId)?.state ?? 'closed';
    },
    allow(contributorId, nowMs) {
      const record = records.get(contributorId);
      if (!record || record.state === 'closed') return true;
      if (record.state === 'open') {
        const openForMs = record.openForMs ?? baseOpenDurationMs;
        if (record.openedAtMs !== undefined && nowMs - record.openedAtMs >= openForMs) {
          record.state = 'half-open';
          record.probeInFlight = true;
          return true;
        }
        return false;
      }
      // In half-open state, allow only one recovery probe at a time.
      if (!record.probeInFlight) {
        record.probeInFlight = true;
        return true;
      }
      return false;
    },
    recordSuccess(contributorId) {
      records.delete(contributorId);
    },
    recordFailure(contributorId, nowMs) {
      const existing = records.get(contributorId);
      const failures = (existing?.failures ?? 0) + 1;
      const shouldOpen = existing?.state === 'half-open' || failures >= failureThreshold;
      if (shouldOpen) {
        const openCount = (existing?.openCount ?? 0) + 1;
        const exponent = Math.min(openCount - 1, 10);
        const openForMs = Math.min(maxOpenDurationMs, baseOpenDurationMs * 2 ** exponent);
        records.set(contributorId, {
          failures,
          openCount,
          openedAtMs: nowMs,
          openForMs,
          probeInFlight: false,
          state: 'open',
        });
      } else {
        records.set(contributorId, {
          failures,
          openCount: existing?.openCount ?? 0,
          probeInFlight: false,
          state: 'closed',
        });
      }
    },
    clearContributor(contributorId) {
      records.delete(contributorId);
    },
    clearAll() {
      records.clear();
    },
  };
}

/** Backwards-compatible alias retained for Phase 1A seam callers. */
export const createCircuitBreakerSeam = createCircuitBreaker;
