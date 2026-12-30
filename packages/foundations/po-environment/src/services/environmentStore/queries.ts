import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { sql, type SQL } from 'drizzle-orm';

import type { EnvironmentModel } from './model';
type Tables = EnvironmentModel['sqlite'];
type Changes<T> = { [K in keyof T]?: T[K] | SQL };
export function queries(tx: ScopedPoDbTransaction): ReturnType<typeof bind> {
  return bind(tx);
}
function bind(tx: ScopedPoDbTransaction) {
  const q = tx.query<EnvironmentModel>('environment');
  return {
    selectSession: () => q.db.select().from(q.tables.session),
    deleteSession: () => q.db.delete(q.tables.session),
    selectSwitches: () => q.db.select().from(q.tables.switches),
    insertSwitches: (values: Tables['switches']['$inferInsert']) => q.db.insert(q.tables.switches).values(values),
    deleteSwitches: () => q.db.delete(q.tables.switches),
    selectGrant: (order: SQL = sql`rowid`) => q.db.select().from(q.tables.grant).orderBy(order),
    insertGrant: (values: Tables['grant']['$inferInsert']) => q.db.insert(q.tables.grant).values(values),
    updateGrant: (values: Changes<Tables['grant']['$inferInsert']>) => q.db.update(q.tables.grant).set(values),
    deleteGrant: () => q.db.delete(q.tables.grant),
    selectState: () => q.db.select().from(q.tables.state),
    insertState: (values: { id: number } & Tables['state']['$inferInsert']) =>
      q.db.insert(q.tables.state).values(values),
    updateState: (values: Changes<Tables['state']['$inferInsert']>) => q.db.update(q.tables.state).set(values),
    selectHost: () => q.db.select().from(q.tables.host),
    selectSetting: () => q.db.select().from(q.tables.setting),
    async pick(session_id: string, profile_id: string | null, generation: number) {
      await this.updateState({ sequence: generation }).where(sql`id=1`);
      const set = { profile_id, generation };
      const row = { session_id, ...set };
      await q.db.insert(q.tables.session).values(row).onConflictDoUpdate({ target: q.tables.session.session_id, set });
    },
  };
}
export async function putSetting(tx: ScopedPoDbTransaction, row: Tables['setting']['$inferInsert']) {
  const q = tx.query<EnvironmentModel>('environment');
  const set = { revision: row.revision, payload: row.payload };
  {
    const t = q.tables.setting;
    await q.db
      .insert(t)
      .values(row)
      .onConflictDoUpdate({ target: [t.profile_id, t.caller, t.key], set });
  }
}
