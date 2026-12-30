import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_RETRY_JITTER_RATIO,
  MAX_TRANSIENT_RETRIES,
  OPPORTUNITY_RETRY_FAILURE_CLASSES,
  RETRY_BACKOFF_DELAYS_MS,
  deriveAdmissionIdempotencyKey,
  deriveCanonicalOpportunityKey,
  deriveOpportunityIdentity,
  deriveOpportunityItemId,
  isRetryableFailureClass,
  planOpportunityRetry,
  type CanonicalOpportunityInput,
} from '../../../src/services/wakeOpportunityPolicy';

const BASE_START = '2026-12-21T01:00:00.000Z';
const BASE_END = '2026-12-21T02:00:00.000Z';

const makeOpportunity = (overrides: Partial<CanonicalOpportunityInput> = {}): CanonicalOpportunityInput => ({
  sessionId: 'sess:assistant-1',
  partitionKey: 'part:owner-1:personal',
  entityIds: [
    { namespace: 'task', id: 'task-42' },
    { namespace: 'calendar', id: 'evt-7' },
  ],
  window: { start: BASE_START, end: BASE_END },
  proposedOutcome: 'prepare-brief',
  ...overrides,
});

describe('wakeOpportunityPolicy identity', () => {
  it('derives a stable opaque opportunity key independent of entity order and duplicates', async () => {
    const first = await deriveCanonicalOpportunityKey(makeOpportunity());
    const reordered = await deriveCanonicalOpportunityKey(
      makeOpportunity({
        entityIds: [
          { namespace: 'calendar', id: 'evt-7' },
          { namespace: 'task', id: 'task-42' },
          { namespace: 'calendar', id: 'evt-7' },
        ],
      }),
    );

    expect(first).toMatch(/^opp_[0-9a-f]{64}$/u);
    expect(reordered).toBe(first);
    expect(first).not.toContain('task-42');
    expect(first).not.toContain('prepare-brief');
    expect(first).not.toContain('part:owner-1:personal');
  });

  it('normalizes equivalent ISO timestamps and epoch milliseconds to the same key', async () => {
    const iso = await deriveCanonicalOpportunityKey(
      makeOpportunity({
        window: { start: '2026-12-21T01:00:00Z', end: '2026-12-21T02:00:00.000Z' },
      }),
    );
    const epoch = await deriveCanonicalOpportunityKey(
      makeOpportunity({
        window: { start: Date.parse(BASE_START), end: Date.parse(BASE_END) },
      }),
    );

    expect(epoch).toBe(iso);
  });

  it('ignores extra runtime properties so raw evidence never affects or leaks into digests', async () => {
    const clean = await deriveCanonicalOpportunityKey(makeOpportunity());
    const withRawExtras = {
      ...makeOpportunity(),
      prompt: 'secret raw prompt content',
      reasoning: 'private chain of thought',
      rawEvidence: { body: 'confidential email body' },
    } as CanonicalOpportunityInput;

    const derived = await deriveCanonicalOpportunityKey(withRawExtras);
    expect(derived).toBe(clean);
    expect(derived).not.toContain('secret');
    expect(derived).not.toContain('confidential');
  });

  it('distinguishes keys across session, partition, entity, window, outcome, and delimiter boundaries', async () => {
    const base = await deriveCanonicalOpportunityKey(makeOpportunity());
    const diffSession = await deriveCanonicalOpportunityKey(makeOpportunity({ sessionId: 'sess:assistant-2' }));
    const diffPartition = await deriveCanonicalOpportunityKey(makeOpportunity({ partitionKey: 'part:owner-1:team-a' }));
    const diffEntity = await deriveCanonicalOpportunityKey(
      makeOpportunity({ entityIds: [{ namespace: 'task', id: 'task-99' }] }),
    );
    const diffWindow = await deriveCanonicalOpportunityKey(makeOpportunity({ window: { start: BASE_START } }));
    const diffOutcome = await deriveCanonicalOpportunityKey(makeOpportunity({ proposedOutcome: 'escalate-review' }));

    expect(new Set([base, diffSession, diffPartition, diffEntity, diffWindow, diffOutcome]).size).toBe(6);

    const collisionA = await deriveCanonicalOpportunityKey(
      makeOpportunity({ entityIds: [{ namespace: 'a:b', id: 'c' }] }),
    );
    const collisionB = await deriveCanonicalOpportunityKey(
      makeOpportunity({ entityIds: [{ namespace: 'a', id: 'b:c' }] }),
    );
    expect(collisionA).not.toBe(collisionB);
  });

  it('derives stable opaque itemId and admission idempotency keys per evidence revision', async () => {
    const rev1 = await deriveOpportunityIdentity({ ...makeOpportunity(), evidenceRevision: 'rev:1' });
    const rev2 = await deriveOpportunityIdentity({ ...makeOpportunity(), evidenceRevision: 'rev:2' });

    expect(rev1.opportunityKey).toMatch(/^opp_[0-9a-f]{64}$/u);
    expect(rev1.itemId).toMatch(/^item_[0-9a-f]{64}$/u);
    expect(rev1.idempotencyKey).toMatch(/^adm_[0-9a-f]{64}$/u);
    expect(rev2.opportunityKey).toBe(rev1.opportunityKey);
    expect(rev2.itemId).not.toBe(rev1.itemId);
    expect(rev2.idempotencyKey).not.toBe(rev1.idempotencyKey);

    expect(
      await deriveOpportunityItemId({
        sessionId: 'sess:assistant-1',
        partitionKey: rev1.partitionKey,
        opportunityKey: rev1.opportunityKey,
        evidenceRevision: 'rev:1',
      }),
    ).toBe(rev1.itemId);

    expect(
      await deriveAdmissionIdempotencyKey({
        partitionKey: rev1.partitionKey,
        itemId: rev1.itemId,
        evidenceRevision: 'rev:1',
      }),
    ).toBe(rev1.idempotencyKey);
  });

  it('rejects malformed identifiers, empty entity lists, and invalid windows', async () => {
    await expect(deriveCanonicalOpportunityKey(makeOpportunity({ sessionId: '' }))).rejects.toThrow(RangeError);
    await expect(deriveCanonicalOpportunityKey(makeOpportunity({ partitionKey: ' padded ' }))).rejects.toThrow(
      RangeError,
    );
    await expect(deriveCanonicalOpportunityKey(makeOpportunity({ proposedOutcome: 'bad\nvalue' }))).rejects.toThrow(
      RangeError,
    );
    await expect(deriveCanonicalOpportunityKey(makeOpportunity({ entityIds: [] }))).rejects.toThrow(RangeError);
    await expect(
      deriveCanonicalOpportunityKey(makeOpportunity({ entityIds: [{ namespace: '', id: '1' }] })),
    ).rejects.toThrow(RangeError);
    await expect(deriveCanonicalOpportunityKey(makeOpportunity({ window: { start: 'not-a-date' } }))).rejects.toThrow(
      RangeError,
    );
    await expect(
      deriveCanonicalOpportunityKey(makeOpportunity({ window: { start: BASE_END, end: BASE_START } })),
    ).rejects.toThrow(RangeError);
    await expect(deriveCanonicalOpportunityKey(makeOpportunity({ window: { start: Number.NaN } }))).rejects.toThrow(
      RangeError,
    );
  });
});

describe('wakeOpportunityPolicy transient retry policy', () => {
  const NOW = Date.parse('2026-12-21T00:00:00.000Z');
  const EXPIRES = NOW + 60 * 60_000;

  it('marks only transient failures as retryable', () => {
    expect(OPPORTUNITY_RETRY_FAILURE_CLASSES).toEqual([
      'transient',
      'revoked',
      'invalid_authority',
      'permanent_schema_violation',
    ]);
    expect(isRetryableFailureClass('transient')).toBe(true);
    expect(isRetryableFailureClass('revoked')).toBe(false);
    expect(isRetryableFailureClass('invalid_authority')).toBe(false);
    expect(isRetryableFailureClass('permanent_schema_violation')).toBe(false);
  });

  it('schedules 1m, 5m, 15m backoffs with injected jitter and stops after 3 attempts', () => {
    expect(RETRY_BACKOFF_DELAYS_MS).toEqual([60_000, 300_000, 900_000]);
    expect(MAX_TRANSIENT_RETRIES).toBe(3);
    expect(DEFAULT_RETRY_JITTER_RATIO).toBe(0.2);

    const midpoint = planOpportunityRetry({
      failureClass: 'transient',
      attemptCount: 0,
      now: NOW,
      expiresAt: EXPIRES,
      jitter: () => 0.5,
    });
    expect(midpoint).toEqual({
      retry: true,
      failureClass: 'transient',
      attemptCount: 1,
      baseDelayMs: 60_000,
      jitterMs: 0,
      delayMs: 60_000,
      nextAttemptAt: NOW + 60_000,
    });

    const minJitter = planOpportunityRetry({
      failureClass: 'transient',
      attemptCount: 1,
      now: NOW,
      expiresAt: EXPIRES,
      jitter: () => 0,
    });
    expect(minJitter).toEqual({
      retry: true,
      failureClass: 'transient',
      attemptCount: 2,
      baseDelayMs: 300_000,
      jitterMs: -60_000,
      delayMs: 240_000,
      nextAttemptAt: NOW + 240_000,
    });

    const maxJitter = planOpportunityRetry({
      failureClass: 'transient',
      attemptCount: 2,
      now: NOW,
      expiresAt: EXPIRES,
      jitter: () => 1,
    });
    expect(maxJitter).toEqual({
      retry: true,
      failureClass: 'transient',
      attemptCount: 3,
      baseDelayMs: 900_000,
      jitterMs: 180_000,
      delayMs: 1_080_000,
      nextAttemptAt: NOW + 1_080_000,
    });

    const jitterSpy = vi.fn(() => 0.5);
    const exhausted = planOpportunityRetry({
      failureClass: 'transient',
      attemptCount: 3,
      now: NOW,
      expiresAt: EXPIRES,
      jitter: jitterSpy,
    });
    expect(exhausted).toEqual({
      retry: false,
      reason: 'exhausted',
      failureClass: 'transient',
      nextAttemptCount: 3,
    });
    expect(jitterSpy).not.toHaveBeenCalled();
  });

  it('never retries revoked, invalid authority, or permanent schema violation failures', () => {
    for (const failureClass of ['revoked', 'invalid_authority', 'permanent_schema_violation'] as const) {
      const jitterSpy = vi.fn(() => 0.5);
      const result = planOpportunityRetry({
        failureClass,
        attemptCount: 0,
        now: NOW,
        expiresAt: EXPIRES,
        jitter: jitterSpy,
      });
      expect(result).toEqual({
        retry: false,
        reason: 'non_retryable',
        failureClass,
        nextAttemptCount: 0,
      });
      expect(jitterSpy).not.toHaveBeenCalled();
    }
  });

  it('stops at expiry including when injected jitter pushes nextAttemptAt past expiresAt', () => {
    const alreadyExpired = planOpportunityRetry({
      failureClass: 'transient',
      attemptCount: 0,
      now: EXPIRES,
      expiresAt: EXPIRES,
      jitter: () => 0.5,
    });
    expect(alreadyExpired).toEqual({
      retry: false,
      reason: 'expired',
      failureClass: 'transient',
      nextAttemptCount: 0,
    });

    const pushedPastExpiry = planOpportunityRetry({
      failureClass: 'transient',
      attemptCount: 0,
      now: NOW,
      expiresAt: NOW + 65_000,
      jitter: () => 1, // delay becomes 72_000ms >= 65_000ms
    });
    expect(pushedPastExpiry).toEqual({
      retry: false,
      reason: 'expired',
      failureClass: 'transient',
      nextAttemptCount: 0,
    });

    const stillBeforeExpiry = planOpportunityRetry({
      failureClass: 'transient',
      attemptCount: 0,
      now: NOW,
      expiresAt: NOW + 65_000,
      jitter: () => 0, // delay becomes 48_000ms < 65_000ms
    });
    expect(stillBeforeExpiry.retry).toBe(true);
  });

  it('rejects invalid retry policy inputs and out-of-range jitter samples', () => {
    expect(() =>
      planOpportunityRetry({
        failureClass: 'transient',
        attemptCount: -1,
        now: NOW,
        expiresAt: EXPIRES,
        jitter: () => 0.5,
      }),
    ).toThrow(RangeError);
    expect(() =>
      planOpportunityRetry({
        failureClass: 'transient',
        attemptCount: 0,
        now: NOW,
        expiresAt: EXPIRES,
        jitterRatio: 1,
        jitter: () => 0.5,
      }),
    ).toThrow(RangeError);
    expect(() =>
      planOpportunityRetry({
        failureClass: 'transient',
        attemptCount: 0,
        now: NOW,
        expiresAt: EXPIRES,
        jitter: () => 1.01,
      }),
    ).toThrow(RangeError);
    expect(() =>
      planOpportunityRetry({
        failureClass: 'transient',
        attemptCount: 0,
        now: NOW,
        expiresAt: EXPIRES,
        jitter: () => -0.01,
      }),
    ).toThrow(RangeError);
    expect(() =>
      planOpportunityRetry({
        failureClass: 'transient',
        attemptCount: 0,
        now: NOW,
        expiresAt: EXPIRES,
        jitter: () => Number.NaN,
      }),
    ).toThrow(RangeError);
  });
});
