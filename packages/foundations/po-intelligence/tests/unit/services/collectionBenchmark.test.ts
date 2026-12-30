import {
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAuthorityContext,
  type IntelligenceContribution,
  type IntelligenceContributorDefinition,
} from '@agimon-ai/po-core/intelligence';
import { describe, expect, it } from 'vitest';

import { buildIntelligenceAuthorityContext } from '../../../src/services/authority';
import { createConcurrencyLimiter, createIntelligenceCollector } from '../../../src/services/collection';
import { createCircuitBreaker } from '../../../src/services/collection/circuitBreaker';
import { createCursorStore } from '../../../src/services/collection/cursors';
import { DEFAULT_COLLECTION_BUDGETS } from '../../../src/services/collection/types';
import { createContributorRegistry } from '../../../src/services/contributorRegistry';
import { createIntelligenceEngine } from '../../../src/services/engine';

const BASE_NOW = '2026-12-21T00:00:00.000Z';
const BASE_NOW_MS = Date.parse(BASE_NOW);
const FUTURE_EXPIRY = '2026-12-21T01:00:00.000Z';

const CONTRIBUTOR_COUNT = 128;
const HEALTHY_P95_THRESHOLD_MS = 750;
const DEGRADED_P95_THRESHOLD_MS = 1_500;

interface LatencyStats {
  readonly samples: number;
  readonly minMs: number;
  readonly meanMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function nearestRankPercentile(sorted: readonly number[], percentile: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((sorted.length * percentile) / 100) - 1));
  return sorted[index]!;
}

function computeLatencyStats(values: readonly number[]): LatencyStats {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  return {
    samples: sorted.length,
    minMs: roundMs(sorted[0] ?? 0),
    meanMs: roundMs(sorted.length === 0 ? 0 : sum / sorted.length),
    p50Ms: roundMs(nearestRankPercentile(sorted, 50)),
    p95Ms: roundMs(nearestRankPercentile(sorted, 95)),
    maxMs: roundMs(sorted[sorted.length - 1] ?? 0),
  };
}

function makeAuthority(): IntelligenceAuthorityContext {
  const input = {
    environmentKind: 'local' as const,
    principal: {
      issuer: 'https://issuer.example',
      subject: 'user-bench-1',
      identityKind: 'local-owner' as const,
    },
    workspaceAdmission: {
      workspaceId: 'ws-bench-1',
      admitted: true,
    },
    partition: {
      kind: 'personal' as const,
      spaceId: 'space-bench-1',
      localTenancy: 'local-bench-1',
    },
    constituency: 'personal' as const,
    lane: 'private' as const,
    sessionId: 'sess-bench-1',
    sessionGeneration: 'gen-bench-1',
    trustedAssistant: true,
    grants: ['intel:read'],
  };
  const probe = buildIntelligenceAuthorityContext({
    ...input,
    permittedDestinations: ['org-channel:probe'],
  });
  return buildIntelligenceAuthorityContext({
    ...input,
    permittedDestinations: [`private:${probe.partitionKey}`],
  });
}

function makeSignal(
  id: string,
  audience: Extract<IntelligenceContribution, { kind: 'signal' }>['audience'],
  overrides: Partial<Extract<IntelligenceContribution, { kind: 'signal' }>> = {},
): Extract<IntelligenceContribution, { kind: 'signal' }> {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'signal',
    id,
    revision: '1',
    observedAt: BASE_NOW,
    expiresAt: FUTURE_EXPIRY,
    audience,
    references: [],
    signalType: 'state',
    state: 'open',
    summary: `Benchmark signal ${id}`,
    ...overrides,
  };
}

function makeContributor(
  id: string,
  collect: IntelligenceContributorDefinition['collect'],
): IntelligenceContributorDefinition {
  return {
    id,
    label: `Benchmark Contributor ${id}`,
    version: '1',
    description: `128-contributor benchmark fixture ${id}`,
    families: ['signal'],
    collect,
  };
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function reportMeasurement(scenario: string, thresholdMs: number, wall: LatencyStats, outcome?: LatencyStats): void {
  console.info(
    JSON.stringify({
      benchmark: 'po-intelligence-128-contributor',
      scenario,
      thresholdMs,
      wall,
      ...(outcome ? { outcome } : {}),
    }),
  );
}

describe('128-contributor p95 latency verification', () => {
  it('meets <= 750ms healthy p95 across 24 measured collector rounds with zero starvation', async () => {
    const registry = createContributorRegistry({ generation: 'gen-bench-1' });
    const authority = makeAuthority();
    const visited = new Set<string>();

    for (let i = 0; i < CONTRIBUTOR_COUNT; i += 1) {
      const id = `healthy-${String(i).padStart(3, '0')}`;
      const latencyMs = 3 + (i % 6) * 2;
      registry.register(
        makeContributor(id, async ({ signal }) => {
          visited.add(id);
          await delay(latencyMs, signal);
          return {
            items: [
              makeSignal(`sig-${id}-a`, { scope: 'personal', partitionKey: authority.partitionKey }),
              makeSignal(`sig-${id}-b`, { scope: 'personal', partitionKey: authority.partitionKey }),
            ],
          };
        }),
      );
    }

    const collector = createIntelligenceCollector({
      registry,
      cursors: createCursorStore(),
      hostConcurrencyLimiter: createConcurrencyLimiter(DEFAULT_COLLECTION_BUDGETS.maxConcurrentPerHost),
    });

    for (let warmup = 0; warmup < 2; warmup += 1) {
      await collector.collect({
        authority,
        reason: `warmup-${warmup}`,
        requestedAt: BASE_NOW,
      });
    }

    const wallDurations: number[] = [];
    const outcomeDurations: number[] = [];
    const rounds = 24;

    for (let round = 0; round < rounds; round += 1) {
      const start = performance.now();
      const outcome = await collector.collect({
        authority,
        reason: `healthy-round-${round}`,
        requestedAt: BASE_NOW,
      });
      const elapsedMs = performance.now() - start;

      expect(outcome.completeness).toBe('complete');
      expect(outcome.timedOut).toBe(false);
      expect(outcome.selectedContributorIds).toHaveLength(DEFAULT_COLLECTION_BUDGETS.maxContributorsPerEvaluation);
      expect(outcome.skippedContributorIds).toHaveLength(
        CONTRIBUTOR_COUNT - DEFAULT_COLLECTION_BUDGETS.maxContributorsPerEvaluation,
      );
      expect(outcome.degradedContributors).toHaveLength(0);

      wallDurations.push(elapsedMs);
      outcomeDurations.push(outcome.durationMs);
    }

    collector.dispose?.();

    const wallStats = computeLatencyStats(wallDurations);
    const outcomeStats = computeLatencyStats(outcomeDurations);
    reportMeasurement('healthy-collector', HEALTHY_P95_THRESHOLD_MS, wallStats, outcomeStats);

    expect(visited.size).toBe(CONTRIBUTOR_COUNT);
    expect(wallStats.samples).toBe(rounds);
    expect(wallStats.p95Ms).toBeLessThanOrEqual(HEALTHY_P95_THRESHOLD_MS);
    expect(outcomeStats.p95Ms).toBeLessThanOrEqual(HEALTHY_P95_THRESHOLD_MS);
  });

  it('meets <= 750ms healthy p95 across 20 end-to-end engine collectPacket rounds', async () => {
    const registry = createContributorRegistry({ generation: 'gen-bench-1' });
    const authority = makeAuthority();
    let totalCalls = 0;

    for (let i = 0; i < CONTRIBUTOR_COUNT; i += 1) {
      const id = `engine-${String(i).padStart(3, '0')}`;
      const latencyMs = 2 + (i % 5) * 2;
      registry.register(
        makeContributor(id, async ({ signal }) => {
          totalCalls += 1;
          await delay(latencyMs, signal);
          return {
            items: [makeSignal(`eng-sig-${id}`, { scope: 'personal', partitionKey: authority.partitionKey })],
          };
        }),
      );
    }

    const engine = createIntelligenceEngine({
      registry,
      resolveAuthority: () => authority,
      cursorStore: createCursorStore(),
      hostConcurrencyLimiter: createConcurrencyLimiter(DEFAULT_COLLECTION_BUDGETS.maxConcurrentPerHost),
      now: () => BASE_NOW_MS,
    });

    for (let warmup = 0; warmup < 2; warmup += 1) {
      await engine.collectPacket({
        authority,
        reason: `engine-warmup-${warmup}`,
        requestedAt: BASE_NOW,
      });
    }

    const wallDurations: number[] = [];
    const rounds = 20;

    for (let round = 0; round < rounds; round += 1) {
      const callsBefore = totalCalls;
      const start = performance.now();
      const packet = await engine.collectPacket({
        authority,
        reason: `engine-round-${round}`,
        requestedAt: BASE_NOW,
      });
      const elapsedMs = performance.now() - start;

      expect(packet.state).toBe('actionable');
      expect(totalCalls - callsBefore).toBeLessThanOrEqual(DEFAULT_COLLECTION_BUDGETS.maxContributorsPerEvaluation);
      expect(JSON.stringify(packet).length).toBeLessThanOrEqual(10_000);
      expect(packet.signals.length).toBeLessThanOrEqual(24);
      expect(packet.opportunities.length).toBeLessThanOrEqual(5);

      wallDurations.push(elapsedMs);
    }

    engine.dispose();

    const wallStats = computeLatencyStats(wallDurations);
    reportMeasurement('healthy-engine-collectPacket', HEALTHY_P95_THRESHOLD_MS, wallStats);

    expect(wallStats.samples).toBe(rounds);
    expect(wallStats.p95Ms).toBeLessThanOrEqual(HEALTHY_P95_THRESHOLD_MS);
  });

  it('meets <= 1,500ms degraded p95 under 128-contributor chaos failures (cold circuit breaker)', async () => {
    const authority = makeAuthority();
    const rounds = 20;
    const wallDurations: number[] = [];
    const outcomeDurations: number[] = [];
    const observedReasons = new Set<string>();

    for (let round = 0; round < rounds; round += 1) {
      const registry = createContributorRegistry({ generation: `gen-chaos-cold-${round}` });
      for (let i = 0; i < CONTRIBUTOR_COUNT; i += 1) {
        const id = `chaos-cold-${String(i).padStart(3, '0')}`;
        const bucket = i % 24;
        if (bucket < 4) {
          // Hanging contributors that ignore AbortSignal.
          registry.register(makeContributor(id, () => new Promise(() => {})));
        } else if (bucket < 8) {
          // Throwing contributors.
          registry.register(
            makeContributor(id, () => {
              throw new Error(`chaos-boom-${i}`);
            }),
          );
        } else if (bucket < 10) {
          // Malformed payload contributors.
          registry.register(makeContributor(id, () => ({ notItems: true }) as unknown as { items: [] }));
        } else if (bucket < 12) {
          // Over-budget payload contributors.
          registry.register(
            makeContributor(id, () => ({
              items: [
                makeSignal(
                  `big-${i}`,
                  { scope: 'personal', partitionKey: authority.partitionKey },
                  { summary: 'z'.repeat(2_000) },
                ),
              ],
            })),
          );
        } else if (bucket < 16) {
          // Slow but valid contributors.
          registry.register(
            makeContributor(id, async ({ signal }) => {
              await delay(40, signal);
              return {
                items: [makeSignal(`slow-${i}`, { scope: 'personal', partitionKey: authority.partitionKey })],
              };
            }),
          );
        } else {
          // Fast healthy contributors.
          registry.register(
            makeContributor(id, async ({ signal }) => {
              await delay(5, signal);
              return {
                items: [makeSignal(`ok-${i}`, { scope: 'personal', partitionKey: authority.partitionKey })],
              };
            }),
          );
        }
      }

      const collector = createIntelligenceCollector({
        registry,
        circuitBreaker: createCircuitBreaker(),
        hostConcurrencyLimiter: createConcurrencyLimiter(DEFAULT_COLLECTION_BUDGETS.maxConcurrentPerHost),
      });

      const start = performance.now();
      const outcome = await collector.collect({
        authority,
        reason: `chaos-cold-${round}`,
        requestedAt: BASE_NOW,
      });
      const elapsedMs = performance.now() - start;

      collector.dispose?.();

      expect(outcome.completeness).toBe('optional-degraded');
      expect(outcome.selectedContributorIds).toHaveLength(DEFAULT_COLLECTION_BUDGETS.maxContributorsPerEvaluation);
      expect(outcome.degradedContributors.length).toBeGreaterThanOrEqual(12);
      expect(outcome.items.length).toBeGreaterThan(0);

      for (const degraded of outcome.degradedContributors) {
        observedReasons.add(degraded.reason);
      }

      wallDurations.push(elapsedMs);
      outcomeDurations.push(outcome.durationMs);
    }

    const wallStats = computeLatencyStats(wallDurations);
    const outcomeStats = computeLatencyStats(outcomeDurations);
    reportMeasurement('degraded-chaos-cold-breaker', DEGRADED_P95_THRESHOLD_MS, wallStats, outcomeStats);

    expect(observedReasons.has('timeout')).toBe(true);
    expect(observedReasons.has('unavailable')).toBe(true);
    expect(observedReasons.has('invalid')).toBe(true);
    expect(observedReasons.has('over-budget')).toBe(true);
    expect(wallStats.samples).toBe(rounds);
    expect(wallStats.p95Ms).toBeLessThanOrEqual(DEGRADED_P95_THRESHOLD_MS);
    expect(outcomeStats.p95Ms).toBeLessThanOrEqual(DEGRADED_P95_THRESHOLD_MS);
  }, 60_000);

  it('meets <= 1,500ms degraded p95 under 128-contributor chaos failures (warm circuit breaker)', async () => {
    const authority = makeAuthority();
    const registry = createContributorRegistry({ generation: 'gen-chaos-warm' });

    for (let i = 0; i < CONTRIBUTOR_COUNT; i += 1) {
      const id = `chaos-warm-${String(i).padStart(3, '0')}`;
      const bucket = i % 16;
      if (bucket < 2) {
        registry.register(makeContributor(id, () => new Promise(() => {})));
      } else if (bucket < 4) {
        registry.register(
          makeContributor(id, () => {
            throw new Error(`warm-boom-${i}`);
          }),
        );
      } else if (bucket < 6) {
        registry.register(makeContributor(id, () => ({ notItems: true }) as unknown as { items: [] }));
      } else {
        registry.register(
          makeContributor(id, async ({ signal }) => {
            await delay(5 + (i % 4) * 3, signal);
            return {
              items: [makeSignal(`warm-ok-${i}`, { scope: 'personal', partitionKey: authority.partitionKey })],
            };
          }),
        );
      }
    }

    const clockOrigin = performance.now();
    let nowMs = BASE_NOW_MS;
    const collector = createIntelligenceCollector({
      registry,
      circuitBreaker: createCircuitBreaker(),
      hostConcurrencyLimiter: createConcurrencyLimiter(DEFAULT_COLLECTION_BUDGETS.maxConcurrentPerHost),
      now: () => nowMs + (performance.now() - clockOrigin),
    });

    // Advance through initial rounds to populate failure history across the fleet.
    for (let warmup = 0; warmup < 6; warmup += 1) {
      nowMs += 1_000;
      await collector.collect({
        authority,
        reason: `chaos-warm-prime-${warmup}`,
        requestedAt: new Date(nowMs).toISOString(),
      });
    }

    const wallDurations: number[] = [];
    const outcomeDurations: number[] = [];
    const rounds = 20;

    for (let round = 0; round < rounds; round += 1) {
      nowMs += 1_000;
      const start = performance.now();
      const outcome = await collector.collect({
        authority,
        reason: `chaos-warm-${round}`,
        requestedAt: new Date(nowMs).toISOString(),
      });
      const elapsedMs = performance.now() - start;

      expect(outcome.completeness).toBe('optional-degraded');
      expect(outcome.selectedContributorIds).toHaveLength(DEFAULT_COLLECTION_BUDGETS.maxContributorsPerEvaluation);
      expect(outcome.degradedContributors.length).toBeGreaterThan(0);
      expect(outcome.items.length).toBeGreaterThan(0);

      wallDurations.push(elapsedMs);
      outcomeDurations.push(outcome.durationMs);
    }

    collector.dispose?.();

    const wallStats = computeLatencyStats(wallDurations);
    const outcomeStats = computeLatencyStats(outcomeDurations);
    reportMeasurement('degraded-chaos-warm-breaker', DEGRADED_P95_THRESHOLD_MS, wallStats, outcomeStats);

    expect(wallStats.samples).toBe(rounds);
    expect(wallStats.p95Ms).toBeLessThanOrEqual(DEGRADED_P95_THRESHOLD_MS);
    expect(outcomeStats.p95Ms).toBeLessThanOrEqual(DEGRADED_P95_THRESHOLD_MS);
  }, 60_000);
});
