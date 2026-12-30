import type { DbExecutor } from '@agimon-ai/po-contract/db';
import { executorQuery } from '@agimon-ai/po-db/drizzle';
import { and, desc, eq, isNull, lt, lte, or, type SQL } from 'drizzle-orm';

import type { SessionRemovalModel } from './model';

export const SESSION_REMOVAL_OWNER = '@agimon-ai/po-cli';
export const SESSION_REMOVAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_REMOVAL_CLAIM_TTL_MS = 10 * 60 * 1000;
type Row = SessionRemovalModel['sqlite']['entries']['$inferSelect'];
export type RemovedSessionEntry = Pick<Row, 'sessionId' | 'workspaceId' | 'name' | 'firstMessage' | 'createdAt'>;
export type RemovedSessionRow = RemovedSessionEntry & Pick<Row, 'removedAt' | 'purgeAfter'>;

// The executor can be pinned to a host transaction. Never open a nested transaction here.
function queries(tx: DbExecutor) {
  const { db, tables } = executorQuery<SessionRemovalModel>(tx, SESSION_REMOVAL_OWNER, 'sessionRemoval');
  const t = tables.entries;
  return {
    t,
    select: (where: SQL | undefined) => db.select().from(t).where(where),
    ids: (where: SQL | undefined) => db.select({ sessionId: t.sessionId }).from(t).where(where),
    list: (where: SQL | undefined) => db.select().from(t).where(where).orderBy(desc(t.removedAt)),
    due: (where: SQL | undefined) =>
      db.select({ sessionId: t.sessionId }).from(t).where(where).orderBy(t.purgeAfter, t.sessionId).limit(50),
    insert: (row: Row) => db.insert(t).values(row).onConflictDoNothing().returning(),
    update: (where: SQL | undefined, patch: Partial<Row>) => db.update(t).set(patch).where(where).returning(),
    remove: (where: SQL | undefined) => db.delete(t).where(where).returning(),
  };
}
export function removalTransaction(tx: DbExecutor, homeScope: string, now: () => number) {
  const q = queries(tx);
  const { t } = q;
  const home = eq(t.homeScope, homeScope);
  const key = (id: string) => and(home, eq(t.sessionId, id));
  const owned = (id: string, claim: number) => and(key(id), eq(t.claimedAt, claim));
  const available = (at: number) =>
    and(home, lte(t.purgeAfter, at), or(isNull(t.claimedAt), lt(t.claimedAt, at - SESSION_REMOVAL_CLAIM_TTL_MS)));
  const restorable = (workspace: string, id: string) =>
    and(key(id), eq(t.workspaceId, workspace), isNull(t.claimedAt), isNull(t.cleanup));
  return {
    async mark(entry: RemovedSessionEntry, snapshot: string | null = null) {
      const removedAt = now();
      return (
        (
          await q.insert({
            ...entry,
            homeScope,
            removedAt,
            purgeAfter: removedAt + SESSION_REMOVAL_RETENTION_MS,
            claimedAt: null,
            snapshot,
            cleanup: null,
          })
        ).length === 1
      );
    },
    async ids() {
      return new Set((await q.ids(home)).map((r) => r.sessionId));
    },
    async list(workspace: string): Promise<RemovedSessionRow[]> {
      const rows = await q.list(and(home, eq(t.workspaceId, workspace)));
      return rows.map(({ sessionId, workspaceId, name, firstMessage, createdAt, removedAt, purgeAfter }) => ({
        sessionId,
        workspaceId,
        name,
        firstMessage,
        createdAt,
        removedAt,
        purgeAfter,
      }));
    },
    async snapshot(workspace: string, id: string) {
      return (await q.select(restorable(workspace, id)))[0]?.snapshot;
    },
    async restore(workspace: string, id: string, snapshot?: string) {
      return (
        (await q.remove(and(restorable(workspace, id), snapshot === undefined ? undefined : eq(t.snapshot, snapshot))))
          .length === 1
      );
    },
    async claim(id: string) {
      const at = now();
      return (await q.update(and(key(id), available(at)), { claimedAt: at }))[0]?.claimedAt ?? undefined;
    },
    async release(id: string, claim: number, busy = false) {
      await q.update(owned(id, claim), { claimedAt: null, ...(busy ? { cleanup: null } : {}) });
    },
    async cleanup(id: string, claim: number) {
      const [row] = await q.select(owned(id, claim));
      if (!row) throw new Error('Lost removal claim');
      return row.cleanup;
    },
    async checkpoint(id: string, claim: number, cleanup: string) {
      if (!(await q.update(owned(id, claim), { cleanup })).length) throw new Error('Lost removal claim');
    },
    async done(id: string, claim: number) {
      return (await q.remove(owned(id, claim))).length === 1;
    },
    async due() {
      return (await q.due(available(now()))).map((r) => r.sessionId);
    },
  };
}
