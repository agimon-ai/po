import type { ScopedPoDbNamespace, ScopedPoDbTransaction } from '@agimon-ai/po-db';
import type { ChildReportStorage, ChildReportTransaction } from '@agimon-ai/po-session';
import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';

import { networkDrizzle } from '.';

function reports(tx: ScopedPoDbTransaction): Omit<ChildReportStorage, 'transaction'> {
  const {
    db,
    tables: { reports: r },
  } = networkDrizzle(tx);
  const pending = eq(r.state, 'reported');
  const open = eq(r.state, 'open');
  const page = (keys: readonly string[]) => and(pending, inArray(r.report_key, [...keys]));
  return {
    async latest(id) {
      return (
        await db
          .select()
          .from(r)
          .where(and(eq(r.child_session_id, id), isNotNull(r.episode)))
          .orderBy(desc(r.episode), desc(r.entry_seq))
          .limit(1)
      )[0];
    },
    async report(outcome, text, context_json, reported_at, updated_at, key) {
      await db
        .update(r)
        .set({ state: 'reported', outcome, text, context_json, reported_at, updated_at })
        .where(and(open, eq(r.report_key, key)));
    },
    async claim(keys, delivery_id) {
      return (
        await db
          .update(r)
          .set({ delivery_id })
          .where(and(page(keys), isNull(r.delivery_id)))
          .returning({ key: r.report_key })
      ).length;
    },
    async markStale(context_json, key, previous) {
      await db
        .update(r)
        .set({ context_json })
        .where(and(open, eq(r.report_key, key), sql`coalesce(${r.context_json},'') = ${previous}`));
    },
    async insertEpisode(report_key, child_session_id, episode, parent_session_id, workspace_id, updated_at) {
      await db
        .insert(r)
        .values({ report_key, child_session_id, episode, parent_session_id, workspace_id, state: 'open', updated_at })
        .onConflictDoNothing();
    },
    async findHost(key) {
      return (
        await db
          .select()
          .from(r)
          .where(or(eq(r.report_key, key), eq(r.host_key, key)))
          .limit(1)
      )[0];
    },
    async merge(host_key, host_payload, outcome, summary, context_json, updated_at, key) {
      await db
        .update(r)
        .set({ host_key, host_payload, outcome, summary, context_json, updated_at })
        .where(eq(r.report_key, key));
    },
    async insertReport(
      report_key,
      child_session_id,
      episode,
      parent_session_id,
      workspace_id,
      outcome,
      summary,
      context_json,
      host_payload,
      reported_at,
      updated_at,
    ) {
      return (
        await db
          .insert(r)
          .values({
            report_key,
            child_session_id,
            episode,
            parent_session_id,
            workspace_id,
            state: 'reported',
            outcome,
            summary,
            context_json,
            host_payload,
            reported_at,
            updated_at,
          })
          .onConflictDoNothing({ target: r.report_key })
          .returning({ key: r.report_key })
      ).length;
    },
    async resetRevivals() {
      await db
        .update(r)
        .set({ revived_parent: 0 })
        .where(and(pending, eq(r.revived_parent, 1)));
    },
    async setState(keys, state, updated_at) {
      await db.update(r).set({ state, updated_at, revived_parent: 0 }).where(page(keys));
    },
    async pending(parent, limit) {
      return db
        .select()
        .from(r)
        .where(and(pending, eq(r.parent_session_id, parent)))
        .orderBy(isNull(r.delivery_id), r.delivery_id, r.reported_at, r.entry_seq)
        .limit(limit);
    },
    async revive(keys) {
      await db.update(r).set({ revived_parent: 1 }).where(page(keys));
    },
    async fail(keys) {
      await db
        .update(r)
        .set({ admit_failures: sql`${r.admit_failures}+1` })
        .where(page(keys));
    },
    async parents(after, first, limit) {
      return db
        .selectDistinct({ parent_session_id: r.parent_session_id })
        .from(r)
        .where(and(pending, (first ? gte : gt)(r.parent_session_id, after)))
        .orderBy(r.parent_session_id)
        .limit(limit);
    },
    async open(after, limit) {
      return db
        .select()
        .from(r)
        .where(and(open, gt(r.entry_seq, after)))
        .orderBy(r.entry_seq)
        .limit(limit);
    },
    async steer(updated_at, key) {
      return (
        await db
          .update(r)
          .set({ updated_at, steers: sql`${r.steers}+1` })
          .where(and(open, eq(r.report_key, key)))
          .returning({ steers: r.steers })
      )[0];
    },
  };
}
export function reportStorage(namespace: ScopedPoDbNamespace): ChildReportStorage {
  return {
    ...reports(namespace),
    transaction: <T>(run: (tx: ChildReportTransaction) => Promise<T>) =>
      namespace.transaction((tx) => run(reports(tx))),
  };
}
