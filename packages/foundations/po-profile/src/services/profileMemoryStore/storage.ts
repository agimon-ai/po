import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { and, desc, eq, gt, lt, or, sql } from 'drizzle-orm';

import { MEMORY_EXCERPT_MAX, MEMORY_LIMIT_DEFAULT } from '../../constants/profileMemory';
import type { ProfileModel } from './model';

type Tables = ProfileModel['sqlite'];
export function storage(scope: ScopedPoDbTransaction) {
  const q = scope.query<ProfileModel>('profile');
  const { db, tables: t } = q;
  const { entries: e, people: p, sources: s, epochs } = t;
  const group = (kind: string, profile: string) => and(eq(e.scope, kind), eq(e.profile, profile));
  const bySource = (profile: string, key: string) => and(eq(s.profile, profile), eq(s.source_key, key));
  function hit<E extends Tables['entries'] | ProfileModel['postgres']['entries']>(
    e: E,
  ): Pick<E, 'seq' | 'id' | 'title' | 'revision' | 'origin' | 'updated_at'> & {
    excerpt: ReturnType<typeof sql<string>>;
  } {
    return {
      seq: e.seq,
      id: e.id,
      title: e.title,
      excerpt: sql<string>`substr(${e.body},1,${MEMORY_EXCERPT_MAX})`,
      revision: e.revision,
      origin: e.origin,
      updated_at: e.updated_at,
    };
  }
  return {
    async person(bucket: string) {
      const where = eq(p.bucket, bucket);
      return (await db.select().from(t.people).where(where))[0];
    },
    async findPerson(id: string, includeAvatar: boolean) {
      const where = eq(p.id, id);
      return (
        await db
          .select({
            bucket: t.people.bucket,
            id: t.people.id,
            name: t.people.name,
            role: t.people.role,
            objective: t.people.objective,
            about_me: t.people.about_me,
            revision: t.people.revision,
            avatar: includeAvatar ? t.people.avatar : sql<null>`NULL`,
          })
          .from(t.people)
          .where(where)
      )[0];
    },
    async addPerson(bucket: string, id: string) {
      return (await db.insert(t.people).values({ bucket, id }).returning())[0]!;
    },
    async updatePerson(bucket: string, set: Partial<Tables['people']['$inferInsert']>) {
      const where = eq(p.bucket, bucket);
      return (await db.update(t.people).set(set).where(where).returning())[0]!;
    },
    async findRow(kind: string, profile: string, id: string) {
      const where = and(group(kind, profile), eq(e.id, id));
      return (await db.select().from(t.entries).where(where))[0];
    },
    async epoch(profile: string) {
      const where = eq(epochs.profile, profile);
      return (await db.select().from(t.epochs).where(where))[0]?.epoch ?? 0;
    },
    async advance(profile: string) {
      const set = { epoch: sql`${epochs.epoch}+1` };
      await db.insert(t.epochs).values({ profile, epoch: 1 }).onConflictDoUpdate({ target: t.epochs.profile, set });
    },
    async source(profile: string, key: string) {
      const where = bySource(profile, key);
      return (await db.select().from(t.sources).where(where))[0];
    },
    async updateSource(profile: string, key: string, set: Partial<Tables['sources']['$inferInsert']>) {
      const where = bySource(profile, key);
      await db.update(t.sources).set(set).where(where);
    },
    async initSource(profile: string, source_key: string, cursor: string, last_run_at: number) {
      const row = { profile, source_key, cursor, last_run_at };
      return (await db.insert(t.sources).values(row).onConflictDoNothing().returning()).length > 0;
    },
    async withdraw(profile: string, erase: boolean) {
      if (erase) {
        const where = group('profile', profile);
        await db.delete(t.entries).where(where);
      }
      const where = eq(s.profile, profile);
      await db.delete(t.sources).where(where);
    },
    async page(profile: string, after: number) {
      const where = and(group('profile', profile), gt(e.seq, after));
      return await db
        .select()
        .from(t.entries)
        .where(where)
        .orderBy(t.entries.seq)
        .limit(MEMORY_LIMIT_DEFAULT + 1);
    },
    async search(kind: string, profile: string, match: string, limit: number) {
      const where = group(kind, profile);
      return q.variant({
        postgres: ({ db, tables: t }) => {
          const query = sql`plainto_tsquery('simple',${match})`;
          return db
            .select(hit(t.entries))
            .from(t.entries)
            .where(and(where, sql`search_vector @@ ${query}`))
            .orderBy(sql`ts_rank(search_vector,${query}) DESC`, desc(e.seq))
            .limit(limit);
        },
        sqlite: ({ db, tables: t }) => {
          const fts = sql.identifier(scope.prefix + '_memory_fts');
          return db
            .select(hit(t.entries))
            .from(t.entries)
            .innerJoin(sql`${fts}`, sql`${e.seq}=${fts}.rowid`)
            .where(and(where, sql`${fts} MATCH ${match}`))
            .orderBy(sql`bm25(${fts})`, desc(e.seq))
            .limit(limit);
        },
      });
    },
    async list(kind: string, profile: string, at: number | null, seq: number | null, limit: number) {
      const where = and(
        group(kind, profile),
        at === null || seq === null ? undefined : or(lt(e.updated_at, at), and(eq(e.updated_at, at), lt(e.seq, seq))),
      );
      return await db
        .select(hit(t.entries))
        .from(t.entries)
        .where(where)
        .orderBy(desc(e.updated_at), desc(e.seq))
        .limit(limit);
    },
    async add(row: Tables['entries']['$inferInsert']) {
      return (await db.insert(t.entries).values(row).returning())[0]!;
    },
    async edit(kind: string, profile: string, id: string, values: Partial<Tables['entries']['$inferInsert']>) {
      const where = and(group(kind, profile), eq(e.id, id));
      const set = { ...values, revision: sql`${e.revision}+1` };
      return (await db.update(t.entries).set(set).where(where).returning())[0]!;
    },
    async remove(kind: string, profile: string, id: string) {
      const where = and(group(kind, profile), eq(e.id, id));
      await db.delete(t.entries).where(where);
    },
    async extracted(profile: string, key: string) {
      const where = and(group('profile', profile), eq(e.origin, 'extracted'), eq(e.source_key, key));
      return (await db.select({ id: t.entries.id }).from(t.entries).where(where))[0];
    },
  };
}
