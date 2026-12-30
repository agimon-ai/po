import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import type { DeliveryStorage } from '@agimon-ai/po-session';
import { and, desc, eq, gt, gte, inArray, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';

import { networkDrizzle } from '.';

const unsettled = sql`state != 'revoked' AND (recipient_state IS NULL OR recipient_state NOT IN ('admitted','recovery_required','revoked'))`;
export function deliveryStorage(namespace: ScopedPoDbNamespace): DeliveryStorage {
  const q = networkDrizzle(namespace);
  const {
    db,
    tables: { inbox: i, outbox: o },
  } = q;
  const incoming = (key: string, id: string) => and(eq(i.session_key, key), eq(i.delivery_id, id));
  const outgoing = (key: string, id: string) => and(eq(o.session_key, key), eq(o.delivery_id, id));
  const after = (last?: { created_at: number; delivery_id: string }) =>
    last && sql`(created_at,delivery_id) > (${last.created_at},${last.delivery_id})`;
  return {
    async recover(key, updated_at) {
      await db
        .update(i)
        .set({ state: 'accepted', updated_at })
        .where(and(eq(i.session_key, key), eq(i.state, 'admitting')));
    },
    async approved(row, key) {
      return (
        (
          await db
            .select({ id: o.delivery_id })
            .from(o)
            .where(
              and(
                outgoing(row.sender_key, row.delivery_id),
                eq(o.recipient_key, key),
                eq(o.kind, row.kind),
                eq(o.prompt, row.prompt),
                eq(o.delivery_mode, row.delivery_mode),
                eq(o.metadata_json, row.metadata_json),
                ne(o.state, 'revoked'),
              ),
            )
        ).length > 0
      );
    },
    async inbox(key, id, sender) {
      return (
        await db
          .select()
          .from(i)
          .where(and(incoming(key, id), sender === undefined ? undefined : eq(i.sender_key, sender)))
      )[0];
    },
    async outbox(key, id, onlyUnsettled) {
      return (
        await db
          .select()
          .from(o)
          .where(and(outgoing(key, id), onlyUnsettled ? unsettled : undefined))
      )[0];
    },
    async claim(key, id, from, time) {
      return (
        await db
          .update(i)
          .set({ state: 'admitting', ...(from === 'accepted' ? { updated_at: time } : {}) })
          .where(and(incoming(key, id), eq(i.state, from)))
          .returning()
      )[0];
    },
    async finish(state, updated_at, key, id, held_at_admission) {
      await db
        .update(i)
        .set({ state, updated_at, ...(held_at_admission === undefined ? {} : { held_at_admission }) })
        .where(and(incoming(key, id), eq(i.state, 'admitting')));
    },
    async inboxPage(key, state, cursor, limit, cutoff) {
      return db
        .select({ entry_seq: i.entry_seq, delivery_id: i.delivery_id, sender_key: i.sender_key })
        .from(i)
        .where(
          and(
            eq(i.session_key, key),
            eq(i.state, state),
            gt(i.entry_seq, cursor),
            cutoff === undefined ? undefined : lte(i.updated_at, cutoff),
          ),
        )
        .orderBy(i.entry_seq)
        .limit(limit);
    },
    async accept(row) {
      await db
        .insert(i)
        .values({ ...row, state: 'accepted', updated_at: row.created_at })
        .onConflictDoNothing();
    },
    async ack(key, id, recipient, recipient_state, acknowledged_at, held_at_admission) {
      return (
        (
          await db
            .update(o)
            .set({
              state: recipient_state === 'revoked' ? 'revoked' : 'acknowledged',
              recipient_state,
              acknowledged_at,
              held_at_admission,
            })
            .where(
              and(
                outgoing(key, id),
                eq(o.recipient_key, recipient),
                ne(o.state, 'revoked'),
                or(
                  isNull(o.recipient_state),
                  recipient_state !== 'accepted' ? eq(o.recipient_state, 'accepted') : undefined,
                  ['admitted', 'recovery_required', 'revoked'].includes(recipient_state)
                    ? eq(o.recipient_state, 'admitting')
                    : undefined,
                ),
              ),
            )
            .returning({ id: o.delivery_id })
        ).length > 0
      );
    },
    async deposit(key, id, time) {
      // Keep the queued check and copy in one statement, including when a concurrent revoke wins.
      // SQLite takes a NULL rowid. PostgreSQL requires omitting the generated identity column.
      const insert = q.variant({
        sqlite: () => sql`INSERT INTO ${i} SELECT NULL,`,
        postgres: () =>
          sql`INSERT INTO ${i} (session_key,delivery_id,sender_key,recipient_key,kind,prompt,delivery_mode,metadata_json,state,held_at_admission,created_at,updated_at,consumed_at) SELECT`,
      });
      await q.write(
        sql`${insert} recipient_key,delivery_id,session_key,recipient_key,kind,prompt,delivery_mode,metadata_json,'accepted',null,created_at,${time},null from ${o} where ${outgoing(key, id)} and state='queued' ON CONFLICT DO NOTHING`,
      );
    },
    async revoke(key, id, recipient, updated_at) {
      await namespace.transaction(async (tx) => {
        const {
          db,
          tables: { inbox, outbox },
        } = networkDrizzle(tx);
        await db
          .update(outbox)
          .set({ state: 'revoked', recipient_state: 'revoked' })
          .where(and(outgoing(key, id), unsettled));
        await db
          .update(inbox)
          .set({ state: 'revoked', updated_at })
          .where(and(incoming(recipient, id), eq(inbox.sender_key, key), eq(inbox.state, 'accepted')));
      });
    },
    async end(key) {
      return (
        await db
          .select({ entry_seq: o.entry_seq })
          .from(o)
          .where(eq(o.session_key, key))
          .orderBy(desc(o.entry_seq))
          .limit(1)
      )[0];
    },
    async unsettled(key, cursor, end, limit) {
      return db
        .select({ entry_seq: o.entry_seq, delivery_id: o.delivery_id })
        .from(o)
        .where(and(eq(o.session_key, key), unsettled, gt(o.entry_seq, cursor), lte(o.entry_seq, end)))
        .orderBy(o.entry_seq)
        .limit(limit);
    },
    async queue(row) {
      await db
        .insert(o)
        .values({ ...row, state: 'queued' })
        .onConflictDoNothing();
    },
    async messages(members, before) {
      return db
        .select({
          seq: o.entry_seq,
          id: o.delivery_id,
          sender: o.session_key,
          recipient: o.recipient_key,
          created_at: o.created_at,
          metadata_json: o.metadata_json,
        })
        .from(o)
        .where(
          and(
            ne(o.state, 'revoked'),
            or(isNull(o.recipient_state), ne(o.recipient_state, 'revoked')),
            inArray(o.session_key, [...members]),
            inArray(o.recipient_key, [...members]),
            before === undefined ? undefined : lt(o.entry_seq, before),
          ),
        )
        .orderBy(desc(o.entry_seq))
        .limit(128);
    },
    async history(key, last, limit) {
      return db
        .select()
        .from(i)
        .where(and(eq(i.session_key, key), after(last)))
        .orderBy(i.created_at, i.delivery_id)
        .limit(limit);
    },
    async consume(key, id, consumed_at) {
      return (
        (
          await db
            .update(i)
            .set({ consumed_at })
            .where(and(incoming(key, id), inArray(i.state, ['admitted', 'recovery_required']), isNull(i.consumed_at)))
            .returning({ id: i.delivery_id })
        ).length > 0
      );
    },
    async sent(key, query, last, limit) {
      return db
        .select()
        .from(o)
        .where(
          and(
            eq(o.session_key, key),
            gte(o.created_at, query.since),
            query.recipientKey === undefined ? undefined : eq(o.recipient_key, query.recipientKey),
            after(last),
          ),
        )
        .orderBy(o.created_at, o.delivery_id)
        .limit(limit);
    },
    async pending(key, kind, cursor, limit) {
      return db
        .select()
        .from(o)
        .where(
          and(
            eq(o.session_key, key),
            eq(o.kind, kind),
            cursor && sql`(created_at,delivery_id)<(${cursor.createdAt},${cursor.deliveryId})`,
          ),
        )
        .orderBy(desc(o.created_at), desc(o.delivery_id))
        .limit(limit);
    },
    async replies(key, kind, ids) {
      return db
        .select({ delivery_id: i.delivery_id })
        .from(i)
        .where(and(eq(i.session_key, key), eq(i.kind, kind), inArray(i.delivery_id, ids)));
    },
    async digest(row, ids) {
      await namespace.transaction(async (tx) => {
        const {
          db,
          tables: { inbox },
        } = networkDrizzle(tx);
        await db.insert(inbox).values({ ...row, state: 'accepted', updated_at: row.created_at });
        for (const id of ids)
          await db
            .update(inbox)
            .set({ consumed_at: row.created_at })
            .where(and(incoming(row.session_key, id), isNull(inbox.consumed_at)));
      });
    },
    async record(session_key, delivery_id, recipient_key, kind, time) {
      await db.insert(o).values({
        session_key,
        delivery_id,
        recipient_key,
        kind,
        prompt: '',
        delivery_mode: 'followUp',
        metadata_json: '{}',
        state: 'acknowledged',
        recipient_state: 'admitted',
        created_at: time,
        acknowledged_at: time,
      });
    },
  };
}
