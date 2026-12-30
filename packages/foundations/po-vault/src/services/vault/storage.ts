import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { and, eq, gt, isNull, lte, notExists } from 'drizzle-orm';

import { VAULT_META_CHECK } from '../../constants/vault';
import type { SealedBox } from '../vaultCrypto/type';
import type { VaultModel } from './model';
export function storage(scope: ScopedPoDbTransaction) {
  const q = scope.query<VaultModel>('vault');
  const { db, tables: t } = q;
  const entry = (namespace: string, key: string) => and(eq(t.entries.namespace, namespace), eq(t.entries.key, key));
  const tombstone = (namespace: string, key: string) => and(eq(t.deleted.namespace, namespace), eq(t.deleted.key, key));
  const owned = (name: string, owner: string) => and(eq(t.lease.name, name), eq(t.lease.owner, owner));
  return {
    /** The stored name of an entry's lease. SQLite rows already use a NUL, which PostgreSQL text cannot hold. */
    leaseName: (namespace: string, key: string): string =>
      q.variant({ sqlite: () => `${namespace}\0${key}`, postgres: () => JSON.stringify([namespace, key]) }),
    async readMeta(name: string) {
      const where = eq(t.meta.name, name);
      return (await db.select().from(t.meta).where(where))[0]?.value;
    },
    async insertMeta(name: string, value: Uint8Array) {
      const row = { name, value };
      await db.insert(t.meta).values(row).onConflictDoNothing();
    },
    async missingCheck() {
      const where = eq(t.meta.name, VAULT_META_CHECK);
      return (
        (
          await db
            .select({ key: t.entries.key })
            .from(t.entries)
            .where(notExists(db.select().from(t.meta).where(where)))
            .limit(1)
        ).length > 0
      );
    },
    async acquire(name: string, owner: string, at: number, ttl: number) {
      const set = { owner, expires_at: at + ttl };
      const row = { name, ...set };
      const setWhere = lte(t.lease.expires_at, at);
      return (
        (await db.insert(t.lease).values(row).onConflictDoUpdate({ target: t.lease.name, set, setWhere }).returning())
          .length > 0
      );
    },
    async renew(name: string, owner: string, at: number, ttl: number) {
      const set = { expires_at: at + ttl };
      const where = and(owned(name, owner), gt(t.lease.expires_at, at));
      return (await db.update(t.lease).set(set).where(where).returning())[0];
    },
    async release(name: string, owner: string) {
      const where = owned(name, owner);
      await db.delete(t.lease).where(where);
    },
    async fence(name: string, owner: string) {
      const where = owned(name, owner);
      return (
        await q.variant({
          default: () => db.select().from(t.lease).where(where),
          postgres: ({ db, tables }) => db.select().from(tables.lease).where(where).for('update'),
        })
      )[0];
    },
    async get(namespace: string, key: string) {
      const where = entry(namespace, key);
      return (await db.select().from(t.entries).where(where))[0];
    },
    async deleted(namespace: string, key: string) {
      const where = tombstone(namespace, key);
      return (await db.select().from(t.deleted).where(where))[0];
    },
    async redeem(namespace: string, key: string) {
      const where = entry(namespace, key);
      await db.update(t.entries).set({ redeeming: 1 }).where(where);
    },
    async put(
      namespace: string,
      key: string,
      revision: number,
      updated_at: number,
      box: SealedBox,
      replaceDeleted: boolean,
    ) {
      const set = {
        revision,
        updated_at,
        iv: box.iv,
        tag: box.tag,
        ciphertext: box.ciphertext,
        redeeming: 0,
        removal_id: null,
        undo_until: null,
      };
      const row = { namespace, key, ...set };

      await db
        .insert(t.entries)
        .values(row)
        .onConflictDoUpdate({ target: [t.entries.namespace, t.entries.key], set });
      if (replaceDeleted) await db.delete(t.deleted).where(tombstone(namespace, key));
    },
    async remove(namespace: string, key: string, revision: number) {
      const row = { namespace, key, revision };

      await db
        .insert(t.deleted)
        .values(row)
        .onConflictDoUpdate({ target: [t.deleted.namespace, t.deleted.key], set: { revision } });
      await db.delete(t.entries).where(entry(namespace, key));
    },
    async list() {
      return await db
        .select({
          namespace: t.entries.namespace,
          key: t.entries.key,
          revision: t.entries.revision,
          updated_at: t.entries.updated_at,
          removal_id: t.entries.removal_id,
          undo_until: t.entries.undo_until,
        })
        .from(t.entries)
        .orderBy(t.entries.namespace, t.entries.key);
    },
    async schedule(namespace: string, key: string, revision: number, id: string, undoUntil: number) {
      const where = and(entry(namespace, key), eq(t.entries.revision, revision), isNull(t.entries.removal_id));
      const set = { removal_id: id, undo_until: undoUntil };
      const updated = await db.update(t.entries).set(set).where(where).returning({ id: t.entries.removal_id });
      return updated.length ? { id, undoUntil } : undefined;
    },
    async undo(namespace: string, key: string, revision: number, id: string, at: number) {
      const where = and(
        entry(namespace, key),
        eq(t.entries.revision, revision),
        eq(t.entries.removal_id, id),
        gt(t.entries.undo_until, at),
      );
      const set = { removal_id: null, undo_until: null };
      return (await db.update(t.entries).set(set).where(where).returning({ revision: t.entries.revision })).length > 0;
    },
  };
}
