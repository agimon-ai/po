import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import {
  and,
  desc,
  inArray,
  lt,
  lte,
  ne,
  eq,
  getTableColumns,
  isNull,
  sql,
  type SQL,
  type SQLWrapper,
} from 'drizzle-orm';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';

import type { ObjectiveKey } from '../objectiveBook/type';
import type { IntelligenceModel } from './model';

type Tables = IntelligenceModel['sqlite'];
type Columns<K extends keyof Tables> = Tables[K];
type Criteria<K extends keyof Tables> = (table: Columns<K>) => { where?: SQL; order?: SQLWrapper[]; limit?: number };

export function matches(t: Columns<'objectives' | 'revisions' | 'readings'>, key: ObjectiveKey) {
  return and(eq(t.owner_type, key.ownerType), eq(t.owner_id, key.ownerId), eq(t.objective_id, key.objectiveId));
}

export function store(tx: ScopedPoDbTransaction) {
  const { db, tables } = tx.query<IntelligenceModel>('intelligence');
  async function list<K extends keyof Tables>(name: K, criteria?: Criteria<K>): Promise<Tables[K]['$inferSelect'][]> {
    const { where, order = [], limit } = criteria?.(tables[name]) ?? {};
    const query = db
      .select()
      .from(tables[name])
      .where(where)
      .orderBy(...order.map((field) => field.getSQL()));
    return (await (limit === undefined ? query : query.limit(limit))) as Tables[K]['$inferSelect'][];
  }
  async function first<K extends keyof Tables>(
    name: K,
    criteria: Criteria<K>,
  ): Promise<Tables[K]['$inferSelect'] | undefined> {
    return (await list(name, (t) => ({ ...criteria(t), limit: 1 }))).at(0);
  }
  async function insert<K extends keyof Tables>(name: K, value: Tables[K]['$inferInsert'], ignoreConflict = false) {
    const query = db.insert(tables[name] as SQLiteTable).values(value);
    await (ignoreConflict ? query.onConflictDoNothing() : query);
  }
  async function update<K extends keyof Tables>(
    name: K,
    value: { [P in keyof Tables[K]['$inferInsert']]?: Tables[K]['$inferInsert'][P] | SQL },
    filter: (t: Columns<K>) => SQL | undefined,
  ) {
    const where = filter(tables[name]);
    if (!where) throw new Error('Missing update predicate');
    await db
      .update(tables[name] as SQLiteTable)
      .set(value)
      .where(where);
  }
  return { list, first, insert, update };
}
function sameKey(a: Columns<'objectives' | 'readings'>, b: Columns<'revisions' | 'readings'>) {
  return and(eq(a.owner_type, b.owner_type), eq(a.owner_id, b.owner_id), eq(a.objective_id, b.objective_id));
}
export async function currentRevisions(
  tx: ScopedPoDbTransaction,
  key?: ObjectiveKey | Pick<ObjectiveKey, 'ownerType' | 'ownerId'>,
) {
  const b = tx.query<IntelligenceModel>('intelligence');
  const { objectives: o, revisions: r } = b.tables;
  const join = and(sameKey(o, r), eq(o.revision, r.revision));
  const where =
    key && 'objectiveId' in key
      ? matches(o, key)
      : and(isNull(o.retired_at), key && eq(o.owner_type, key.ownerType), key && eq(o.owner_id, key.ownerId));
  return b.db
    .select({ ...getTableColumns(b.tables.revisions), retired_at: b.tables.objectives.retired_at })
    .from(b.tables.objectives)
    .innerJoin(b.tables.revisions, join)
    .where(where)
    .orderBy(o.owner_type.getSQL(), o.owner_id.getSQL(), o.objective_id.getSQL());
}
export async function childRevisions(tx: ScopedPoDbTransaction, key: ObjectiveKey) {
  const b = tx.query<IntelligenceModel>('intelligence');
  const { objectives: o, revisions: r } = b.tables;
  const where = and(
    eq(r.parent_owner_type, key.ownerType),
    eq(r.parent_owner_id, key.ownerId),
    eq(r.parent_objective_id, key.objectiveId),
  );
  const next_at = sql<
    number | null
  >`(select min(n.created_at) from ${r} n where n.owner_type=${r.owner_type} and n.owner_id=${r.owner_id} and n.objective_id=${r.objective_id} and n.revision>${r.revision})`;
  return b.db
    .select({ ...getTableColumns(b.tables.revisions), retired_at: b.tables.objectives.retired_at, next_at })
    .from(b.tables.revisions)
    .innerJoin(b.tables.objectives, sameKey(o, r))
    .where(where)
    .orderBy(r.owner_type.getSQL(), r.owner_id.getSQL(), r.objective_id.getSQL(), r.revision.getSQL());
}
export async function pendingReadings(tx: ScopedPoDbTransaction) {
  const b = tx.query<IntelligenceModel>('intelligence');
  const { objectives: o, revisions: r, readings: d } = b.tables;
  const join = and(sameKey(d, r), eq(d.revision, r.revision));
  const where = and(
    inArray(d.proof, ['claimed', 'entered']),
    isNull(d.replaced_by),
    lt(d.recorded_at, d.period_end),
    isNull(o.retired_at),
  );
  const { measure, unit, time_zone } = b.tables.revisions;
  return b.db
    .select({ ...getTableColumns(b.tables.readings), measure, unit, time_zone })
    .from(b.tables.readings)
    .innerJoin(b.tables.revisions, join)
    .innerJoin(b.tables.objectives, sameKey(o, d))
    .where(where)
    .orderBy(desc(d.recorded_at).getSQL(), d.reading_id.getSQL());
}
export async function trimViews(tx: ScopedPoDbTransaction, position: string, view: string, version: number) {
  const b = tx.query<IntelligenceModel>('intelligence');
  const t = b.tables.views;
  const where = and(eq(t.position_id, position), eq(t.view_id, view), lte(t.version, version));
  await b.db.delete(b.tables.views).where(where);
}
export async function advanceGeneration(tx: ScopedPoDbTransaction, partition: string) {
  const b = tx.query<IntelligenceModel>('intelligence');
  const t = b.tables.graph_generations;
  const row = { partition_id: partition, generation: 1 };
  const set = { generation: sql`${t.generation}+1` };
  await b.db
    .insert(b.tables.graph_generations)
    .values(row)
    .onConflictDoUpdate({ target: b.tables.graph_generations.partition_id, set });
}
export async function saveCoverage(
  tx: ScopedPoDbTransaction,
  row: Tables['graph_sources']['$inferInsert'],
  ready: boolean,
) {
  const b = tx.query<IntelligenceModel>('intelligence');
  const set = { coverage: row.coverage, ...(ready ? { generation: row.generation } : {}) };
  const t = b.tables.graph_sources;
  await b.db
    .insert(t)
    .values(row)
    .onConflictDoUpdate({ target: [t.partition_id, t.source_id], set });
}
export async function clearOld(
  tx: ScopedPoDbTransaction,
  name: 'graph_nodes' | 'graph_edges',
  partition: string,
  source: string,
  generation: number,
) {
  const b = tx.query<IntelligenceModel>('intelligence');
  const t = b.tables[name];
  const where = and(eq(t.partition_id, partition), eq(t.source_id, source), ne(t.generation, generation));
  await b.db.delete(b.tables[name]).where(where);
}
export async function graphRecords(tx: ScopedPoDbTransaction, partition: string, generation: number) {
  const b = tx.query<IntelligenceModel>('intelligence');
  const { graph_nodes: n, graph_edges: e } = b.tables;
  const filter = (t: typeof n | typeof e) => and(eq(t.partition_id, partition), eq(t.generation, generation));
  return b.db
    .select()
    .from(b.tables.graph_nodes)
    .where(filter(n))
    .unionAll(b.db.select().from(b.tables.graph_edges).where(filter(e)))
    .orderBy(n.source_id.getSQL(), n.ordinal.getSQL());
}
export async function currentFindings(tx: ScopedPoDbTransaction, partition: string) {
  const b = tx.query<IntelligenceModel>('intelligence');
  const { graph_generations: g, graph_findings: f } = b.tables;
  const join = and(eq(g.partition_id, f.partition_id), eq(g.generation, f.generation));
  return b.db
    .select({ payload: b.tables.graph_findings.payload })
    .from(b.tables.graph_findings)
    .innerJoin(b.tables.graph_generations, join)
    .where(eq(f.partition_id, partition))
    .orderBy(f.source_id.getSQL(), f.ordinal.getSQL());
}
