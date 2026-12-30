import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import type { PortableTables } from '@agimon-ai/po-db/model';
import { type SQL, sql } from 'drizzle-orm';

import type { BlockerModel } from './model';
type Tables = BlockerModel['sqlite'];
type Patch<T> = { [K in keyof T]?: T[K] | SQL };

type Mutation<Row> = Promise<unknown> & { returning(): Promise<Row[]> };
type Selection<Row> = Promise<Row[]> & {
  limit(count: number): Promise<Row[]> & { offset(count: number): Promise<Row[]> };
};

/** Only expose the operations used by this store, not adapter internals in declarations. */
interface Queries {
  tables: PortableTables<BlockerModel>;
  rows<T extends object>(query: SQL): Promise<T[]>;
  updateResumptions(values: Patch<Tables['resumptions']['$inferInsert']>): {
    where(filter: SQL): Mutation<Tables['resumptions']['$inferSelect']>;
  };
  selectItems(where: SQL | undefined, order?: SQL): Selection<Tables['items']['$inferSelect']>;
  selectResumptions(where: SQL | undefined, order?: SQL): Selection<Tables['resumptions']['$inferSelect']>;
  updateItems(values: Patch<Tables['items']['$inferInsert']>): {
    where(filter: SQL): Mutation<Tables['items']['$inferSelect']>;
  };
  updateLinks(values: Patch<Tables['links']['$inferInsert']>): {
    where(filter: SQL): Mutation<Tables['links']['$inferSelect']>;
  };
  selectEvents(where: SQL | undefined, order?: SQL): Selection<Tables['events']['$inferSelect']>;
  selectSource(): {
    where(filter: SQL): Selection<Tables['source']['$inferSelect']>;
  };
  selectAttempts(where: SQL | undefined, order?: SQL): Selection<Tables['attempts']['$inferSelect']>;
  updateEvents(values: Patch<Tables['events']['$inferInsert']>): {
    where(filter: SQL): Mutation<Tables['events']['$inferSelect']>;
  };
  updateAttempts(values: Patch<Tables['attempts']['$inferInsert']>): {
    where(filter: SQL): Mutation<Tables['attempts']['$inferSelect']>;
  };
  selectPolicies(): {
    where(filter: SQL): Selection<Tables['policies']['$inferSelect']>;
  };
  insertAttempts(values: Tables['attempts']['$inferInsert']): Mutation<Tables['attempts']['$inferSelect']>;
  deleteResumptions(): {
    where(filter: SQL): Mutation<Tables['resumptions']['$inferSelect']>;
  };
  deleteLinks(): { where(filter: SQL): Mutation<Tables['links']['$inferSelect']> };
  deleteItems(): { where(filter: SQL): Mutation<Tables['items']['$inferSelect']> };
  insertResumptions(values: Tables['resumptions']['$inferInsert']): Mutation<Tables['resumptions']['$inferSelect']>;
  insertItems(values: Tables['items']['$inferInsert']): Mutation<Tables['items']['$inferSelect']>;
  insertPolicies(values: Tables['policies']['$inferInsert']): Mutation<Tables['policies']['$inferSelect']>;
  insertEvents(values: Tables['events']['$inferInsert']): Mutation<Tables['events']['$inferSelect']>;
  insertSource(values: Tables['source']['$inferSelect']): Mutation<Tables['source']['$inferSelect']>;
  insertLinks(values: Tables['links']['$inferInsert']): Mutation<Tables['links']['$inferSelect']>;
  selectLinks(where: SQL | undefined, order?: SQL): Selection<Tables['links']['$inferSelect']>;
}
export function queries(tx: ScopedPoDbTransaction): Queries {
  const q = tx.query<BlockerModel>('blocker');
  return {
    tables: q.tables,
    rows: q.rows,
    updateResumptions: (values: Patch<Tables['resumptions']['$inferInsert']>) =>
      q.db.update(q.tables.resumptions).set(values),
    selectItems: (where: SQL | undefined, order?: SQL) =>
      q.db
        .select()
        .from(q.tables.items)
        .where(where)
        .orderBy(...(order ? [order] : [])),
    selectResumptions: (where: SQL | undefined, order?: SQL) =>
      q.db
        .select()
        .from(q.tables.resumptions)
        .where(where)
        .orderBy(...(order ? [order] : [])),
    updateItems: (values: Patch<Tables['items']['$inferInsert']>) => q.db.update(q.tables.items).set(values),
    updateLinks: (values: Patch<Tables['links']['$inferInsert']>) => q.db.update(q.tables.links).set(values),
    selectEvents: (where: SQL | undefined, order?: SQL) =>
      q.db
        .select()
        .from(q.tables.events)
        .where(where)
        .orderBy(...(order ? [order] : [])),
    selectSource: () => q.db.select().from(q.tables.source),
    selectAttempts: (where: SQL | undefined, order?: SQL) =>
      q.db
        .select()
        .from(q.tables.attempts)
        .where(where)
        .orderBy(...(order ? [order] : [])),
    updateEvents: (values: Patch<Tables['events']['$inferInsert']>) => q.db.update(q.tables.events).set(values),
    updateAttempts: (values: Patch<Tables['attempts']['$inferInsert']>) => q.db.update(q.tables.attempts).set(values),
    selectPolicies: () => q.db.select().from(q.tables.policies),
    insertAttempts: (values: Tables['attempts']['$inferInsert']) =>
      q.db
        .insert(q.tables.attempts)
        .values(values)
        .onConflictDoUpdate({
          target: [q.tables.attempts.blocker_id, q.tables.attempts.attempt_no],
          set: {
            claim_generation: values.claim_generation,
            lease_token: values.lease_token,
            lease_deadline: values.lease_deadline,
            outcome: null,
            evidence_refs: null,
          },
        }),
    deleteResumptions: () => q.db.delete(q.tables.resumptions),
    deleteLinks: () => q.db.delete(q.tables.links),
    deleteItems: () => q.db.delete(q.tables.items),
    insertResumptions: (values: Tables['resumptions']['$inferInsert']) =>
      q.db
        .insert(q.tables.resumptions)
        .values(values)
        .onConflictDoNothing({ target: [q.tables.resumptions.delivery_key] }),
    insertItems: (values: Tables['items']['$inferInsert']) =>
      q.db
        .insert(q.tables.items)
        .values(values)
        .onConflictDoNothing({ target: [q.tables.items.origin_session_id, q.tables.items.request_id] }),
    insertPolicies: (values: Tables['policies']['$inferInsert']) =>
      q.db
        .insert(q.tables.policies)
        .values(values)
        .onConflictDoNothing({ target: [q.tables.policies.policy_id] }),
    insertEvents: (values: Tables['events']['$inferInsert']) => q.db.insert(q.tables.events).values(values),
    insertSource: (values: Tables['source']['$inferSelect']) =>
      q.db
        .insert(q.tables.source)
        .values(values)
        .onConflictDoUpdate({ target: [q.tables.source.id], set: { revision: sql`${q.tables.source.revision}+1` } }),
    insertLinks: (values: Tables['links']['$inferInsert']) =>
      q.db
        .insert(q.tables.links)
        .values(values)
        .onConflictDoUpdate({
          target: [q.tables.links.blocker_id, q.tables.links.entity_key, q.tables.links.relation],
          set: { retired_at: null, entity_json: values.entity_json },
        }),
    selectLinks: (where: SQL | undefined, order?: SQL) =>
      q.db
        .select()
        .from(q.tables.links)
        .where(where)
        .orderBy(...(order ? [order] : [])),
  };
}
