import type { ExecutionReceipt } from '@agimon-ai/po-core/sharedModels';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import { and, eq, gt, count, inArray, isNull, ne, or, sql } from 'drizzle-orm';

import { networkDrizzle } from '../networkDatabase';
import type { PlacementIntent, PlacementJournal } from './type';

/** Bind scope to direction and trusted caller session, never to a selected destination. */
export async function createPlacementJournal(
  database: ScopedPoDbNamespace,
  scope: string,
  now: () => number = Date.now,
) {
  if (!scope.trim()) throw new Error('Invalid placement storage');
  const bound = networkDrizzle(database);
  const {
    db,
    tables: { intents: i, controls: c },
  } = bound;
  const attempt = (id: string) => and(eq(i.scope, scope), eq(i.attempt_id, id));
  const control = (id: string) => and(eq(c.scope, scope), eq(c.control_id, id));
  async function row(id: string) {
    return (await db.select().from(i).where(attempt(id)))[0];
  }
  async function get(id: string): Promise<PlacementIntent | undefined> {
    const r = await row(id);
    if (!r) return undefined;
    return {
      digest: r.digest,
      target: { networkId: r.network_id, hostId: r.host_id },
      workspaceId: r.workspace_id,
      kind: r.kind as PlacementIntent['kind'],
      receipt: JSON.parse(r.receipt) as ExecutionReceipt,
    };
  }
  // Slash is outside the control ID alphabet, separating receipts from control replay.
  function approvalKey(attemptId: string, digest: string) {
    if (!/^[A-Za-z0-9._:@-]{1,256}$/u.test(attemptId) || !/^[a-f0-9]{64}$/u.test(digest))
      throw new Error('Invalid placement approval');
    return 'approval/' + attemptId + '/' + digest;
  }
  async function approvalReceipt(attemptId: string, digest: string) {
    const [receipt] = await db
      .select({ approvalId: c.digest, createdAt: c.created_at })
      .from(c)
      .where(control(approvalKey(attemptId, digest)));
    return receipt;
  }
  async function approvalId(attemptId: string, digest: string) {
    return (await approvalReceipt(attemptId, digest))?.approvalId || undefined;
  }
  async function claim(controlId: string, digest: string) {
    const inserted = await db
      .insert(c)
      .values({ scope, control_id: controlId, digest, created_at: now() })
      .onConflictDoNothing()
      .returning({ id: c.control_id });
    return inserted.length === 1;
  }
  async function laneAvailable(
    store: ReturnType<typeof networkDrizzle>,
    since: number,
    starts: number,
    exclude?: string,
  ) {
    const {
      db,
      tables: { controls: t },
    } = store;
    const [row] = await db
      .select({
        busy: sql<number>`count(*) filter (where ${t.applied}=0)`,
        recent: sql<number>`count(*) filter (where ${t.created_at}>${since})`,
      })
      .from(t)
      .where(
        and(
          eq(t.scope, scope),
          exclude === undefined ? undefined : ne(t.control_id, exclude),
          or(eq(t.applied, 0), gt(t.created_at, since)),
        ),
      );
    return Number(row!.busy) === 0 && Number(row!.recent) < starts;
  }
  const journal: PlacementJournal = {
    get,
    approvalId,
    async recordApproval(attemptId, digest, id) {
      if (!/^[A-Za-z0-9._:@-]{1,256}$/u.test(id)) throw new Error('Invalid approval ID');
      await db
        .insert(c)
        .values({ scope, control_id: approvalKey(attemptId, digest), digest: id, created_at: now() })
        .onConflictDoUpdate({ target: [c.scope, c.control_id], set: { digest: id }, setWhere: eq(c.digest, '') });
      const winner = await approvalId(attemptId, digest);
      if (!winner) throw new Error('Missing placement approval');
      return winner;
    },
    async reserve(intent, limit) {
      const { digest, target, workspaceId, kind, receipt, child } = intent;
      const timestamp = now();
      if (receipt.state !== 'pending' || (kind === 'child') !== !!child) throw new Error('Invalid reservation');
      const { attemptId } = receipt;
      const values = {
        scope,
        attempt_id: attemptId,
        digest,
        network_id: target.networkId,
        host_id: target.hostId,
        workspace_id: workspaceId,
        kind,
        status: 'pending',
        receipt: JSON.stringify({ state: 'pending', attemptId }),
        delegation_id: child?.delegationId ?? null,
        parent_generation: child?.parentGeneration ?? null,
        created_at: timestamp,
        updated_at: timestamp,
      };
      const insert = async ({ db, tables: { intents: t } }: ReturnType<typeof networkDrizzle>) =>
        (await db.insert(t).values(values).onConflictDoNothing().returning({ id: t.attempt_id })).length === 1;
      const inserted = limit
        ? await database.transaction(async (tx) => {
            const store = networkDrizzle(tx);
            const {
              db,
              tables: { intents: t },
            } = store;
            // Write first to serialize SQLite writers. On PostgreSQL lock this caller's
            // quota before the count so concurrent attempts observe committed starts.
            if (!(await insert(store))) return false;
            const current = and(eq(t.scope, scope), eq(t.attempt_id, attemptId));
            await store.variant({
              default: async () => {},
              postgres: async ({ db, tables }) => {
                await db
                  .select({ lock: sql`pg_advisory_xact_lock(hashtext(${scope}))` })
                  .from(tables.intents)
                  .where(current);
              },
            });
            const [prior] = await db
              .select({ n: count() })
              .from(t)
              .where(
                and(
                  eq(t.scope, scope),
                  eq(t.kind, 'session'),
                  gt(t.created_at, timestamp - limit.windowMs),
                  ne(t.attempt_id, attemptId),
                ),
              );
            if (prior!.n < limit.starts) return true;
            await db.delete(t).where(current);
            return false;
          })
        : await insert(bound);
      if (inserted) return { created: true, intent };
      const existing = await get(attemptId);
      return existing ? { created: false, intent: existing } : 'quota';
    },
    async finish({ digest, receipt }) {
      await db
        .update(i)
        .set({
          status: receipt.state,
          receipt: JSON.stringify(receipt),
          generation: receipt.state === 'registered' ? receipt.generation : null,
          updated_at: now(),
        })
        .where(and(attempt(receipt.attemptId), eq(i.digest, digest), inArray(i.status, ['pending', 'uncertain'])));
      const stored = await get(receipt.attemptId);
      if (!stored || stored.digest !== digest) throw new Error('Placement conflict');
      return stored.receipt;
    },
    async uncertain(id) {
      await db
        .update(i)
        .set({ status: 'uncertain', updated_at: now() })
        .where(and(attempt(id), eq(i.status, 'pending')));
    },
    async reserveControl(id, digest) {
      if (await claim(id, digest)) return 'new';
      const [prior] = await db.select().from(c).where(control(id));
      return prior?.digest === digest && prior.applied ? 'applied' : 'blocked';
    },
    async completeControl(id, digest) {
      await db
        .update(c)
        .set({ applied: 1 })
        .where(and(control(id), eq(c.digest, digest)));
    },
  };
  return {
    ...journal,
    async hasControl(id: string, digest: string) {
      return (
        (
          await db
            .select({ id: c.control_id })
            .from(c)
            .where(and(control(id), eq(c.digest, digest)))
        ).length === 1
      );
    },
    async laneAvailable(starts: number, windowMs: number) {
      return laneAvailable(bound, now() - windowMs, starts);
    },
    async reserveLane(controlId: string, digest: string, starts: number, windowMs: number) {
      const createdAt = now();
      return database.transaction(async (tx) => {
        const store = networkDrizzle(tx);
        const {
          db,
          tables: { controls: t },
        } = store;
        const inserted = await db
          .insert(t)
          .values({ scope, control_id: controlId, digest, created_at: createdAt })
          .onConflictDoNothing()
          .returning({ id: t.control_id });
        if (!inserted.length) return false;
        const current = and(eq(t.scope, scope), eq(t.control_id, controlId));
        await store.variant({
          default: async () => {},
          postgres: async ({ db, tables }) => {
            await db
              .select({ lock: sql`pg_advisory_xact_lock(hashtext(${scope}))` })
              .from(tables.controls)
              .where(current);
          },
        });
        if (await laneAvailable(store, createdAt - windowMs, starts, controlId)) return true;
        await db.delete(t).where(current);
        return false;
      });
    },
    async mirrorBinding(id: string) {
      return (await db.select({ digest: i.digest, cancelled: i.cancelled }).from(i).where(attempt(id)))[0];
    },

    approvalReceipt,
    // Claim before prompting. Never resubmit an ambiguous approval after a crash.
    async beginApproval(attemptId: string, digest: string) {
      return claim(approvalKey(attemptId, digest), '');
    },
    async child(attemptId: string) {
      const r = await row(attemptId);
      if (!r || r.delegation_id === null || r.parent_generation === null) return undefined;
      return {
        delegationId: r.delegation_id,
        parentGeneration: r.parent_generation,
        cancelled: !!r.cancelled,
        ...(r.cursor !== null ? { cursor: r.cursor } : {}),
      };
    },
    async cancelChild(attemptId: string, parentGeneration: number) {
      return (
        (
          await db
            .update(i)
            .set({ cancelled: 1, updated_at: now() })
            .where(and(attempt(attemptId), eq(i.parent_generation, parentGeneration)))
            .returning({ id: i.attempt_id })
        ).length === 1
      );
    },
    async advanceCursor(attemptId: string, previous: string | undefined, cursor: string) {
      if (!cursor || cursor.length > 4096) return false;
      return (
        (
          await db
            .update(i)
            .set({ cursor, updated_at: now() })
            .where(and(attempt(attemptId), previous === undefined ? isNull(i.cursor) : eq(i.cursor, previous)))
            .returning({ id: i.attempt_id })
        ).length === 1
      );
    },
  };
}
