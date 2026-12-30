import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PoDb } from '@agimon-ai/po-db';
import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { describe, expect, it } from 'vitest';

import migrations, { models } from '../../../generated/migrations';
const [migration] = migrations;
import { bindWakeDeadlines, removeWakeSession } from '../../../src/services/wakeDeadlines';
import {
  DEFAULT_RETRY_JITTER_RATIO,
  MAX_TRANSIENT_RETRIES,
  RETRY_BACKOFF_DELAYS_MS,
} from '../../../src/services/wakeOpportunityPolicy';
import {
  bindWakeOpportunityStore,
  OPPORTUNITY_MAX_RETRY_ATTEMPTS,
  OPPORTUNITY_RETRY_DELAYS_MS,
  OPPORTUNITY_RETRY_JITTER_RATIO,
  OWNER_REQUESTED_DAILY_MAX,
  UNSOLICITED_COOLDOWN_MS,
  UNSOLICITED_DAILY_MAX,
  UNSOLICITED_DAILY_WINDOW_MS,
} from '../../../src/services/wakeOpportunityStore';

const OWNER = { workspaceId: 'ws-1', sessionId: 'sess-1' };
const OTHER_SESSION = { workspaceId: 'ws-1', sessionId: 'sess-2' };
const PRINCIPAL = 'user:alice';
const OTHER_PRINCIPAL = 'user:bob';

async function openStore(db: PoDb, options?: { random?: () => number }) {
  const namespace = db.namespace(migration.prefix, { ownerPackage: '@agimon-ai/po-wake' });
  await namespace.migrate(migration.migrations, models);
  return {
    namespace,
    deadlines: bindWakeDeadlines(scopedNamespace(namespace)),
    store: bindWakeOpportunityStore(scopedNamespace(namespace), options),
  };
}

describe.each([
  { name: 'sqlite', create: () => createTestPoDb() },
  { name: 'postgres', create: async () => createTestPoDb(await openPgliteConnection()) },
])('wakeOpportunityStore ($name)', ({ create }) => {
  it('registers opportunities idempotently per key and revision, and supports concurrent CAS admission', async () => {
    const db = await create();
    try {
      const { store } = await openStore(db);
      const t0 = 1_700_000_000_000;

      const first = await store.register({
        owner: OWNER,
        ownerPrincipal: PRINCIPAL,
        partitionKey: 'personal:alice',
        opportunityKey: 'opp:pr-123:review',
        evidenceRevision: 'rev-1',
        eligibleAt: t0,
        expiresAt: t0 + 60 * 60_000,
      });
      expect(first.created).toBe(true);
      expect(first.record.status).toBe('eligible');

      const dup = await store.register({
        owner: OWNER,
        ownerPrincipal: PRINCIPAL,
        partitionKey: 'personal:alice',
        opportunityKey: 'opp:pr-123:review',
        evidenceRevision: 'rev-1',
        eligibleAt: t0 + 1000,
      });
      expect(dup.created).toBe(false);
      expect(dup.record.itemId).toBe(first.record.itemId);

      const newRev = await store.register({
        owner: OWNER,
        ownerPrincipal: PRINCIPAL,
        partitionKey: 'personal:alice',
        opportunityKey: 'opp:pr-123:review',
        evidenceRevision: 'rev-2',
        eligibleAt: t0 + 2000,
      });
      expect(newRev.created).toBe(true);
      expect(newRev.record.itemId).not.toBe(first.record.itemId);

      // Concurrent CAS reservation: exactly one winner.
      const results = await Promise.all(
        [1, 2, 3, 4].map((i) =>
          store.reserve({
            owner: OWNER,
            itemId: first.record.itemId,
            evidenceRevision: 'rev-1',
            idempotencyKey: `idem-${i}`,
            now: t0 + 100,
          }),
        ),
      );
      const winners = results.filter((r) => r.status === 'reserved');
      const losers = results.filter((r) => r.status === 'already_reserved');
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(3);

      const winner = winners[0]!;
      expect.assert(winner.status === 'reserved');

      // Wrong token cannot submit or release.
      expect(
        await store.markSubmitted({
          owner: OWNER,
          itemId: first.record.itemId,
          evidenceRevision: 'rev-1',
          reservationToken: 'wrong-token',
          idempotencyKey: winner.record.idempotencyKey!,
          now: t0 + 200,
        }),
      ).toMatchObject({ status: 'conflict' });
      expect(
        await store.releaseReservation({
          owner: OWNER,
          itemId: first.record.itemId,
          reservationToken: 'wrong-token',
          now: t0 + 200,
        }),
      ).toBe(false);

      // Submit & duplicate submit idempotency.
      const submitted = await store.markSubmitted({
        owner: OWNER,
        itemId: first.record.itemId,
        evidenceRevision: 'rev-1',
        reservationToken: winner.reservationToken,
        idempotencyKey: winner.record.idempotencyKey!,
        now: t0 + 300,
      });
      expect(submitted.status).toBe('submitted');

      const dupSubmitted = await store.markSubmitted({
        owner: OWNER,
        itemId: first.record.itemId,
        evidenceRevision: 'rev-1',
        reservationToken: winner.reservationToken,
        idempotencyKey: winner.record.idempotencyKey!,
        now: t0 + 301,
      });
      expect(dupSubmitted.status).toBe('already_submitted');

      // Duplicate idempotency key on a different item is rejected.
      const keyConflict = await store.reserve({
        owner: OWNER,
        itemId: newRev.record.itemId,
        evidenceRevision: 'rev-2',
        idempotencyKey: winner.record.idempotencyKey!,
        now: t0 + 350,
      });
      expect(keyConflict.status).toBe('idempotency_conflict');

      // Acknowledge & duplicate acknowledge idempotency.
      const ack = await store.acknowledge({
        owner: OWNER,
        itemId: first.record.itemId,
        evidenceRevision: 'rev-1',
        idempotencyKey: winner.record.idempotencyKey!,
        now: t0 + 400,
      });
      expect(ack.status).toBe('acknowledged');

      const dupAck = await store.acknowledge({
        owner: OWNER,
        itemId: first.record.itemId,
        evidenceRevision: 'rev-1',
        idempotencyKey: winner.record.idempotencyKey!,
        now: t0 + 401,
      });
      expect(dupAck.status).toBe('already_acknowledged');
    } finally {
      await db.close();
    }
  }, 30_000);

  it('enforces interruption budget: active/waiting, 30m cooldown, and 3 per rolling 24h per owner+assistant', async () => {
    const db = await create();
    try {
      const { store } = await openStore(db);
      const t0 = 1_700_000_000_000;

      // Active or waiting on input -> zero interruptions.
      expect(
        await store.checkBudget({ owner: OWNER, ownerPrincipal: PRINCIPAL, now: t0, isActiveOrWaiting: true }),
      ).toEqual({ allowed: false, reason: 'active_or_waiting', recentCount: 0 });

      expect(await store.checkBudget({ owner: OWNER, ownerPrincipal: PRINCIPAL, now: t0 })).toEqual({
        allowed: true,
        recentCount: 0,
      });

      const deliverAt = async (key: string, at: number, ownerPrincipal = PRINCIPAL) => {
        const reg = await store.register({
          owner: OWNER,
          ownerPrincipal,
          partitionKey: `personal:${ownerPrincipal}`,
          opportunityKey: key,
          evidenceRevision: 'r1',
          eligibleAt: at,
        });
        const res = await store.reserve({
          owner: OWNER,
          itemId: reg.record.itemId,
          evidenceRevision: 'r1',
          idempotencyKey: `idem-${key}`,
          now: at,
        });
        expect.assert(res.status === 'reserved');
        const sub = await store.markSubmitted({
          owner: OWNER,
          itemId: reg.record.itemId,
          evidenceRevision: 'r1',
          reservationToken: res.reservationToken,
          idempotencyKey: `idem-${key}`,
          now: at,
        });
        expect(sub.status).toBe('submitted');
      };

      // #1 delivered at t0
      await deliverAt('k1', t0);
      expect(await store.checkBudget({ owner: OWNER, ownerPrincipal: PRINCIPAL, now: t0 + 1000 })).toEqual({
        allowed: false,
        reason: 'cooldown',
        recentCount: 1,
        nextEligibleAt: t0 + UNSOLICITED_COOLDOWN_MS,
      });
      // Other owner is unaffected by Alice's budget.
      expect(await store.checkBudget({ owner: OWNER, ownerPrincipal: OTHER_PRINCIPAL, now: t0 + 1000 })).toEqual({
        allowed: true,
        recentCount: 0,
      });

      // #2 delivered after 30m cooldown
      const t2 = t0 + UNSOLICITED_COOLDOWN_MS;
      expect(await store.checkBudget({ owner: OWNER, ownerPrincipal: PRINCIPAL, now: t2 })).toEqual({
        allowed: true,
        recentCount: 1,
      });
      await deliverAt('k2', t2);

      // #3 delivered after another 30m cooldown
      const t3 = t2 + UNSOLICITED_COOLDOWN_MS;
      await deliverAt('k3', t3);

      // #4 blocked by rolling 24h daily cap even after cooldown.
      const t4 = t3 + UNSOLICITED_COOLDOWN_MS;
      expect(await store.checkBudget({ owner: OWNER, ownerPrincipal: PRINCIPAL, now: t4 })).toEqual({
        allowed: false,
        reason: 'daily_cap',
        recentCount: 3,
        nextEligibleAt: t0 + UNSOLICITED_DAILY_WINDOW_MS,
      });

      // Once t0 falls out of the rolling 24h window, #4 is allowed.
      expect(
        await store.checkBudget({ owner: OWNER, ownerPrincipal: PRINCIPAL, now: t0 + UNSOLICITED_DAILY_WINDOW_MS }),
      ).toEqual({
        allowed: true,
        recentCount: 2,
      });
    } finally {
      await db.close();
    }
  }, 30_000);

  it('atomically enforces interruption budget for concurrent distinct unsolicited reservations only', async () => {
    const db = await create();
    try {
      const { store } = await openStore(db);
      const t0 = 1_700_000_000_000;

      const registerOpp = (key: string, ownerPrincipal = PRINCIPAL) =>
        store.register({
          owner: OWNER,
          ownerPrincipal,
          partitionKey: `personal:${ownerPrincipal}`,
          opportunityKey: key,
          evidenceRevision: 'r1',
          eligibleAt: t0,
        });

      const items = await Promise.all([
        registerOpp('unsol-1'),
        registerOpp('unsol-2'),
        registerOpp('unsol-3'),
        registerOpp('unsol-4'),
      ]);

      // Active or waiting blocks reservation immediately.
      expect(
        await store.reserve({
          owner: OWNER,
          itemId: items[0]!.record.itemId,
          evidenceRevision: 'r1',
          idempotencyKey: 'idem-active',
          now: t0,
          budget: { isActiveOrWaiting: true },
        }),
      ).toMatchObject({ status: 'budget_exceeded', reason: 'active_or_waiting', recentCount: 0 });

      // Concurrent reservations for 4 distinct unsolicited opportunities: exactly 1 winner.
      const race = await Promise.all(
        items.map((reg, i) =>
          store.reserve({
            owner: OWNER,
            itemId: reg.record.itemId,
            evidenceRevision: 'r1',
            idempotencyKey: `idem-unsol-${i}`,
            now: t0,
            budget: {},
          }),
        ),
      );
      const winners = race.filter((r) => r.status === 'reserved');
      const blocked = race.filter((r) => r.status === 'budget_exceeded');
      expect(winners).toHaveLength(1);
      expect(blocked).toHaveLength(3);
      for (const b of blocked) {
        expect.assert(b.status === 'budget_exceeded');
        expect(b.reason).toBe('cooldown');
        expect(b.recentCount).toBe(1);
        expect(b.retryAfterAt).toBe(t0 + UNSOLICITED_COOLDOWN_MS);
      }

      // Non-budgeted (solicited) reservation is not blocked by unsolicited budget.
      const solicited = await registerOpp('solicited-1');
      const solicitedRes = await store.reserve({
        owner: OWNER,
        itemId: solicited.record.itemId,
        evidenceRevision: 'r1',
        idempotencyKey: 'idem-solicited',
        now: t0 + 100,
      });
      expect.assert(solicitedRes.status === 'reserved');
      await store.releaseReservation({
        owner: OWNER,
        itemId: solicited.record.itemId,
        reservationToken: solicitedRes.reservationToken,
        now: t0 + 150,
      });

      // Other owner is unaffected.
      const bob = await registerOpp('unsol-bob', OTHER_PRINCIPAL);
      expect(
        await store.reserve({
          owner: OWNER,
          itemId: bob.record.itemId,
          evidenceRevision: 'r1',
          idempotencyKey: 'idem-bob',
          now: t0 + 100,
          budget: {},
        }),
      ).toMatchObject({ status: 'reserved' });

      // Releasing the winning reservation frees the slot immediately.
      const winner = winners[0]!;
      expect.assert(winner.status === 'reserved');
      expect(
        await store.releaseReservation({
          owner: OWNER,
          itemId: winner.record.itemId,
          reservationToken: winner.reservationToken,
          now: t0 + 200,
        }),
      ).toBe(true);
      const retryItem = items.find((i) => i.record.itemId === winner.record.itemId)!;
      const reacquired = await store.reserve({
        owner: OWNER,
        itemId: retryItem.record.itemId,
        evidenceRevision: 'r1',
        idempotencyKey: 'idem-reacquired',
        now: t0 + 201,
        budget: {},
      });
      expect.assert(reacquired.status === 'reserved');
      await store.releaseReservation({
        owner: OWNER,
        itemId: retryItem.record.itemId,
        reservationToken: reacquired.reservationToken,
        now: t0 + 202,
      });

      // Daily cap enforced atomically once 3 items are submitted.
      const submitAt = async (key: string, at: number) => {
        const reg = await registerOpp(key);
        const res = await store.reserve({
          owner: OWNER,
          itemId: reg.record.itemId,
          evidenceRevision: 'r1',
          idempotencyKey: `idem-${key}`,
          now: at,
          budget: {},
        });
        expect.assert(res.status === 'reserved');
        const sub = await store.markSubmitted({
          owner: OWNER,
          itemId: reg.record.itemId,
          evidenceRevision: 'r1',
          reservationToken: res.reservationToken,
          idempotencyKey: `idem-${key}`,
          now: at,
        });
        expect(sub.status).toBe('submitted');
      };
      const t1 = t0 + UNSOLICITED_COOLDOWN_MS;
      await submitAt('cap-1', t1);
      await submitAt('cap-2', t1 + UNSOLICITED_COOLDOWN_MS);
      await submitAt('cap-3', t1 + 2 * UNSOLICITED_COOLDOWN_MS);
      const cap4 = await registerOpp('cap-4');
      expect(
        await store.reserve({
          owner: OWNER,
          itemId: cap4.record.itemId,
          evidenceRevision: 'r1',
          idempotencyKey: 'idem-cap-4',
          now: t1 + 3 * UNSOLICITED_COOLDOWN_MS,
          budget: {},
        }),
      ).toMatchObject({
        status: 'budget_exceeded',
        reason: 'daily_cap',
        recentCount: 3,
        retryAfterAt: t1 + UNSOLICITED_DAILY_WINDOW_MS,
      });
    } finally {
      await db.close();
    }
  }, 30_000);

  it('counts owner-requested work apart from unasked actions, with its own daily limit and no cooldown', async () => {
    const db = await create();
    try {
      const { store } = await openStore(db);
      const t0 = 1_700_000_000_000;
      const reserve = async (key: string, now: number, ownerRequested: boolean) => {
        const { record } = await store.register({
          owner: OWNER,
          ownerPrincipal: PRINCIPAL,
          partitionKey: 'personal:alice',
          opportunityKey: key,
          evidenceRevision: 'r1',
          eligibleAt: now,
        });
        return store.reserve({
          owner: OWNER,
          itemId: record.itemId,
          evidenceRevision: 'r1',
          idempotencyKey: `idem-${key}`,
          now,
          budget: { ownerRequested },
        });
      };
      const submit = async (key: string, now: number, ownerRequested: boolean) => {
        const reserved = await reserve(key, now, ownerRequested);
        expect.assert(reserved.status === 'reserved');
        const submitted = await store.markSubmitted({
          owner: OWNER,
          itemId: reserved.record.itemId,
          evidenceRevision: 'r1',
          reservationToken: reserved.reservationToken,
          idempotencyKey: `idem-${key}`,
          now,
        });
        expect(submitted.status).toBe('submitted');
      };

      // Unasked actions use up their own limit first.
      for (let i = 0; i < UNSOLICITED_DAILY_MAX; i += 1) {
        await submit(`unasked-${i}`, t0 + i * UNSOLICITED_COOLDOWN_MS, false);
      }
      const start = t0 + UNSOLICITED_DAILY_MAX * UNSOLICITED_COOLDOWN_MS;
      expect(await reserve('unasked-over', start, false)).toMatchObject({ reason: 'daily_cap' });

      // The owner's requests still go through, back to back, up to their own limit.
      for (let i = 0; i < OWNER_REQUESTED_DAILY_MAX; i += 1) await submit(`asked-${i}`, start + i, true);
      const end = start + OWNER_REQUESTED_DAILY_MAX;
      expect(await reserve('asked-over', end, true)).toMatchObject({
        status: 'budget_exceeded',
        reason: 'daily_cap',
        recentCount: OWNER_REQUESTED_DAILY_MAX,
        retryAfterAt: start + UNSOLICITED_DAILY_WINDOW_MS,
      });

      // Recent owner requests neither count as unasked actions nor start their cooldown.
      const nextDay = t0 + UNSOLICITED_DAILY_WINDOW_MS;
      const budget = { owner: OWNER, ownerPrincipal: PRINCIPAL, now: nextDay };
      expect(await store.checkBudget(budget)).toEqual({ allowed: true, recentCount: UNSOLICITED_DAILY_MAX - 1 });
      expect(await store.checkBudget({ ...budget, ownerRequested: true })).toMatchObject({
        allowed: false,
        reason: 'daily_cap',
      });
    } finally {
      await db.close();
    }
  }, 30_000);
  it('enforces owner-bound dispositions, revision checks, idempotency replays, and snooze expiry', async () => {
    const db = await create();
    try {
      const { store } = await openStore(db);
      const t0 = 1_700_000_000_000;

      const reg = await store.register({
        owner: OWNER,
        ownerPrincipal: PRINCIPAL,
        partitionKey: 'personal:alice',
        opportunityKey: 'opp:calendar:conflict',
        evidenceRevision: 'rev-1',
        eligibleAt: t0,
      });

      // Cross-owner caller rejected.
      expect(
        await store.dismiss({
          owner: OWNER,
          ownerPrincipal: OTHER_PRINCIPAL,
          itemId: reg.record.itemId,
          expectedRevision: 'rev-1',
          requestId: 'req-cross',
          now: t0,
        }),
      ).toEqual({ status: 'forbidden_owner' });

      // Stale revision rejected.
      expect(
        await store.dismiss({
          owner: OWNER,
          ownerPrincipal: PRINCIPAL,
          itemId: reg.record.itemId,
          expectedRevision: 'rev-0',
          requestId: 'req-stale',
          now: t0,
        }),
      ).toEqual({ status: 'stale_revision' });

      // Invalid snooze until rejected.
      expect(
        await store.snooze({
          owner: OWNER,
          ownerPrincipal: PRINCIPAL,
          itemId: reg.record.itemId,
          expectedRevision: 'rev-1',
          until: t0,
          requestId: 'req-bad-until',
          now: t0,
        }),
      ).toEqual({ status: 'invalid_until' });

      // Valid snooze.
      const snoozeUntil = t0 + 15 * 60_000;
      const snoozed = await store.snooze({
        owner: OWNER,
        ownerPrincipal: PRINCIPAL,
        itemId: reg.record.itemId,
        expectedRevision: 'rev-1',
        until: snoozeUntil,
        requestId: 'req-snooze-1',
        now: t0,
      });
      expect(snoozed.status).toBe('applied');

      // Exact idempotency replay returns replayed.
      const replayed = await store.snooze({
        owner: OWNER,
        ownerPrincipal: PRINCIPAL,
        itemId: reg.record.itemId,
        expectedRevision: 'rev-1',
        until: snoozeUntil,
        requestId: 'req-snooze-1',
        now: t0 + 50,
      });
      expect(replayed.status).toBe('replayed');

      // Conflicting replay (different until or action or owner) is rejected.
      expect(
        await store.snooze({
          owner: OWNER,
          ownerPrincipal: PRINCIPAL,
          itemId: reg.record.itemId,
          expectedRevision: 'rev-1',
          until: snoozeUntil + 1000,
          requestId: 'req-snooze-1',
          now: t0 + 50,
        }),
      ).toEqual({ status: 'idempotency_conflict' });
      expect(
        await store.dismiss({
          owner: OWNER,
          ownerPrincipal: PRINCIPAL,
          itemId: reg.record.itemId,
          expectedRevision: 'rev-1',
          requestId: 'req-snooze-1',
          now: t0 + 50,
        }),
      ).toEqual({ status: 'idempotency_conflict' });

      // Cross-owner replay with Alice requestId on Alice item returns forbidden_owner (no replay disclosure).
      expect(
        await store.snooze({
          owner: OWNER,
          ownerPrincipal: OTHER_PRINCIPAL,
          itemId: reg.record.itemId,
          expectedRevision: 'rev-1',
          until: snoozeUntil,
          requestId: 'req-snooze-1',
          now: t0 + 60,
        }),
      ).toEqual({ status: 'forbidden_owner' });
      expect(
        await store.dismiss({
          owner: OWNER,
          ownerPrincipal: OTHER_PRINCIPAL,
          itemId: reg.record.itemId,
          expectedRevision: 'rev-1',
          requestId: 'req-snooze-1',
          now: t0 + 60,
        }),
      ).toEqual({ status: 'forbidden_owner' });
      // Non-existent item with existing requestId returns not_found (no replay disclosure).
      expect(
        await store.dismiss({
          owner: OWNER,
          ownerPrincipal: OTHER_PRINCIPAL,
          itemId: 'missing-item',
          expectedRevision: 'rev-1',
          requestId: 'req-snooze-1',
          now: t0 + 60,
        }),
      ).toEqual({ status: 'not_found' });
      // Reserve blocked while snoozed.
      expect(
        await store.reserve({
          owner: OWNER,
          itemId: reg.record.itemId,
          evidenceRevision: 'rev-1',
          idempotencyKey: 'idem-snooze-blocked',
          now: t0 + 1000,
        }),
      ).toMatchObject({ status: 'snoozed', retryAfterAt: snoozeUntil });

      // After snooze expiry, re-evaluation/reservation is allowed (still eligible, not auto-delivered).
      const afterExpiry = await store.reserve({
        owner: OWNER,
        itemId: reg.record.itemId,
        evidenceRevision: 'rev-1',
        idempotencyKey: 'idem-after-snooze',
        now: snoozeUntil,
      });
      expect(afterExpiry.status).toBe('reserved');
      expect.assert(afterExpiry.status === 'reserved');
      await store.releaseReservation({
        owner: OWNER,
        itemId: reg.record.itemId,
        reservationToken: afterExpiry.reservationToken,
        now: snoozeUntil + 10,
      });

      // Dismiss blocks reserve permanently for that revision.
      const dismissed = await store.dismiss({
        owner: OWNER,
        ownerPrincipal: PRINCIPAL,
        itemId: reg.record.itemId,
        expectedRevision: 'rev-1',
        requestId: 'req-dismiss-1',
        now: snoozeUntil + 20,
      });
      expect(dismissed.status).toBe('applied');
      expect(
        await store.reserve({
          owner: OWNER,
          itemId: reg.record.itemId,
          evidenceRevision: 'rev-1',
          idempotencyKey: 'idem-after-dismiss',
          now: snoozeUntil + 30,
        }),
      ).toMatchObject({ status: 'dismissed' });
    } finally {
      await db.close();
    }
  }, 30_000);

  it('applies bounded transient retries (1m, 5m, 15m), stops at expiry, and never retries permanent failures', async () => {
    const db = await create();
    try {
      expect(OPPORTUNITY_RETRY_DELAYS_MS).toBe(RETRY_BACKOFF_DELAYS_MS);
      expect(OPPORTUNITY_MAX_RETRY_ATTEMPTS).toBe(MAX_TRANSIENT_RETRIES);
      expect(OPPORTUNITY_RETRY_JITTER_RATIO).toBe(DEFAULT_RETRY_JITTER_RATIO);

      // WakeOpportunityPolicy uses symmetric jitter where 0.5 yields the exact base backoff.
      const { store } = await openStore(db, { random: () => 0.5 });
      const t0 = 1_700_000_000_000;

      const r1 = await store.recordRetryFailure({
        owner: OWNER,
        itemId: 'item-1',
        evidenceRevision: 'rev-1',
        failureClass: 'transient',
        now: t0,
      });
      expect(r1.status).toBe('scheduled');
      expect(r1.retry.attemptCount).toBe(1);
      expect(r1.retry.nextAttemptAt).toBe(t0 + OPPORTUNITY_RETRY_DELAYS_MS[0]);

      const r2 = await store.recordRetryFailure({
        owner: OWNER,
        itemId: 'item-1',
        evidenceRevision: 'rev-1',
        failureClass: 'transient',
        now: t0 + OPPORTUNITY_RETRY_DELAYS_MS[0],
      });
      expect(r2.status).toBe('scheduled');
      expect(r2.retry.attemptCount).toBe(2);
      expect(r2.retry.nextAttemptAt).toBe(t0 + OPPORTUNITY_RETRY_DELAYS_MS[0] + OPPORTUNITY_RETRY_DELAYS_MS[1]);

      const r3 = await store.recordRetryFailure({
        owner: OWNER,
        itemId: 'item-1',
        evidenceRevision: 'rev-1',
        failureClass: 'transient',
        now: r2.retry.nextAttemptAt!,
      });
      expect(r3.status).toBe('scheduled');
      expect(r3.retry.attemptCount).toBe(3);
      expect(r3.retry.nextAttemptAt).toBe(r2.retry.nextAttemptAt! + OPPORTUNITY_RETRY_DELAYS_MS[2]);

      expect(await store.dueRetries(r3.retry.nextAttemptAt! - 1)).toEqual([]);
      expect(await store.dueRetries(r3.retry.nextAttemptAt!)).toHaveLength(1);

      const r4 = await store.recordRetryFailure({
        owner: OWNER,
        itemId: 'item-1',
        evidenceRevision: 'rev-1',
        failureClass: 'transient',
        now: r3.retry.nextAttemptAt!,
      });
      expect(r4.status).toBe('exhausted');
      expect(r4.retry.nextAttemptAt).toBeNull();
      expect(await store.dueRetries(r3.retry.nextAttemptAt! + 999_999)).toEqual([]);

      // Stops at expiry.
      const exp = await store.recordRetryFailure({
        owner: OWNER,
        itemId: 'item-exp',
        evidenceRevision: 'rev-1',
        failureClass: 'transient',
        now: t0,
        expiresAt: t0 + 30_000,
      });
      expect(exp.status).toBe('expired');
      expect(exp.retry.nextAttemptAt).toBeNull();

      // Permanent failure classes never retry.
      for (const failureClass of ['revoked', 'invalid_authority', 'schema_violation'] as const) {
        const res = await store.recordRetryFailure({
          owner: OWNER,
          itemId: `item-${failureClass}`,
          evidenceRevision: 'rev-1',
          failureClass,
          now: t0,
        });
        expect(res.status).toBe('non_retryable');
        expect(res.retry.nextAttemptAt).toBeNull();
      }

      // Explicit expired failure class is terminal without retrying.
      const expClass = await store.recordRetryFailure({
        owner: OWNER,
        itemId: 'item-expired-class',
        evidenceRevision: 'rev-1',
        failureClass: 'expired',
        now: t0,
      });
      expect(expClass.status).toBe('expired');
      expect(expClass.retry.nextAttemptAt).toBeNull();

      // Symmetric jitter matches wakeOpportunityPolicy (0 -> -ratio, 1 -> +ratio).
      const { store: minJitterStore } = await openStore(db, { random: () => 0 });
      const minRetry = await minJitterStore.recordRetryFailure({
        owner: OWNER,
        itemId: 'item-jitter-min',
        evidenceRevision: 'rev-1',
        failureClass: 'transient',
        now: t0,
      });
      const expectedMinDelay = Math.round(RETRY_BACKOFF_DELAYS_MS[0] * (1 - DEFAULT_RETRY_JITTER_RATIO));
      expect(minRetry.status).toBe('scheduled');
      expect(minRetry.retry.nextAttemptAt).toBe(t0 + expectedMinDelay);

      const { store: maxJitterStore } = await openStore(db, { random: () => 1 });
      const maxRetry = await maxJitterStore.recordRetryFailure({
        owner: OWNER,
        itemId: 'item-jitter-max',
        evidenceRevision: 'rev-1',
        failureClass: 'transient',
        now: t0,
      });
      const expectedMaxDelay = Math.round(RETRY_BACKOFF_DELAYS_MS[0] * (1 + DEFAULT_RETRY_JITTER_RATIO));
      expect(maxRetry.status).toBe('scheduled');
      expect(maxRetry.retry.nextAttemptAt).toBe(t0 + expectedMaxDelay);
    } finally {
      await db.close();
    }
  }, 30_000);

  it('recovers expired reservations, marks overdue items expired, surfaces pending acknowledgements, and purges session data transactionally', async () => {
    const db = await create();
    try {
      const { deadlines, store } = await openStore(db);
      const t0 = 1_700_000_000_000;

      const staleReserved = await store.register({
        owner: OWNER,
        ownerPrincipal: PRINCIPAL,
        partitionKey: 'personal:alice',
        opportunityKey: 'opp:stale-res',
        evidenceRevision: 'rev-1',
        eligibleAt: t0,
      });
      const rStale = await store.reserve({
        owner: OWNER,
        itemId: staleReserved.record.itemId,
        evidenceRevision: 'rev-1',
        idempotencyKey: 'idem-stale',
        now: t0,
        ttlMs: 1000,
      });
      expect(rStale.status).toBe('reserved');

      const overdue = await store.register({
        owner: OWNER,
        ownerPrincipal: PRINCIPAL,
        partitionKey: 'personal:alice',
        opportunityKey: 'opp:overdue',
        evidenceRevision: 'rev-1',
        eligibleAt: t0,
        expiresAt: t0 + 500,
      });

      const pendingAck = await store.register({
        owner: OWNER,
        ownerPrincipal: PRINCIPAL,
        partitionKey: 'personal:alice',
        opportunityKey: 'opp:pending-ack',
        evidenceRevision: 'rev-1',
        eligibleAt: t0,
      });
      const rPending = await store.reserve({
        owner: OWNER,
        itemId: pendingAck.record.itemId,
        evidenceRevision: 'rev-1',
        idempotencyKey: 'idem-pending',
        now: t0,
      });
      expect.assert(rPending.status === 'reserved');
      await store.markSubmitted({
        owner: OWNER,
        itemId: pendingAck.record.itemId,
        evidenceRevision: 'rev-1',
        reservationToken: rPending.reservationToken,
        idempotencyKey: 'idem-pending',
        now: t0 + 100,
      });

      // Recovery at t0 + 2000.
      const recovered = await store.recover(OWNER, t0 + 2000);
      expect(recovered.markedExpired).toBe(1);
      expect(recovered.releasedToEligible).toBe(1);
      expect(recovered.pendingAcknowledgements.map((r) => r.itemId)).toEqual([pendingAck.record.itemId]);

      expect((await store.get(OWNER, staleReserved.record.itemId))?.status).toBe('eligible');
      expect((await store.get(OWNER, staleReserved.record.itemId))?.idempotencyKey).toBeNull();
      expect((await store.get(OWNER, overdue.record.itemId))?.status).toBe('expired');

      // Seed disposition, retry, deadline, and another session's data to verify purge isolation.
      await store.dismiss({
        owner: OWNER,
        ownerPrincipal: PRINCIPAL,
        itemId: staleReserved.record.itemId,
        expectedRevision: 'rev-1',
        requestId: 'req-purge',
        now: t0 + 2000,
      });
      await store.recordRetryFailure({
        owner: OWNER,
        itemId: staleReserved.record.itemId,
        evidenceRevision: 'rev-1',
        failureClass: 'transient',
        now: t0 + 2000,
      });
      await deadlines.schedule(OWNER, 'reminder', t0 + 3000);

      const otherReg = await store.register({
        owner: OTHER_SESSION,
        ownerPrincipal: OTHER_PRINCIPAL,
        partitionKey: 'personal:bob',
        opportunityKey: 'opp:other-sess',
        evidenceRevision: 'rev-1',
        eligibleAt: t0,
      });
      await deadlines.schedule(OTHER_SESSION, 'reminder', t0 + 3000);

      await scopedNamespace(db.namespace(migration.prefix, migration)).transaction(async (tx) => {
        await removeWakeSession(OWNER.sessionId, tx);
        // Replay is idempotent.
        await removeWakeSession(OWNER.sessionId, tx);
      });

      expect(await store.list(OWNER)).toEqual([]);
      expect(await store.dispositions(OWNER, staleReserved.record.itemId)).toEqual([]);
      expect(await store.getRetry(OWNER, staleReserved.record.itemId, 'rev-1')).toBeUndefined();
      expect(await deadlines.list(OWNER)).toEqual([]);

      // Other session data untouched.
      expect((await store.list(OTHER_SESSION)).map((r) => r.itemId)).toEqual([otherReg.record.itemId]);
      expect(await deadlines.list(OTHER_SESSION)).toHaveLength(1);
    } finally {
      await db.close();
    }
  }, 30_000);
});

it('reopens the SQLite baseline without losing existing deadlines or settings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'po-wake-reopened-'));
  const file = join(dir, 'po.sqlite');
  try {
    const original = await createTestPoDb(file);
    await openStore(original);
    await original.database.run(
      `INSERT INTO ${migration.prefix}_deadlines (workspace_id, session_id, slot, at, request_id) VALUES ('ws-1', 'sess-1', 'reminder', 1234, 'wake-keep')`,
    );
    await original.database.run(
      `INSERT INTO ${migration.prefix}_settings (key, value) VALUES ('planner', ?)`,
      JSON.stringify({ thinkingLevel: 'low' }),
    );
    await original.close();

    const reopened = await createTestPoDb(file);
    const { deadlines, store } = await openStore(reopened);
    expect(await deadlines.list(OWNER)).toEqual([
      {
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
        slot: 'reminder',
        at: 1234,
        requestId: 'wake-keep',
        prompt: null,
        origin: null,
        profile: null,
      },
    ]);
    expect(await deadlines.planner()).toEqual({ thinkingLevel: 'low' });
    const reg = await store.register({
      owner: OWNER,
      ownerPrincipal: PRINCIPAL,
      partitionKey: 'personal:alice',
      opportunityKey: 'opp:after-reopened',
      evidenceRevision: 'rev-1',
      eligibleAt: 5000,
    });
    expect(reg.created).toBe(true);
    await reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
