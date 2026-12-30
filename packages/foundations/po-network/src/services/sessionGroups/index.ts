import { and, count, eq, inArray } from 'drizzle-orm';

import { SessionGroupRevisionError } from '../../dataTypes/SessionGroupRevisionError';
import { networkDrizzle } from '../networkDatabase';
import {
  type SessionCommunicationGroup,
  type SessionGroupMutation,
  type SessionGroupStore,
  type SessionGroupStoreOptions,
} from './type';

type GroupDatabase = ReturnType<typeof networkDrizzle>;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const REFERENCE_PATTERN = /^peer\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

function validateGroupId(value: string): void {
  if (!ID_PATTERN.test(value)) throw new TypeError('Session group IDs must be safe opaque IDs.');
}

function validateReference(value: string): void {
  if (!REFERENCE_PATTERN.test(value))
    throw new TypeError(`Session group member '${value}' is not a qualified reference.`);
}

async function readGroup(database: GroupDatabase, groupId: string): Promise<SessionCommunicationGroup | undefined> {
  const { groups: g, enrollments: m } = database.tables;
  const [row] = await database.db.select().from(g).where(eq(g.group_id, groupId));
  if (!row) return undefined;
  const members = await database.db
    .select({ memberReference: m.member_reference })
    .from(m)
    .where(eq(m.group_id, groupId))
    .orderBy(m.member_reference);
  return Object.freeze({
    id: row.group_id,
    ownerAuthority: row.owner_authority,
    revision: Number(row.revision),
    members: Object.freeze(members.map((member) => member.memberReference)),
  });
}

/** Opens a revisioned registry for communication-only group membership. */
export async function createSessionGroupStore(options: SessionGroupStoreOptions): Promise<SessionGroupStore> {
  const database = networkDrizzle(options.connection);
  const enroll = async (transaction: GroupDatabase, groupId: string, members: readonly string[]): Promise<void> => {
    for (const member of new Set(members)) {
      validateReference(member);
      if (options.validateEnrollment?.(groupId, member) === false)
        throw new Error(`Session group enrollment policy rejected '${member}'.`);
      await transaction.db
        .insert(transaction.tables.enrollments)
        .values({ group_id: groupId, member_reference: member })
        .onConflictDoNothing();
    }
  };

  return {
    async create(groupId, ownerAuthority, members) {
      validateGroupId(groupId);
      if (!ownerAuthority.trim()) throw new TypeError('Session group owner authority is required.');
      return options.connection.transaction(async (tx) => {
        const transaction = networkDrizzle(tx);
        const { db, tables } = transaction;
        await db.insert(tables.groups).values({ group_id: groupId, owner_authority: ownerAuthority, revision: 1 });
        await enroll(transaction, groupId, members);
        return (await readGroup(transaction, groupId))!;
      });
    },
    async mutate(mutation: SessionGroupMutation) {
      return options.connection.transaction(async (tx) => {
        const transaction = networkDrizzle(tx);
        const { db, tables } = transaction;
        const current = await readGroup(transaction, mutation.groupId);
        if (!current) throw new Error(`Session group '${mutation.groupId}' does not exist.`);
        if (
          mutation.authority !== current.ownerAuthority &&
          options.authorizeManagement?.(mutation.authority, current) !== true
        ) {
          throw new Error(`Authority '${mutation.authority}' cannot manage Session group '${mutation.groupId}'.`);
        }
        if (mutation.expectedRevision !== current.revision)
          throw new SessionGroupRevisionError({
            groupId: mutation.groupId,
            expected: mutation.expectedRevision,
            actual: current.revision,
          });
        await enroll(transaction, mutation.groupId, mutation.add ?? []);
        for (const member of new Set(mutation.remove ?? [])) {
          validateReference(member);
          const m = tables.enrollments;
          await db.delete(m).where(and(eq(m.group_id, mutation.groupId), eq(m.member_reference, member)));
        }
        const g = tables.groups;
        const [changed] = await db
          .update(g)
          .set({ revision: current.revision + 1 })
          .where(and(eq(g.group_id, mutation.groupId), eq(g.revision, current.revision)))
          .returning({ revision: g.revision });
        if (!changed) throw new Error('Concurrent session group change.');
        return (await readGroup(transaction, mutation.groupId))!;
      });
    },
    get: (groupId) => readGroup(database, groupId),
    async groupsFor(memberReference) {
      validateReference(memberReference);
      const m = database.tables.enrollments;
      const rows = await database.db
        .select({ groupId: m.group_id })
        .from(m)
        .where(eq(m.member_reference, memberReference))
        .orderBy(m.group_id);
      const groups: SessionCommunicationGroup[] = [];
      for (const row of rows) {
        const group = await readGroup(database, row.groupId);
        if (group) groups.push(group);
      }
      return groups;
    },
    async canMessage(groupId, sourceReference, targetReference) {
      validateReference(sourceReference);
      validateReference(targetReference);
      const m = database.tables.enrollments;
      const [row] = await database.db
        .select({ count: count() })
        .from(m)
        .where(and(eq(m.group_id, groupId), inArray(m.member_reference, [sourceReference, targetReference])));
      return Number(row?.count ?? 0) === (sourceReference === targetReference ? 1 : 2);
    },
    close: async () => {},
  };
}

export {
  type SessionCommunicationGroup,
  type SessionGroupMutation,
  type SessionGroupStore,
  type SessionGroupStoreOptions,
} from './type';
