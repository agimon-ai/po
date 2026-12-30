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

const BASE_NOW = '2026-12-21T00:00:00.000Z';
const FUTURE_EXPIRY = '2026-12-21T01:00:00.000Z';

function makeAuthority(
  overrides: {
    constituency?: IntelligenceAuthorityContext['constituency'];
    lane?: IntelligenceAuthorityContext['lane'];
    permittedDestinations?: readonly string[];
    sessionGeneration?: string;
    spaceId?: string;
  } = {},
): IntelligenceAuthorityContext {
  const input = {
    environmentKind: 'local' as const,
    principal: {
      issuer: 'https://issuer.example',
      subject: 'user-1',
      identityKind: 'local-owner' as const,
    },
    workspaceAdmission: {
      workspaceId: 'ws-1',
      admitted: true,
    },
    partition: {
      kind: 'personal' as const,
      spaceId: overrides.spaceId ?? 'space-1',
      localTenancy: 'local-1',
    },
    constituency: overrides.constituency ?? 'personal',
    lane: overrides.lane ?? 'private',
    sessionId: 'sess-1',
    sessionGeneration: overrides.sessionGeneration ?? 'gen-1',
    trustedAssistant: true,
    grants: ['intel:read'],
  };
  if (overrides.permittedDestinations) {
    return buildIntelligenceAuthorityContext({
      ...input,
      permittedDestinations: overrides.permittedDestinations,
    });
  }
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
  overrides: Partial<Extract<IntelligenceContribution, { kind: 'signal' }>> = {},
): Extract<IntelligenceContribution, { kind: 'signal' }> {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'signal',
    id,
    revision: '1',
    observedAt: BASE_NOW,
    expiresAt: FUTURE_EXPIRY,
    audience: { scope: 'personal' },
    references: [],
    signalType: 'state',
    state: 'open',
    summary: `Signal ${id}`,
    ...overrides,
  };
}

function makeContributor(
  id: string,
  collect: IntelligenceContributorDefinition['collect'],
  overrides: Partial<Omit<IntelligenceContributorDefinition, 'id' | 'collect'>> = {},
): IntelligenceContributorDefinition {
  return {
    id,
    label: `Contributor ${id}`,
    version: '1',
    description: `Test contributor ${id}`,
    families: ['signal'],
    collect,
    ...overrides,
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

describe('Phase 1C bounded collection', () => {
  it('defines default budgets matching the Phase 1C architecture table', () => {
    expect(DEFAULT_COLLECTION_BUDGETS).toEqual({
      maxConcurrentPerSession: 6,
      maxConcurrentPerHost: 18,
      maxContributorsPerEvaluation: 24,
      contributorTimeoutMs: 200,
      totalDeadlineMs: 1_500,
      maxPayloadBytes: 8 * 1024,
      maxSignalsPerContributor: 8,
      maxRenderedCharsPerContributor: 1_200,
    });
  });

  it('stamps broker-verified provenance and blocks expired or unauthorized items', async () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    const baseAuthority = makeAuthority();
    const privateDest = `private:${baseAuthority.partitionKey}`;
    const authority = makeAuthority({
      constituency: 'hybrid-personal-supporting-org',
      lane: 'private',
      permittedDestinations: [privateDest, 'org-channel:eng'],
    });

    registry.register(
      makeContributor('tasks', () => ({
        items: [
          makeSignal('ok-1', { audience: { scope: 'personal' } }),
          makeSignal('expired-1', { observedAt: '2026-12-20T23:00:00.000Z', expiresAt: '2026-12-20T23:59:59.000Z' }),
        ],
      })),
    );

    const collector = createIntelligenceCollector({
      registry,
      destination: 'org-channel:eng',
    });

    const outcome = await collector.collect({
      authority,
      reason: 'periodic',
      requestedAt: BASE_NOW,
    });

    // Personal signal is blocked from organizational destination by pre-inference barrier.
    expect(outcome.items).toHaveLength(0);
    expect(outcome.blockedItems).toEqual([
      { id: 'expired-1', contributorId: 'tasks', reason: 'expired-item' },
      { id: 'ok-1', contributorId: 'tasks', reason: 'destination-denied' },
    ]);
    expect(outcome.completeness).toBe('complete');

    const privateCollector = createIntelligenceCollector({
      registry,
      destination: privateDest,
    });
    const privateOutcome = await privateCollector.collect({
      authority,
      reason: 'periodic',
      requestedAt: BASE_NOW,
    });

    expect(privateOutcome.items).toHaveLength(1);
    expect(privateOutcome.items[0]?.provenance).toMatchObject({
      contributorId: 'tasks',
      sessionGeneration: 'gen-1',
      authorityFingerprint: authority.authorityFingerprint,
      partitionKey: authority.partitionKey,
      permittedDestinations: [privateDest],
      collectedAt: BASE_NOW,
    });
    collector.dispose?.();
    privateCollector.dispose?.();
  });

  it('rejects invalid authority contexts fail-closed', async () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    const collector = createIntelligenceCollector({ registry });
    const forged = { ...makeAuthority(), authorityFingerprint: 'forged-fp' };

    await expect(
      collector.collect({
        authority: forged,
        reason: 'periodic',
        requestedAt: BASE_NOW,
      }),
    ).rejects.toThrow();
    collector.dispose?.();
  });

  it('advances delta cursors only after full atomic validation and enforces removedIds tombstones', async () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    const cursors = createCursorStore();
    const collector = createIntelligenceCollector({ registry, cursors });
    const authority = makeAuthority();
    const seenCursors: (string | undefined)[] = [];
    let step = 0;

    registry.register(
      makeContributor(
        'calendar',
        ({ cursor }) => {
          seenCursors.push(cursor);
          step += 1;
          if (step === 1) {
            return { items: [makeSignal('ev-1')], nextCursor: 'c-1' };
          }
          if (step === 2) {
            // Delta without removedIds must be rejected and clear the cursor.
            return { items: [], isDelta: true, nextCursor: 'c-2' };
          }
          return { items: [makeSignal('ev-2')], isDelta: true, removedIds: ['ev-1'], nextCursor: 'c-3' };
        },
        { supportsDelta: true },
      ),
    );

    const first = await collector.collect({ authority, reason: 'tick', requestedAt: BASE_NOW });
    expect(first.batches[0]?.cursorAdvanced).toBe(true);
    expect(first.batches[0]?.nextCursor).toBe('c-1');

    const second = await collector.collect({ authority, reason: 'tick', requestedAt: BASE_NOW });
    expect(second.completeness).toBe('optional-degraded');
    expect(second.degradedContributors[0]).toMatchObject({ source: 'calendar', reason: 'invalid' });
    expect(cursors.size).toBe(0);

    const third = await collector.collect({ authority, reason: 'tick', requestedAt: BASE_NOW });
    expect(third.completeness).toBe('complete');
    expect(third.batches[0]?.removedIds).toEqual(['ev-1']);
    expect(third.batches[0]?.cursorAdvanced).toBe(true);
    expect(seenCursors).toEqual([undefined, 'c-1', undefined]);
    collector.dispose?.();
  });

  it('enforces per-contributor payload byte, signal count, rendered char, and family budgets', async () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    const cursors = createCursorStore();
    const collector = createIntelligenceCollector({
      registry,
      cursors,
      budgets: {
        maxSignalsPerContributor: 2,
        maxRenderedCharsPerContributor: 40,
        maxPayloadBytes: 2_000,
      },
    });

    registry.register(
      makeContributor(
        'too-many-signals',
        () => ({
          items: [makeSignal('s1'), makeSignal('s2'), makeSignal('s3')],
          nextCursor: 'bad',
        }),
        { supportsDelta: true },
      ),
    );
    registry.register(
      makeContributor('too-long-text', () => ({
        items: [makeSignal('l1', { summary: 'x'.repeat(60) })],
      })),
    );
    registry.register(
      makeContributor('wrong-family', () => ({
        items: [
          {
            version: PO_INTELLIGENCE_SCHEMA_VERSION,
            kind: 'guidance',
            id: 'g1',
            revision: '1',
            observedAt: BASE_NOW,
            expiresAt: FUTURE_EXPIRY,
            audience: { scope: 'personal' },
            references: [],
            appliesTo: [],
            guidanceType: 'tip',
            text: 'hi',
          },
        ],
      })),
    );

    const outcome = await collector.collect({
      authority: makeAuthority(),
      reason: 'budget-test',
      requestedAt: BASE_NOW,
    });

    expect(outcome.items).toHaveLength(0);
    expect(cursors.size).toBe(0);
    expect(outcome.degradedContributors).toEqual([
      expect.objectContaining({ source: 'too-long-text', reason: 'over-budget' }),
      expect.objectContaining({ source: 'too-many-signals', reason: 'over-budget' }),
      expect.objectContaining({ source: 'wrong-family', reason: 'invalid' }),
    ]);
    collector.dispose?.();
  });

  it('distinguishes complete, optional-degraded, and required-degraded completeness states', async () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    const collector = createIntelligenceCollector({ registry });
    const authority = makeAuthority();

    const empty = await collector.collect({ authority, reason: 'empty', requestedAt: BASE_NOW });
    expect(empty.completeness).toBe('complete');
    expect(empty.items).toHaveLength(0);

    registry.register(
      makeContributor(
        'calendar',
        () => {
          throw new Error('calendar offline');
        },
        { requiredFor: ['schedule-conflict'] },
      ),
    );
    registry.register(
      makeContributor('tasks', () => ({
        items: [makeSignal('t1')],
      })),
    );

    const reqDegraded = await collector.collect({ authority, reason: 'check', requestedAt: BASE_NOW });
    expect(reqDegraded.completeness).toBe('required-degraded');
    expect(reqDegraded.degradedContributors[0]).toMatchObject({
      source: 'calendar',
      reason: 'unavailable',
      requiredFor: ['schedule-conflict'],
    });
    expect(reqDegraded.items.map((item) => item.id)).toEqual(['t1']);
    collector.dispose?.();
  });

  it('enforces single-flight half-open recovery probes and bounded exponential backoff in circuit breaker', () => {
    const breaker = createCircuitBreaker({
      failureThreshold: 2,
      openDurationMs: 1_000,
      maxOpenDurationMs: 4_000,
    });

    breaker.recordFailure('src', 100);
    breaker.recordFailure('src', 200);
    expect(breaker.state('src')).toBe('open');
    expect(breaker.allow('src', 1_199)).toBe(false);

    // Exactly one probe is allowed once openDurationMs elapses.
    expect(breaker.allow('src', 1_200)).toBe(true);
    expect(breaker.state('src')).toBe('half-open');
    expect(breaker.allow('src', 1_201)).toBe(false);

    // Probe failure re-opens with doubled backoff (2,000 ms).
    breaker.recordFailure('src', 1_250);
    expect(breaker.state('src')).toBe('open');
    expect(breaker.allow('src', 3_249)).toBe(false);
    expect(breaker.allow('src', 3_250)).toBe(true);

    // Success closes circuit completely.
    breaker.recordSuccess('src');
    expect(breaker.state('src')).toBe('closed');
    expect(breaker.allow('src', 3_251)).toBe(true);
  });

  it('cancels in-flight reads, clears cursors, and rejects late results on disposal or reload', async () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    const cursors = createCursorStore();
    const breaker = createCircuitBreaker({ failureThreshold: 1 });
    const collector = createIntelligenceCollector({ registry, cursors, circuitBreaker: breaker });
    const authority = makeAuthority();

    let sawAbort = false;
    let releaseLate!: () => void;
    const reg = registry.register(
      makeContributor(
        'slow-dispose',
        async ({ signal }) => {
          signal.addEventListener('abort', () => {
            sawAbort = true;
          });
          await new Promise<void>((resolve) => {
            releaseLate = resolve;
          });
          return { items: [makeSignal('late-item')], nextCursor: 'late-cursor' };
        },
        { supportsDelta: true },
      ),
    );

    const pending = collector.collect({ authority, reason: 'dispose-test', requestedAt: BASE_NOW });
    await delay(10);
    reg.dispose();
    releaseLate();

    const outcome = await pending;
    expect(sawAbort).toBe(true);
    expect(outcome.items).toHaveLength(0);
    expect(outcome.degradedContributors[0]).toMatchObject({ source: 'slow-dispose', reason: 'revoked' });
    expect(cursors.size).toBe(0);
    expect(breaker.state('slow-dispose')).toBe('closed');
    collector.dispose?.();
  });

  it('enforces per-session (6) and shared per-host (18) concurrency caps', async () => {
    let activeHost = 0;
    let peakHost = 0;
    const sharedHostLimiter = createConcurrencyLimiter(18);
    const collectors: ReturnType<typeof createIntelligenceCollector>[] = [];
    const authorities: IntelligenceAuthorityContext[] = [];

    const runs = Array.from({ length: 4 }, (_, sessionIdx) => {
      const registry = createContributorRegistry({ generation: `gen-${sessionIdx}` });
      const authority = makeAuthority({ sessionGeneration: `gen-${sessionIdx}` });
      authorities.push(authority);
      let activeSession = 0;
      let peakSession = 0;

      for (let i = 0; i < 24; i++) {
        registry.register(
          makeContributor(`s${sessionIdx}-c${i}`, async () => {
            activeSession += 1;
            activeHost += 1;
            peakSession = Math.max(peakSession, activeSession);
            peakHost = Math.max(peakHost, activeHost);
            await delay(15);
            activeSession -= 1;
            activeHost -= 1;
            return { items: [] };
          }),
        );
      }

      const collector = createIntelligenceCollector({
        registry,
        hostConcurrencyLimiter: sharedHostLimiter,
      });
      collectors.push(collector);
      return collector.collect({ authority, reason: 'concurrency', requestedAt: BASE_NOW }).then(() => peakSession);
    });

    const sessionPeaks = await Promise.all(runs);
    for (const peak of sessionPeaks) {
      expect(peak).toBeLessThanOrEqual(6);
    }
    expect(peakHost).toBeLessThanOrEqual(18);
    for (const collector of collectors) collector.dispose?.();
  });

  it('rotates fairly across 128 contributors with zero starvation and meets <= 750ms healthy p95', async () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    const authority = makeAuthority();
    const visited = new Set<string>();

    for (let i = 0; i < 128; i++) {
      const id = `contrib-${String(i).padStart(3, '0')}`;
      registry.register(
        makeContributor(id, async () => {
          visited.add(id);
          await delay(5);
          return { items: [makeSignal(`sig-${id}`)] };
        }),
      );
    }

    const collector = createIntelligenceCollector({ registry });
    const durations: number[] = [];

    for (let round = 0; round < 6; round++) {
      const outcome = await collector.collect({
        authority,
        reason: `round-${round}`,
        requestedAt: BASE_NOW,
      });
      expect(outcome.completeness).toBe('complete');
      expect(outcome.selectedContributorIds).toHaveLength(24);
      expect(outcome.skippedContributorIds).toHaveLength(104);
      durations.push(outcome.durationMs);
    }

    // 6 rounds * 24 = 144 slots >= 128 contributors -> every contributor visited.
    expect(visited.size).toBe(128);

    const sorted = [...durations].sort((a, b) => a - b);
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!;
    expect(p95).toBeLessThanOrEqual(750);
    collector.dispose?.();
  });

  it('isolates chaos failures in a 128-contributor fixture within the 1,500ms total deadline', async () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    const authority = makeAuthority();

    for (let i = 0; i < 128; i++) {
      const id = `chaos-${String(i).padStart(3, '0')}`;
      if (i < 4) {
        // Hanging contributors that ignore AbortSignal.
        registry.register(makeContributor(id, () => new Promise(() => {})));
      } else if (i < 8) {
        // Throwing contributors.
        registry.register(
          makeContributor(id, () => {
            throw new Error(`boom-${i}`);
          }),
        );
      } else if (i < 12) {
        // Malformed payload contributors.
        registry.register(makeContributor(id, () => ({ notItems: true }) as unknown as { items: [] }));
      } else if (i < 16) {
        // Over-budget contributors.
        registry.register(
          makeContributor(id, () => ({
            items: [makeSignal(`big-${i}`, { summary: 'z'.repeat(2_000) })],
          })),
        );
      } else {
        registry.register(
          makeContributor(id, async () => {
            await delay(5);
            return { items: [makeSignal(`healthy-${i}`)] };
          }),
        );
      }
    }

    const collector = createIntelligenceCollector({ registry });
    const startedAt = Date.now();
    const outcome = await collector.collect({
      authority,
      reason: 'chaos',
      requestedAt: BASE_NOW,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThanOrEqual(1_500);
    expect(outcome.durationMs).toBeLessThanOrEqual(1_500);
    expect(outcome.completeness).toBe('optional-degraded');
    expect(outcome.selectedContributorIds).toHaveLength(24);
    expect(outcome.degradedContributors.length).toBe(16);
    expect(outcome.items.length).toBe(8);

    const reasons = new Map<string, number>();
    for (const d of outcome.degradedContributors) {
      reasons.set(d.reason, (reasons.get(d.reason) ?? 0) + 1);
    }
    expect(reasons.get('timeout')).toBe(4);
    expect(reasons.get('unavailable')).toBe(4);
    expect(reasons.get('invalid')).toBe(4);
    expect(reasons.get('over-budget')).toBe(4);
    collector.dispose?.();
  });

  it('retains unchanged suppressions across deltas, applies removedIds tombstones, and never extends freshness', async () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    const cursors = createCursorStore();
    const collector = createIntelligenceCollector({
      registry,
      cursors,
      itemTtlMs: 60_000,
    });
    const authority = makeAuthority();
    const t0 = '2026-12-21T00:00:00.000Z';
    const t1 = '2026-12-21T00:00:30.000Z';
    const t2 = '2026-12-21T00:00:45.000Z';
    const t3 = '2026-12-21T00:01:00.000Z'; // equals validUntil from t0 (60s TTL)
    let step = 0;

    const suppressionItem: Extract<IntelligenceContribution, { kind: 'suppression' }> = {
      version: PO_INTELLIGENCE_SCHEMA_VERSION,
      kind: 'suppression',
      id: 'sup-1',
      revision: '1',
      observedAt: t0,
      expiresAt: FUTURE_EXPIRY,
      audience: { scope: 'personal' },
      references: [],
      targetRefs: [{ namespace: 'tasks', resourceType: 'task', resourceId: '123', revision: '1' }],
      reason: 'dismissed',
      until: FUTURE_EXPIRY,
    };

    registry.register(
      makeContributor(
        'tasks',
        () => {
          step += 1;
          if (step === 1) {
            return {
              items: [suppressionItem, makeSignal('sig-1', { observedAt: t0, expiresAt: FUTURE_EXPIRY })],
              nextCursor: 'c-1',
            };
          }
          if (step === 2) {
            // Unchanged delta: both suppression and signal must be retained with original freshness.
            return { items: [], isDelta: true, removedIds: [], nextCursor: 'c-2' };
          }
          if (step === 3) {
            // Tombstone removes the suppression while keeping sig-1 unchanged.
            return { items: [], isDelta: true, removedIds: ['sup-1'], nextCursor: 'c-3' };
          }
          // Unchanged delta at t3 (== original validUntil): sig-1 must expire and NOT be refreshed.
          return { items: [], isDelta: true, removedIds: [], nextCursor: 'c-4' };
        },
        { families: ['signal', 'suppression'], supportsDelta: true },
      ),
    );

    const first = await collector.collect({ authority, reason: 'tick', requestedAt: t0 });
    expect(first.items.map((item) => item.id)).toEqual(['sig-1', 'sup-1']);
    const initialSuppression = first.items.find((item) => item.id === 'sup-1')!;
    const initialSignal = first.items.find((item) => item.id === 'sig-1')!;

    const second = await collector.collect({ authority, reason: 'tick', requestedAt: t1 });
    expect(second.batches[0]?.isDelta).toBe(true);
    expect(second.batches[0]?.items).toEqual([]);
    expect(second.items.map((item) => item.id)).toEqual(['sig-1', 'sup-1']);
    const retainedSuppression = second.items.find((item) => item.id === 'sup-1')!;
    expect(retainedSuppression.observedAt).toBe(initialSuppression.observedAt);
    expect(retainedSuppression.expiresAt).toBe(initialSuppression.expiresAt);
    expect(retainedSuppression.provenance.collectedAt).toBe(initialSuppression.provenance.collectedAt);
    expect(retainedSuppression.provenance.validUntil).toBe(initialSuppression.provenance.validUntil);

    const third = await collector.collect({ authority, reason: 'tick', requestedAt: t2 });
    expect(third.batches[0]?.removedIds).toEqual(['sup-1']);
    expect(third.items.map((item) => item.id)).toEqual(['sig-1']);
    expect(third.items[0]!.provenance.collectedAt).toBe(initialSignal.provenance.collectedAt);
    expect(third.items[0]!.provenance.validUntil).toBe(initialSignal.provenance.validUntil);

    const fourth = await collector.collect({ authority, reason: 'tick', requestedAt: t3 });
    expect(fourth.items).toEqual([]);
    expect(fourth.blockedItems).toEqual([
      expect.objectContaining({ id: 'sig-1', contributorId: 'tasks', reason: 'expired-item' }),
    ]);
    collector.dispose?.();
  });

  it('evicts oldest LRU snapshot with its cursor and enforces budgets on materialized snapshots', async () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    const cursors = createCursorStore();
    const collector = createIntelligenceCollector({
      registry,
      cursors,
      maxSnapshotEntries: 2,
      budgets: { maxSignalsPerContributor: 2 },
    });
    const authority = makeAuthority();
    const seen = new Map<string, (string | undefined)[]>();

    for (const id of ['a', 'b', 'c']) {
      seen.set(id, []);
      registry.register(
        makeContributor(
          id,
          ({ cursor }) => {
            seen.get(id)!.push(cursor);
            return {
              items: [makeSignal(`${id}-1`)],
              isDelta: cursor !== undefined,
              removedIds: cursor !== undefined ? [] : undefined,
              nextCursor: `${id}-c1`,
            };
          },
          { supportsDelta: true },
        ),
      );
    }

    // First pass collects a, b, c; with maxSnapshotEntries=2, 'a' is evicted along with its cursor.
    await collector.collect({ authority, reason: 'tick-1', requestedAt: BASE_NOW });
    expect(cursors.size).toBe(2);

    await collector.collect({ authority, reason: 'tick-2', requestedAt: BASE_NOW });
    expect(seen.get('a')).toEqual([undefined, undefined]);
    expect(seen.get('b')?.[1]).toBe('b-c1');
    expect(seen.get('c')?.[1]).toBe('c-c1');
    collector.dispose?.();

    // Verify materialized signal budget rejection clears snapshot and cursor atomically.
    const budgetRegistry = createContributorRegistry({ generation: 'gen-1' });
    const budgetCursors = createCursorStore();
    const budgetCollector = createIntelligenceCollector({
      registry: budgetRegistry,
      cursors: budgetCursors,
      budgets: { maxSignalsPerContributor: 2 },
    });
    let budgetStep = 0;
    const budgetSeen: (string | undefined)[] = [];
    budgetRegistry.register(
      makeContributor(
        'accum',
        ({ cursor }) => {
          budgetSeen.push(cursor);
          budgetStep += 1;
          if (budgetStep === 1) return { items: [makeSignal('s1'), makeSignal('s2')], nextCursor: 'c1' };
          if (budgetStep === 2) return { items: [makeSignal('s3')], isDelta: true, removedIds: [], nextCursor: 'c2' };
          return { items: [makeSignal('s4')], nextCursor: 'c3' };
        },
        { supportsDelta: true },
      ),
    );

    const r1 = await budgetCollector.collect({ authority, reason: 'b1', requestedAt: BASE_NOW });
    expect(r1.items).toHaveLength(2);
    const r2 = await budgetCollector.collect({ authority, reason: 'b2', requestedAt: BASE_NOW });
    expect(r2.completeness).toBe('optional-degraded');
    expect(r2.degradedContributors[0]).toMatchObject({ source: 'accum', reason: 'over-budget' });
    expect(r2.items).toHaveLength(0);
    expect(budgetCursors.size).toBe(0);
    const r3 = await budgetCollector.collect({ authority, reason: 'b3', requestedAt: BASE_NOW });
    expect(r3.items.map((item) => item.id)).toEqual(['s4']);
    expect(budgetSeen).toEqual([undefined, 'c1', undefined]);
    budgetCollector.dispose?.();
  });

  it('isolates snapshot caches across lanes and invalidates on error, reload, and disposal', async () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    const cursors = createCursorStore();
    const collector = createIntelligenceCollector({ registry, cursors });
    const privateAuth = makeAuthority({ constituency: 'personal', lane: 'private' });
    const orgAuth = buildIntelligenceAuthorityContext({
      environmentKind: 'hosted',
      principal: { issuer: 'https://auth.example', subject: 'user-alice', identityKind: 'hosted', org: 'acme' },
      workspaceAdmission: { workspaceId: 'ws-org', admitted: true, visibleWorkspaceIds: ['ws-org'] },
      partition: { kind: 'org-seat', workspaceId: 'ws-org' },
      constituency: 'org-seat',
      lane: 'organizational',
      sessionId: 'sess-org',
      sessionGeneration: 'gen-1',
      trustedAssistant: true,
      seatBinding: { seatId: 'seat-1', verified: true, workspaceId: 'ws-org' },
      grants: ['workspace:read'],
      permittedDestinations: ['org:acme', 'workspace:ws-org', 'seat:seat-1'],
    });

    let failOrg = false;
    const seenCursors: string[] = [];

    const reg = registry.register(
      makeContributor(
        'shared',
        ({ authority, cursor }) => {
          seenCursors.push(`${authority.lane}:${cursor ?? 'none'}`);
          if (authority.lane === 'organizational' && failOrg) {
            throw new Error('org read failed');
          }
          if (cursor !== undefined) {
            return { items: [], isDelta: true, removedIds: [], nextCursor: `${authority.lane}-c2` };
          }
          const audience =
            authority.lane === 'private'
              ? ({ scope: 'personal' } as const)
              : ({ scope: 'workspace', workspaceId: 'ws-org' } as const);
          return {
            items: [makeSignal(`${authority.lane}-sig`, { audience })],
            nextCursor: `${authority.lane}-c1`,
          };
        },
        { supportsDelta: true },
      ),
    );

    const p1 = await collector.collect({ authority: privateAuth, reason: 't1', requestedAt: BASE_NOW });
    const o1 = await collector.collect({ authority: orgAuth, reason: 't1', requestedAt: BASE_NOW });
    expect(p1.items.map((item) => item.id)).toEqual(['private-sig']);
    expect(o1.items.map((item) => item.id)).toEqual(['organizational-sig']);

    // Error on org lane clears org snapshot/cursor without affecting private lane.
    failOrg = true;
    const oErr = await collector.collect({ authority: orgAuth, reason: 't2', requestedAt: BASE_NOW });
    expect(oErr.completeness).toBe('optional-degraded');
    expect(oErr.items).toEqual([]);

    const p2 = await collector.collect({ authority: privateAuth, reason: 't2', requestedAt: BASE_NOW });
    expect(p2.items.map((item) => item.id)).toEqual(['private-sig']);

    // Org lane resyncs cleanly from undefined cursor.
    failOrg = false;
    const o2 = await collector.collect({ authority: orgAuth, reason: 't3', requestedAt: BASE_NOW });
    expect(o2.items.map((item) => item.id)).toEqual(['organizational-sig']);
    expect(seenCursors).toContain('organizational:none');

    // Disposing contributor clears its snapshot and cursor.
    reg.dispose();
    expect(cursors.size).toBe(0);

    // Reload clears generation snapshots and cursors.
    registry.register(
      makeContributor(
        'shared',
        ({ cursor }) => ({
          items: cursor ? [] : [makeSignal('after-reload')],
          isDelta: cursor !== undefined,
          removedIds: cursor !== undefined ? [] : undefined,
          nextCursor: 'r-1',
        }),
        { supportsDelta: true },
      ),
    );
    await collector.collect({ authority: privateAuth, reason: 't4', requestedAt: BASE_NOW });
    expect(cursors.size).toBe(1);
    registry.reload('gen-2');
    expect(cursors.size).toBe(0);

    collector.dispose?.();
    expect(cursors.size).toBe(0);
  });

  it('prevents stale overlapping reads from resurrecting tombstoned items or regressing cursors', async () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    const cursors = createCursorStore();
    const collector = createIntelligenceCollector({ registry, cursors });
    const authority = makeAuthority();

    let callCount = 0;
    let releaseSlow!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let allowSlowFinish!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      allowSlowFinish = resolve;
    });

    const seenCursors: (string | undefined)[] = [];
    registry.register(
      makeContributor(
        'race',
        async ({ cursor }) => {
          seenCursors.push(cursor);
          callCount += 1;
          if (callCount === 1) {
            return { items: [makeSignal('ephemeral-1')], nextCursor: 'c-1' };
          }
          if (callCount === 2) {
            // Slow read captures c-1 before tombstone lands and returns unchanged delta.
            releaseSlow();
            await slowGate;
            return { items: [], isDelta: true, removedIds: [], nextCursor: 'c-1-stale' };
          }
          // Fast read tombstones ephemeral-1 and advances cursor to c-2.
          return { items: [], isDelta: true, removedIds: ['ephemeral-1'], nextCursor: 'c-2' };
        },
        { supportsDelta: true },
      ),
    );

    const initial = await collector.collect({ authority, reason: 'seed', requestedAt: BASE_NOW });
    expect(initial.items.map((item) => item.id)).toEqual(['ephemeral-1']);

    const slowPromise = collector.collect({ authority, reason: 'slow', requestedAt: BASE_NOW });
    await slowStarted;

    const fast = await collector.collect({ authority, reason: 'tombstone', requestedAt: BASE_NOW });
    expect(fast.completeness).toBe('complete');
    expect(fast.items).toEqual([]);

    allowSlowFinish();
    const slow = await slowPromise;
    expect(slow.degradedContributors).toEqual([expect.objectContaining({ source: 'race', reason: 'stale' })]);

    // Subsequent collect must see c-2 (not c-1-stale) and must NOT resurrect ephemeral-1.
    const check = await collector.collect({ authority, reason: 'verify', requestedAt: BASE_NOW });
    expect(check.items).toEqual([]);
    expect(seenCursors).toEqual([undefined, 'c-1', 'c-1', 'c-2']);
    collector.dispose?.();
  });

  it('rejects a delta replacement when the incoming item is expired instead of retaining the old item', async () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    const collector = createIntelligenceCollector({ registry });
    const authority = makeAuthority();
    let step = 0;

    registry.register(
      makeContributor(
        'calendar',
        () => {
          step += 1;
          if (step === 1) {
            return { items: [makeSignal('ev-1', { expiresAt: FUTURE_EXPIRY })], nextCursor: 'c-1' };
          }
          return {
            items: [
              makeSignal('ev-1', {
                revision: '2',
                observedAt: '2026-12-19T23:00:00.000Z',
                expiresAt: '2026-12-20T00:00:00.000Z',
              }),
            ],
            isDelta: true,
            removedIds: [],
            nextCursor: 'c-2',
          };
        },
        { supportsDelta: true },
      ),
    );

    const first = await collector.collect({ authority, reason: 't1', requestedAt: BASE_NOW });
    expect(first.items.map((item) => item.id)).toEqual(['ev-1']);

    const second = await collector.collect({ authority, reason: 't2', requestedAt: BASE_NOW });
    expect(second.items).toEqual([]);
    expect(second.blockedItems).toEqual([
      expect.objectContaining({ id: 'ev-1', contributorId: 'calendar', reason: 'expired-item' }),
    ]);
    collector.dispose?.();
  });
});
