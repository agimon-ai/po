import type { ScopedPoDbNamespace, ScopedPoDbTransaction as DbConn } from '@agimon-ai/po-db';
import { and, desc, eq, gt, inArray, lte, ne, or, sql } from 'drizzle-orm';
import { Struct } from 'effect';

import {
  buildWakeOpportunityCard,
  decodeOpportunityEvidencePreview,
  deriveOpportunityItemRevision,
  type WakeOpportunityDispositionSummary,
} from '../../schemas/wakeOpportunity';
import { storage } from '../wakeDeadlines/storage';
import type { WakeOwner } from '../wakeDeadlines/type';
import {
  DEFAULT_RETRY_JITTER_RATIO,
  MAX_TRANSIENT_RETRIES,
  RETRY_BACKOFF_DELAYS_MS,
  planOpportunityRetry,
  type OpportunityRetryFailureClass,
} from '../wakeOpportunityPolicy';
import type {
  AcknowledgeOpportunityInput,
  AcknowledgeOpportunityResult,
  CheckInterruptionBudgetInput,
  DismissOpportunityInput,
  DispositionResult,
  ExpireOpportunityInput,
  InspectOpportunityEvidenceInput,
  InspectOpportunityEvidenceResult,
  InterruptionBudgetResult,
  MarkSubmittedInput,
  MarkSubmittedResult,
  OpportunityDispositionAction,
  OpportunityFailureClass,
  OpportunityStatus,
  ProjectOpportunityCardInput,
  ProjectOpportunityCardResult,
  RecordRetryFailureInput,
  RecordRetryFailureResult,
  RecoverOpportunitiesResult,
  RegisterOpportunityInput,
  RegisterOpportunityResult,
  ReleaseReservationInput,
  ReserveBudgetCheck,
  ReserveOpportunityInput,
  ReserveOpportunityResult,
  SnoozeOpportunityInput,
  WakeDispositionRecord,
  WakeOpportunityRecord,
  WakeOpportunityStore,
  WakeOpportunityStoreOptions,
  WakeRetryRecord,
} from './type';

/** Bounded transient retry delays: 1m, 5m, 15m (re-exported from wakeOpportunityPolicy). */
export const OPPORTUNITY_RETRY_DELAYS_MS = RETRY_BACKOFF_DELAYS_MS;
export const OPPORTUNITY_MAX_RETRY_ATTEMPTS = MAX_TRANSIENT_RETRIES;
export const OPPORTUNITY_RETRY_JITTER_RATIO = DEFAULT_RETRY_JITTER_RATIO;

/** Interruption budget defaults for unsolicited intelligence initiatives (separate from 15m ROUTINE_QUIET_MS). */
export const UNSOLICITED_COOLDOWN_MS = 30 * 60 * 1000;
export const UNSOLICITED_DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const UNSOLICITED_DAILY_MAX = 3;
/** Work the owner asked for has its own daily limit and no cooldown, so neither kind uses up the other's budget. */
export const OWNER_REQUESTED_DAILY_MAX = 20;

/** Default reservation lease before crash recovery releases an unsubmitted reservation. */
export const DEFAULT_RESERVATION_TTL_MS = 2 * 60 * 1000;

type Tables = ReturnType<typeof storage>['tables'];
function scope(t: Tables['opportunities'] | Tables['dispositions'] | Tables['retries'], owner: WakeOwner) {
  return and(eq(t.workspaceId, owner.workspaceId), eq(t.sessionId, owner.sessionId));
}
function item(t: Tables['opportunities'] | Tables['dispositions'] | Tables['retries'], owner: WakeOwner, id: string) {
  return and(scope(t, owner), eq(t.itemId, id));
}
function retryKey(t: Tables['retries'], owner: WakeOwner, id: string, revision: string) {
  return and(item(t, owner, id), eq(t.evidenceRevision, revision));
}
const expiredFields = (now: number) => ({
  status: 'expired' as const,
  expiredAt: now,
  reservationToken: null,
  reservationExpiresAt: null,
  updatedAt: now,
});
const releasedFields = (now: number) => ({
  status: 'eligible' as const,
  idempotencyKey: null,
  reservationToken: null,
  reservationExpiresAt: null,
  updatedAt: now,
});

/**
 * Serializes budgeted reservations per workspace+session scope before the first read on Postgres.
 * Under SERIALIZABLE a waiting lock statement pins the snapshot from before the previous writer
 * committed, so switch to READ COMMITTED first (matching po-db's lockRegistry pattern); the
 * transaction-scoped advisory lock then serializes distinct-row budget checks without write skew
 * or serialization-retry exhaustion.
 */
async function lockBudgetScope(tx: DbConn, owner: WakeOwner): Promise<void> {
  await storage(tx).variant({
    default: async () => {},
    postgres: async ({ write }) => {
      await write(sql`SET TRANSACTION ISOLATION LEVEL READ COMMITTED`);
      await write(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['po_wake_budget', owner.workspaceId, owner.sessionId])},0))`,
      );
    },
  });
}
function mapOpportunity(row: Tables['opportunities']['$inferSelect']): WakeOpportunityRecord {
  return Struct.omit(row, ['ownerRequested']);
}

function toPolicyFailureClass(failureClass: Exclude<OpportunityFailureClass, 'expired'>): OpportunityRetryFailureClass {
  return failureClass === 'schema_violation' ? 'permanent_schema_violation' : failureClass;
}

async function readOpportunity(
  conn: DbConn,
  owner: WakeOwner,
  itemId: string,
): Promise<WakeOpportunityRecord | undefined> {
  const {
    db,
    tables: { opportunities: t },
  } = storage(conn);
  const [row] = await db
    .select()
    .from(t)
    .where(item(t, owner, itemId));

  return row ? mapOpportunity(row) : undefined;
}

async function readOpportunityByKey(
  conn: DbConn,
  owner: WakeOwner,
  opportunityKey: string,
  evidenceRevision: string,
): Promise<WakeOpportunityRecord | undefined> {
  const {
    db,
    tables: { opportunities: t },
  } = storage(conn);
  const [row] = await db
    .select()
    .from(t)
    .where(and(scope(t, owner), eq(t.opportunityKey, opportunityKey), eq(t.evidenceRevision, evidenceRevision)));

  return row ? mapOpportunity(row) : undefined;
}

async function readDispositionByRequestId(
  conn: DbConn,
  owner: WakeOwner,
  requestId: string,
): Promise<WakeDispositionRecord | undefined> {
  const {
    db,
    tables: { dispositions: t },
  } = storage(conn);
  const [row] = await db
    .select()
    .from(t)
    .where(and(scope(t, owner), eq(t.requestId, requestId)));

  return row;
}

async function readRetry(
  conn: DbConn,
  owner: WakeOwner,
  itemId: string,
  evidenceRevision: string,
): Promise<WakeRetryRecord | undefined> {
  const {
    db,
    tables: { retries: t },
  } = storage(conn);
  const [row] = await db
    .select()
    .from(t)
    .where(retryKey(t, owner, itemId, evidenceRevision));

  return row;
}

async function activeDispositionFor(
  conn: DbConn,
  owner: WakeOwner,
  itemId: string,
  evidenceRevision: string,
  now: number,
): Promise<{ action: 'dismiss' } | { action: 'snooze'; untilAt: number } | undefined> {
  const {
    db,
    tables: { dispositions: t },
  } = storage(conn);
  const rows = await db
    .select()
    .from(t)
    .where(and(item(t, owner, itemId), eq(t.expectedRevision, evidenceRevision)))
    .orderBy(desc(t.createdAt));

  let latestSnoozeUntil: number | null = null;
  for (const raw of rows) {
    const row = raw;
    if (row.action === 'dismiss') return { action: 'dismiss' };
    if (row.action === 'snooze' && row.untilAt !== null && row.untilAt > now) {
      if (latestSnoozeUntil === null || row.untilAt > latestSnoozeUntil) {
        latestSnoozeUntil = row.untilAt;
      }
    }
  }
  return latestSnoozeUntil !== null ? { action: 'snooze', untilAt: latestSnoozeUntil } : undefined;
}

function reserveConflictFor(record: WakeOpportunityRecord): ReserveOpportunityResult {
  if (record.status === 'acknowledged') return { status: 'already_acknowledged', record };
  if (record.status === 'submitted') return { status: 'already_submitted', record };
  if (record.status === 'expired') return { status: 'expired', record };
  return { status: 'already_reserved', record };
}

async function evaluateInterruptionBudget(
  conn: DbConn,
  owner: WakeOwner,
  ownerPrincipal: string,
  budget: ReserveBudgetCheck & { readonly now: number },
  options: { readonly includeActiveReservations: boolean; readonly excludeItemId?: string },
): Promise<InterruptionBudgetResult> {
  if (budget.isActiveOrWaiting) {
    return { allowed: false, reason: 'active_or_waiting', recentCount: 0 };
  }
  const ownerRequested = budget.ownerRequested ? 1 : 0;
  const cooldownMs = budget.cooldownMs ?? (ownerRequested ? 0 : UNSOLICITED_COOLDOWN_MS);
  const dailyWindowMs = budget.dailyWindowMs ?? UNSOLICITED_DAILY_WINDOW_MS;
  const dailyMax = budget.dailyMax ?? (ownerRequested ? OWNER_REQUESTED_DAILY_MAX : UNSOLICITED_DAILY_MAX);
  const windowStart = budget.now - dailyWindowMs;

  const {
    db,
    tables: { opportunities: t },
  } = storage(conn);
  const delivered = and(inArray(t.status, ['submitted', 'acknowledged']), gt(t.submittedAt, windowStart));
  const reserved = and(eq(t.status, 'reserved'), gt(t.reservationExpiresAt, budget.now), gt(t.reservedAt, windowStart));
  const rows = await db
    .select({ status: t.status, submitted: t.submittedAt, reserved: t.reservedAt })
    .from(t)
    .where(
      and(
        scope(t, owner),
        eq(t.ownerPrincipal, ownerPrincipal),
        eq(t.ownerRequested, ownerRequested),
        options.includeActiveReservations
          ? and(ne(t.itemId, options.excludeItemId ?? ''), or(delivered, reserved))
          : delivered,
      ),
    );
  const timestamps = rows
    .map((row) => Number(row.status === 'reserved' ? row.reserved : row.submitted))
    .sort((a, b) => b - a);

  const latest = timestamps[0];
  if (latest !== undefined && budget.now - latest < cooldownMs) {
    return {
      allowed: false,
      reason: 'cooldown',
      recentCount: timestamps.length,
      nextEligibleAt: latest + cooldownMs,
    };
  }
  if (timestamps.length >= dailyMax) {
    const oldestBlocking = timestamps[dailyMax - 1]!;
    return {
      allowed: false,
      reason: 'daily_cap',
      recentCount: timestamps.length,
      nextEligibleAt: oldestBlocking + dailyWindowMs,
    };
  }
  return { allowed: true, recentCount: timestamps.length };
}

export function bindWakeOpportunityStore(
  database: ScopedPoDbNamespace,
  options: WakeOpportunityStoreOptions = {},
): WakeOpportunityStore {
  const {
    db,
    tables: { opportunities: o, dispositions: d, retries: r },
  } = storage(database);
  const active = inArray(o.status, ['eligible', 'reserved']);
  const random = options.random ?? Math.random;
  const jitterRatio = options.jitterRatio ?? OPPORTUNITY_RETRY_JITTER_RATIO;

  const applyDisposition = async (
    owner: WakeOwner,
    ownerPrincipal: string,
    itemId: string,
    expectedRevision: string,
    requestId: string,
    action: OpportunityDispositionAction,
    untilAt: number | null,
    now: number,
  ): Promise<DispositionResult> => {
    if (action === 'snooze' && (untilAt === null || !Number.isFinite(untilAt) || untilAt <= now)) {
      return { status: 'invalid_until' };
    }
    return database.transaction(async (tx) => {
      const opportunity = await readOpportunity(tx, owner, itemId);
      if (!opportunity) return { status: 'not_found' };
      if (opportunity.ownerPrincipal !== ownerPrincipal) return { status: 'forbidden_owner' };

      const existing = await readDispositionByRequestId(tx, owner, requestId);
      if (existing) {
        const same =
          existing.action === action &&
          existing.itemId === itemId &&
          existing.expectedRevision === expectedRevision &&
          existing.ownerPrincipal === ownerPrincipal &&
          existing.untilAt === untilAt;
        return same ? { status: 'replayed', disposition: existing } : { status: 'idempotency_conflict' };
      }

      if (opportunity.evidenceRevision !== expectedRevision) return { status: 'stale_revision' };

      const disposition: WakeDispositionRecord = {
        workspaceId: owner.workspaceId,
        sessionId: owner.sessionId,
        requestId,
        itemId,
        expectedRevision,
        action,
        ownerPrincipal,
        untilAt,
        createdAt: now,
      };
      await storage(tx).db.insert(d).values(disposition);

      return { status: 'applied', disposition };
    });
  };

  return {
    async register(input: RegisterOpportunityInput): Promise<RegisterOpportunityResult> {
      const itemId = input.itemId ?? `opp-${crypto.randomUUID()}`;
      const expiresAt = input.expiresAt ?? null;
      return database.transaction(async (tx) => {
        const changed = (
          await storage(tx)
            .db.insert(o)
            .values({
              ...input.owner,
              itemId,
              ownerPrincipal: input.ownerPrincipal,
              partitionKey: input.partitionKey,
              opportunityKey: input.opportunityKey,
              evidenceRevision: input.evidenceRevision,
              status: 'eligible',
              eligibleAt: input.eligibleAt,
              expiresAt,
              updatedAt: input.eligibleAt,
            })
            .onConflictDoNothing({ target: [o.workspaceId, o.sessionId, o.opportunityKey, o.evidenceRevision] })
            .returning({ id: o.itemId })
        ).length;
        const record = await readOpportunityByKey(tx, input.owner, input.opportunityKey, input.evidenceRevision);
        if (!record) {
          throw new Error('Failed to load opportunity record immediately after register.');
        }
        return { created: changed > 0, record };
      });
    },

    get: (owner, itemId) => readOpportunity(database, owner, itemId),

    getByKey: (owner, opportunityKey, evidenceRevision) =>
      readOpportunityByKey(database, owner, opportunityKey, evidenceRevision),

    async list(owner, status?: OpportunityStatus) {
      const rows = await db
        .select()
        .from(o)
        .where(and(scope(o, owner), status ? eq(o.status, status) : undefined))
        .orderBy(o.eligibleAt, o.itemId);
      return rows.map(mapOpportunity);
    },

    async reserve(input: ReserveOpportunityInput): Promise<ReserveOpportunityResult> {
      const ttlMs = input.ttlMs ?? DEFAULT_RESERVATION_TTL_MS;
      const reservationToken = input.reservationToken ?? `res-${crypto.randomUUID()}`;
      const reservationExpiresAt = input.now + ttlMs;

      return database.transaction(async (tx) => {
        if (input.budget) {
          await lockBudgetScope(tx, input.owner);
        }
        const current = await readOpportunity(tx, input.owner, input.itemId);
        if (!current) return { status: 'not_found' };
        if (current.evidenceRevision !== input.evidenceRevision) {
          return { status: 'stale_revision', record: current };
        }

        if (
          current.expiresAt !== null &&
          current.expiresAt <= input.now &&
          (current.status === 'eligible' || current.status === 'reserved')
        ) {
          await storage(tx)
            .db.update(o)
            .set(expiredFields(input.now))
            .where(and(item(o, input.owner, input.itemId), active));

          const expired = await readOpportunity(tx, input.owner, input.itemId);
          return { status: 'expired', record: expired ?? current };
        }

        const [keyOwner] = await storage(tx)
          .db.select()
          .from(o)
          .where(and(scope(o, input.owner), eq(o.idempotencyKey, input.idempotencyKey)));

        if (keyOwner && (keyOwner.itemId !== input.itemId || keyOwner.evidenceRevision !== input.evidenceRevision)) {
          return { status: 'idempotency_conflict', record: current };
        }

        const disposition = await activeDispositionFor(
          tx,
          input.owner,
          input.itemId,
          input.evidenceRevision,
          input.now,
        );
        if (disposition?.action === 'dismiss') return { status: 'dismissed', record: current };
        if (disposition?.action === 'snooze') {
          return { status: 'snoozed', record: current, retryAfterAt: disposition.untilAt };
        }

        if (current.status === 'acknowledged') return { status: 'already_acknowledged', record: current };
        if (current.status === 'submitted') return { status: 'already_submitted', record: current };
        if (current.status === 'expired') return { status: 'expired', record: current };
        if (
          current.status === 'reserved' &&
          current.reservationExpiresAt !== null &&
          current.reservationExpiresAt > input.now
        ) {
          return { status: 'already_reserved', record: current };
        }

        if (input.budget) {
          const budgetResult = await evaluateInterruptionBudget(
            tx,
            input.owner,
            current.ownerPrincipal,
            { ...input.budget, now: input.now },
            { includeActiveReservations: true, excludeItemId: input.itemId },
          );
          if (!budgetResult.allowed) {
            return {
              status: 'budget_exceeded',
              reason: budgetResult.reason,
              recentCount: budgetResult.recentCount,
              record: current,
              ...(budgetResult.nextEligibleAt !== undefined ? { retryAfterAt: budgetResult.nextEligibleAt } : {}),
            };
          }
        }

        const changed = (
          await storage(tx)
            .db.update(o)
            .set({
              status: 'reserved',
              idempotencyKey: input.idempotencyKey,
              reservationToken,
              reservationExpiresAt,
              reservedAt: input.now,
              ownerRequested: input.budget?.ownerRequested ? 1 : 0,
              updatedAt: input.now,
            })
            .where(
              and(
                item(o, input.owner, input.itemId),
                eq(o.evidenceRevision, input.evidenceRevision),
                or(eq(o.status, 'eligible'), and(eq(o.status, 'reserved'), lte(o.reservationExpiresAt, input.now))),
              ),
            )
            .returning({ id: o.itemId })
        ).length;

        const after = await readOpportunity(tx, input.owner, input.itemId);
        if (changed === 0 || !after) {
          return after ? reserveConflictFor(after) : { status: 'not_found' };
        }
        return { status: 'reserved', record: after, reservationToken };
      });
    },

    async releaseReservation(input: ReleaseReservationInput): Promise<boolean> {
      const changed = (
        await db
          .update(o)
          .set(releasedFields(input.now))
          .where(
            and(
              item(o, input.owner, input.itemId),
              eq(o.status, 'reserved'),
              eq(o.reservationToken, input.reservationToken),
            ),
          )
          .returning({ id: o.itemId })
      ).length;

      return changed > 0;
    },

    async markSubmitted(input: MarkSubmittedInput): Promise<MarkSubmittedResult> {
      return database.transaction(async (tx) => {
        const current = await readOpportunity(tx, input.owner, input.itemId);
        if (!current) return { status: 'not_found' };
        if (current.evidenceRevision !== input.evidenceRevision) {
          return { status: 'conflict', record: current };
        }
        if (current.status === 'acknowledged') {
          return current.idempotencyKey === input.idempotencyKey
            ? { status: 'already_acknowledged', record: current }
            : { status: 'conflict', record: current };
        }
        if (current.status === 'submitted') {
          return current.idempotencyKey === input.idempotencyKey
            ? { status: 'already_submitted', record: current }
            : { status: 'conflict', record: current };
        }
        if (current.status === 'expired') return { status: 'expired', record: current };

        const changed = (
          await storage(tx)
            .db.update(o)
            .set({ status: 'submitted', submittedAt: input.now, reservationExpiresAt: null, updatedAt: input.now })
            .where(
              and(
                item(o, input.owner, input.itemId),
                eq(o.evidenceRevision, input.evidenceRevision),
                eq(o.status, 'reserved'),
                eq(o.reservationToken, input.reservationToken),
                eq(o.idempotencyKey, input.idempotencyKey),
              ),
            )
            .returning({ id: o.itemId })
        ).length;

        const after = await readOpportunity(tx, input.owner, input.itemId);
        if (changed === 0 || !after) {
          return { status: 'conflict', record: after ?? current };
        }
        return { status: 'submitted', record: after };
      });
    },

    async acknowledge(input: AcknowledgeOpportunityInput): Promise<AcknowledgeOpportunityResult> {
      return database.transaction(async (tx) => {
        const current = await readOpportunity(tx, input.owner, input.itemId);
        if (!current) return { status: 'not_found' };
        if (current.evidenceRevision !== input.evidenceRevision) {
          return { status: 'conflict', record: current };
        }
        if (input.idempotencyKey !== undefined && current.idempotencyKey !== input.idempotencyKey) {
          return { status: 'conflict', record: current };
        }
        if (current.status === 'acknowledged') {
          return { status: 'already_acknowledged', record: current };
        }
        if (current.status === 'expired') {
          return { status: 'expired', record: current };
        }
        if (current.status !== 'submitted' && current.status !== 'reserved') {
          return { status: 'conflict', record: current };
        }

        const changed = (
          await storage(tx)
            .db.update(o)
            .set({
              status: 'acknowledged',
              acknowledgedAt: input.now,
              reservationExpiresAt: null,
              updatedAt: input.now,
            })
            .where(
              and(
                item(o, input.owner, input.itemId),
                eq(o.evidenceRevision, input.evidenceRevision),
                inArray(o.status, ['submitted', 'reserved']),
              ),
            )
            .returning({ id: o.itemId })
        ).length;

        await storage(tx)
          .db.delete(r)
          .where(retryKey(r, input.owner, input.itemId, input.evidenceRevision));

        const after = await readOpportunity(tx, input.owner, input.itemId);
        if (!after) return { status: 'not_found' };
        if (changed === 0 && after.status === 'acknowledged') {
          return { status: 'already_acknowledged', record: after };
        }
        return changed > 0 ? { status: 'acknowledged', record: after } : { status: 'conflict', record: after };
      });
    },

    async expire(input: ExpireOpportunityInput): Promise<boolean> {
      const changed = (
        await db
          .update(o)
          .set(expiredFields(input.now))
          .where(
            and(
              item(o, input.owner, input.itemId),
              active,
              input.evidenceRevision ? eq(o.evidenceRevision, input.evidenceRevision) : undefined,
            ),
          )
          .returning({ id: o.itemId })
      ).length;

      return changed > 0;
    },

    checkBudget: (input: CheckInterruptionBudgetInput): Promise<InterruptionBudgetResult> =>
      evaluateInterruptionBudget(database, input.owner, input.ownerPrincipal, input, {
        includeActiveReservations: false,
      }),

    dismiss: (input: DismissOpportunityInput) =>
      applyDisposition(
        input.owner,
        input.ownerPrincipal,
        input.itemId,
        input.expectedRevision,
        input.requestId,
        'dismiss',
        null,
        input.now,
      ),

    snooze: (input: SnoozeOpportunityInput) =>
      applyDisposition(
        input.owner,
        input.ownerPrincipal,
        input.itemId,
        input.expectedRevision,
        input.requestId,
        'snooze',
        input.until,
        input.now,
      ),

    async dispositions(owner: WakeOwner, itemId: string) {
      return db
        .select()
        .from(d)
        .where(item(d, owner, itemId))
        .orderBy(d.createdAt, d.requestId);
    },

    async recordRetryFailure(input: RecordRetryFailureInput): Promise<RecordRetryFailureResult> {
      return database.transaction(async (tx) => {
        const existing = await readRetry(tx, input.owner, input.itemId, input.evidenceRevision);
        const priorAttempts = existing?.attemptCount ?? 0;
        const reservationExpiresAt = input.reservationExpiresAt ?? existing?.reservationExpiresAt ?? null;

        let status: RecordRetryFailureResult['status'];
        let nextAttemptAt: number | null = null;
        let attemptCount = priorAttempts;

        if (input.failureClass === 'expired') {
          status = 'expired';
          attemptCount = priorAttempts + 1;
        } else {
          const decision = planOpportunityRetry({
            failureClass: toPolicyFailureClass(input.failureClass),
            attemptCount: priorAttempts,
            now: input.now,
            expiresAt: input.expiresAt ?? Number.MAX_SAFE_INTEGER,
            jitter: random,
            jitterRatio,
          });
          if (decision.retry) {
            status = 'scheduled';
            nextAttemptAt = decision.nextAttemptAt;
            attemptCount = decision.attemptCount;
          } else {
            status = decision.reason;
            attemptCount = priorAttempts + 1;
          }
        }

        const retry: WakeRetryRecord = {
          workspaceId: input.owner.workspaceId,
          sessionId: input.owner.sessionId,
          itemId: input.itemId,
          evidenceRevision: input.evidenceRevision,
          attemptCount,
          nextAttemptAt,
          failureClass: input.failureClass,
          reservationExpiresAt,
          updatedAt: input.now,
        };

        await storage(tx)
          .db.insert(r)
          .values(retry)
          .onConflictDoUpdate({ target: [r.workspaceId, r.sessionId, r.itemId, r.evidenceRevision], set: retry });

        return { status, retry };
      });
    },

    getRetry: (owner, itemId, evidenceRevision) => readRetry(database, owner, itemId, evidenceRevision),

    async dueRetries(now: number) {
      return db.select().from(r).where(lte(r.nextAttemptAt, now)).orderBy(r.nextAttemptAt, r.itemId);
    },

    async clearRetry(owner, itemId, evidenceRevision) {
      await db.delete(r).where(retryKey(r, owner, itemId, evidenceRevision));
    },

    async recover(owner: WakeOwner, now: number): Promise<RecoverOpportunitiesResult> {
      return database.transaction(async (tx) => {
        const query = storage(tx).db;
        const markedExpired = (
          await query
            .update(o)
            .set(expiredFields(now))
            .where(and(scope(o, owner), active, lte(o.expiresAt, now)))
            .returning({ id: o.itemId })
        ).length;
        const releasedToEligible = (
          await query
            .update(o)
            .set(releasedFields(now))
            .where(and(scope(o, owner), eq(o.status, 'reserved'), lte(o.reservationExpiresAt, now)))
            .returning({ id: o.itemId })
        ).length;
        const pendingRows = await query
          .select()
          .from(o)
          .where(and(scope(o, owner), eq(o.status, 'submitted')))
          .orderBy(o.submittedAt, o.itemId);

        return {
          releasedToEligible,
          markedExpired,
          pendingAcknowledgements: pendingRows.map(mapOpportunity),
        };
      });
    },

    async projectCard(input: ProjectOpportunityCardInput): Promise<ProjectOpportunityCardResult> {
      const record = await readOpportunity(database, input.owner, input.itemId);
      if (!record) return { status: 'not_found' };
      if (record.ownerPrincipal !== input.callerPrincipal) {
        return { status: 'forbidden_owner' };
      }

      const itemRevision = deriveOpportunityItemRevision(record);
      const isExpired = record.status === 'expired' || (record.expiresAt !== null && input.now >= record.expiresAt);
      const activeDisp = isExpired
        ? undefined
        : await activeDispositionFor(database, input.owner, record.itemId, record.evidenceRevision, input.now);

      let disposition: WakeOpportunityDispositionSummary;
      if (isExpired) {
        disposition = { state: 'expired' };
      } else if (activeDisp?.action === 'dismiss') {
        disposition = { state: 'dismissed' };
      } else if (activeDisp?.action === 'snooze') {
        disposition = { state: 'snoozed', untilAt: activeDisp.untilAt };
      } else {
        disposition = { state: 'active' };
      }

      const built = buildWakeOpportunityCard({
        itemId: record.itemId,
        itemRevision,
        evidenceRevision: record.evidenceRevision,
        recommendation: input.recommendation,
        timingRationale: input.timingRationale,
        sourceBadges: input.sourceBadges,
        evidenceLinks: input.evidenceLinks,
        disposition,
        expiresAt: record.expiresAt,
        openFeedbackCount: input.openFeedbackCount,
      });

      if (!built.ok) {
        return { status: 'invalid_card', error: built.error };
      }

      return { status: 'ok', card: built.value, record };
    },

    async inspectEvidence(input: InspectOpportunityEvidenceInput): Promise<InspectOpportunityEvidenceResult> {
      const record = await readOpportunity(database, input.owner, input.itemId);
      if (!record) return { status: 'not_found', reason: 'missing' };
      if (record.ownerPrincipal !== input.callerPrincipal) {
        return { status: 'forbidden_owner' };
      }

      const itemRevision = deriveOpportunityItemRevision(record);
      if (itemRevision !== input.expectedItemRevision || record.evidenceRevision !== input.expectedEvidenceRevision) {
        return { status: 'stale_revision', reason: 'superseded' };
      }

      if (record.status === 'expired' || (record.expiresAt !== null && input.now >= record.expiresAt)) {
        return { status: 'expired', reason: 'expired' };
      }

      const snapshot = await input.readSnapshot(record);
      if (!snapshot) {
        return { status: 'unavailable', reason: 'missing' };
      }
      if (snapshot.withdrawn === true) {
        return { status: 'unavailable', reason: 'withdrawn' };
      }
      if (input.expectedSha256 !== undefined && snapshot.sha256 !== input.expectedSha256) {
        return { status: 'unavailable', reason: 'integrity_mismatch' };
      }

      const preview = decodeOpportunityEvidencePreview(snapshot.bytes, {
        mimeType: snapshot.mimeType,
        maxBytes: input.maxBytes,
      });

      return {
        status: 'available',
        itemId: record.itemId,
        itemRevision,
        evidenceRevision: record.evidenceRevision,
        ...(snapshot.sha256 !== undefined ? { sha256: snapshot.sha256 } : {}),
        preview,
      };
    },
  };
}
