import {
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAuthorityContext,
  type SteeringPacket,
} from '@agimon-ai/po-core/intelligence';
import { describe, expect, it } from 'vitest';

import { intersectPermittedDestinations, sameAuthorityPartition } from '../../../src/services/authority';
import { createCircuitBreakerSeam } from '../../../src/services/collection/circuitBreaker';
import { createCursorStore } from '../../../src/services/collection/cursors';
import { createSteeringPacketCache } from '../../../src/services/steeringPacket';

function makeAuthority(overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  return {
    principalIssuer: 'issuer',
    principalSubject: 'user-1',
    identityKind: 'local-owner',
    constituency: 'personal',
    lane: 'private',
    partitionKey: 'p-1',
    sessionId: 's-1',
    sessionGeneration: 'gen-1',
    trustedAssistant: true,
    grants: [],
    permittedDestinations: ['dest-a', 'dest-b'],
    authorityFingerprint: 'fp-1',
    ...overrides,
  };
}

function makePacket(contributorId: string, overrides: Partial<SteeringPacket> = {}): SteeringPacket {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    packetId: `pkt-${contributorId}`,
    sessionGeneration: 'gen-1',
    authorityFingerprint: 'fp-1',
    partitionKey: 'p-1',
    lane: 'private',
    state: 'actionable',
    collectedAt: '2026-12-21T00:00:00.000Z',
    validUntil: '2026-12-21T00:05:00.000Z',
    directions: [],
    signals: [
      {
        version: PO_INTELLIGENCE_SCHEMA_VERSION,
        kind: 'signal',
        id: 'sig-1',
        revision: '1',
        observedAt: '2026-12-21T00:00:00.000Z',
        expiresAt: '2026-12-21T00:05:00.000Z',
        audience: { scope: 'personal' },
        references: [],
        signalType: 'state',
        state: 'open',
        summary: 'Open item',
        provenance: {
          contributorId,
          registrationGeneration: 'gen-1',
          sessionGeneration: 'gen-1',
          authorityFingerprint: 'fp-1',
          partitionKey: 'p-1',
          permittedDestinations: ['dest-a'],
          collectedAt: '2026-12-21T00:00:00.000Z',
          validUntil: '2026-12-21T00:05:00.000Z',
        },
      },
    ],
    guidance: [],
    opportunities: [],
    suppressions: [],
    inspections: [],
    degradedContributors: [],
    ...overrides,
  };
}

describe('1A seams', () => {
  it('intersects permitted destinations deterministically and compares authority partitions', () => {
    expect(intersectPermittedDestinations([])).toEqual([]);
    expect(
      intersectPermittedDestinations([
        ['b', 'a', 'c'],
        ['c', 'a'],
        ['a', 'd', 'c'],
      ]),
    ).toEqual(['a', 'c']);
    expect(intersectPermittedDestinations([['a'], ['b']])).toEqual([]);
    expect(sameAuthorityPartition(makeAuthority(), makeAuthority())).toBe(true);
    expect(sameAuthorityPartition(makeAuthority(), makeAuthority({ authorityFingerprint: 'fp-2' }))).toBe(false);
  });

  it('partitions and invalidates cursors by contributor, generation, and partition', () => {
    const store = createCursorStore();
    const k1 = {
      contributorId: 'tasks',
      schemaVersion: '1',
      sessionGeneration: 'gen-1',
      partitionKey: 'p-1',
      authorityFingerprint: 'fp-1',
    };
    const k2 = { ...k1, contributorId: 'calendar' };
    const k3 = { ...k1, sessionGeneration: 'gen-2', partitionKey: 'p-2' };
    store.set(k1, 'c1');
    store.set(k2, 'c2');
    store.set(k3, 'c3');

    expect(store.get(k1)).toBe('c1');
    expect(store.size).toBe(3);

    store.clearContributor('tasks', 'gen-1');
    expect(store.get(k1)).toBeUndefined();
    expect(store.get(k3)).toBe('c3');

    store.clearPartition('p-2');
    expect(store.get(k3)).toBeUndefined();

    store.clearGeneration('gen-1');
    expect(store.size).toBe(0);
  });

  it('invalidates cached SteeringPackets by contributor, generation, partition, or clearAll', () => {
    const cache = createSteeringPacketCache();
    const key1 = { sessionGeneration: 'gen-1', partitionKey: 'p-1', authorityFingerprint: 'fp-1' };
    const key2 = { sessionGeneration: 'gen-2', partitionKey: 'p-2', authorityFingerprint: 'fp-2' };
    cache.set(key1, makePacket('tasks'));
    cache.set(key2, makePacket('calendar', { sessionGeneration: 'gen-2', partitionKey: 'p-2' }));

    cache.clearContributor('tasks');
    expect(cache.get(key1)).toBeUndefined();
    expect(cache.get(key2)).toBeDefined();

    cache.clearPartition('p-2');
    expect(cache.size).toBe(0);
  });

  it('tracks circuit breaker open/half-open/closed states cleanly', () => {
    const breaker = createCircuitBreakerSeam({ failureThreshold: 2, openDurationMs: 1000 });
    expect(breaker.state('tasks')).toBe('closed');
    expect(breaker.allow('tasks', 0)).toBe(true);

    breaker.recordFailure('tasks', 100);
    expect(breaker.state('tasks')).toBe('closed');

    breaker.recordFailure('tasks', 200);
    expect(breaker.state('tasks')).toBe('open');
    expect(breaker.allow('tasks', 500)).toBe(false);

    expect(breaker.allow('tasks', 1200)).toBe(true);
    expect(breaker.state('tasks')).toBe('half-open');

    breaker.recordSuccess('tasks');
    expect(breaker.state('tasks')).toBe('closed');
    breaker.clearAll();
  });
});
