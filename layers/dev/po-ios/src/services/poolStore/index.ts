import { and, count, eq, gt, inArray, isNull, lt, min, or, sql, type SQL } from 'drizzle-orm';

import { storage } from './storage';
import type { DeviceRow, NewLease, PoolDatabase, PoolStore } from './type';

export function installedBundles(row: Pick<DeviceRow, 'installed_json'> | undefined): string[] {
  try {
    const parsed: unknown = JSON.parse(row?.installed_json ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

const leaseValues = (udid: string, lease: NewLease) => ({
  udid,
  lease_id: lease.leaseId,
  owner_root: lease.owner,
  server_id: lease.serverId,
  label: lease.label,
  acquired_at: lease.now,
  last_used_at: lease.now,
});
export function createPoolStore(database: PoolDatabase): PoolStore {
  const {
    db,
    tables: { device: d, lease: l, server: s, waiter: w, lock, sensitive_device: sensitive },
  } = storage(database);
  // Each admission runs inside the adapter's serializable retry boundary.
  const transaction = <T>(fn: (query: typeof db) => Promise<T>) => database.transaction((tx) => fn(storage(tx).db));
  const booted = inArray(d.state, ['creating', 'booting', 'booted', 'shutting_down', 'erasing', 'unknown']);
  const unleased = sql`udid not in (select udid from ${l})`;
  const free = and(eq(d.dirty, 0), isNull(d.claimed_by));
  const warm = and(free, eq(d.state, 'booted'), unleased);
  const room = (cap: number) =>
    sql`(select count(*) from ${d} where ${booted}) < (select coalesce(min(max_booted),${cap}) from ${s}) and (select count(*) from ${d} where ${booted}) < ${cap}`;
  const candidate = (where: SQL | undefined) =>
    sql`udid = (select udid from ${d} where ${where} order by last_used_at limit 1)`;
  const shutdown = (serverId: string, now?: number, idleBefore?: number, minBooted?: number) =>
    transaction(async (q) => {
      const [row] = await q
        .update(d)
        .set({ state: 'shutting_down', claimed_by: serverId, last_used_at: now })
        .where(
          and(
            candidate(and(warm, idleBefore === undefined ? undefined : lt(d.last_used_at, idleBefore))),
            minBooted === undefined ? undefined : sql`(select count(*) from ${d} where state='booted') > ${minBooted}`,
          ),
        )
        .returning({ udid: d.udid });
      return row?.udid;
    });
  const updateInstalled = (udid: string, change: (list: string[]) => string[]) =>
    transaction(async (q) => {
      const [row] = await q.select({ installed_json: d.installed_json }).from(d).where(eq(d.udid, udid));
      if (row)
        await q
          .update(d)
          .set({ installed_json: JSON.stringify(change(installedBundles(row))) })
          .where(eq(d.udid, udid));
    });
  return {
    async suppressCapture(udid) {
      await db.insert(sensitive).values({ udid }).onConflictDoNothing();
    },
    async isCaptureSuppressed(udid) {
      return (await db.select().from(sensitive).where(eq(sensitive.udid, udid))).length > 0;
    },
    async clearCaptureSuppression(udid) {
      await db.delete(sensitive).where(eq(sensitive.udid, udid));
    },
    async registerServer(server) {
      const { heartbeat_at, max_booted } = server;
      await db.insert(s).values(server).onConflictDoUpdate({ target: s.server_id, set: { heartbeat_at, max_booted } });
    },
    async heartbeat(id, now) {
      await db.update(s).set({ heartbeat_at: now }).where(eq(s.server_id, id));
    },
    listServers: async () => db.select().from(s).orderBy(s.server_id),
    reapServer: (id) =>
      transaction(async (q) => {
        await q
          .update(d)
          .set({ dirty: 1, needs_erase: 1 })
          .where(inArray(d.udid, q.select({ udid: l.udid }).from(l).where(eq(l.server_id, id))));
        await q.delete(l).where(eq(l.server_id, id));
        await q.delete(w).where(eq(w.server_id, id));
        await q.delete(d).where(and(eq(d.claimed_by, id), eq(d.state, 'creating')));
        await q
          .update(d)
          .set({
            state: sql`case when state in ('booting','shutting_down','erasing') then 'unknown' else state end`,
            claimed_by: null,
            dirty: 1,
            needs_erase: 1,
          })
          .where(eq(d.claimed_by, id));
        await q.delete(s).where(eq(s.server_id, id));
      }),
    listDevices: async () => db.select().from(d).orderBy(d.created_at, d.udid),
    getDevice: async (udid) => (await db.select().from(d).where(eq(d.udid, udid)))[0],
    bootedCount: async () => (await db.select({ n: count() }).from(d).where(booted))[0]?.n ?? 0,
    effectiveCap: async (fallback) => (await db.select({ n: min(s.max_booted) }).from(s))[0]?.n ?? fallback,
    claimCreate: (input) =>
      transaction(async (q) => {
        const rows = await q
          .insert(d)
          .select(
            sql`select ${input.placeholder},${input.name},${input.spec.deviceType},${input.spec.runtime},'creating',0,0,${input.serverId},'[]',${input.now},${input.now} where (select count(*) from ${d}) < ${input.maxDevices} and ${room(input.cap)}`,
          )
          .returning({ udid: d.udid });
        return rows.length > 0;
      }),
    async adoptCreated(placeholder, udid) {
      await db
        .update(d)
        .set({ udid, state: 'booting' })
        .where(and(eq(d.udid, placeholder), eq(d.state, 'creating')));
    },
    claimBoot: (input) =>
      transaction(
        async (q) =>
          (
            await q
              .update(d)
              .set({ state: 'booting', claimed_by: input.serverId, last_used_at: input.now })
              .where(
                and(
                  sql`udid=(select udid from ${d} where state='shutdown' and dirty=0 and claimed_by is null and device_type=${input.spec.deviceType} and runtime=${input.spec.runtime} order by needs_erase,last_used_at desc limit 1)`,
                  room(input.cap),
                ),
              )
              .returning()
          )[0],
      ),
    finishBoot: (udid, lease) =>
      transaction(async (q) => {
        await q
          .update(d)
          .set({ state: 'booted', claimed_by: null, dirty: 0, needs_erase: 0, last_used_at: lease.now })
          .where(eq(d.udid, udid));
        const [row] = await q.insert(l).values(leaseValues(udid, lease)).returning();
        if (!row) throw new Error(`Could not lease ${udid}.`);
        return row;
      }),
    claimEvict: (serverId, now) => shutdown(serverId, now),
    claimIdleShutdown: (id, before, minBooted) => shutdown(id, undefined, before, minBooted),
    claimDirty: (id, udid) =>
      transaction(
        async (q) =>
          (
            await q
              .update(d)
              .set({ claimed_by: id })
              .where(
                candidate(
                  and(
                    eq(d.dirty, 1),
                    isNull(d.claimed_by),
                    inArray(d.state, ['booted', 'shutdown']),
                    unleased,
                    udid === undefined ? undefined : eq(d.udid, udid),
                  ),
                ),
              )
              .returning()
          )[0],
      ),
    claimUnknown: (id) =>
      transaction(
        async (q) =>
          (
            await q
              .update(d)
              .set({ claimed_by: id, state: 'erasing' })
              .where(candidate(and(eq(d.state, 'unknown'), isNull(d.claimed_by))))
              .returning()
          )[0],
      ),
    async settle(udid, value) {
      await db
        .update(d)
        .set({
          state: value.state,
          dirty: Number(value.dirty),
          needs_erase: Number(value.needsErase),
          claimed_by: null,
          last_used_at: value.now,
          installed_json: JSON.stringify(value.installed),
        })
        .where(eq(d.udid, udid));
    },
    async syncState(row, state) {
      await db
        .update(d)
        .set({ state })
        .where(
          and(eq(d.udid, row.udid), eq(d.state, row.state), eq(d.last_used_at, row.last_used_at), isNull(d.claimed_by)),
        );
    },
    deleteDevice: (udid) =>
      transaction(async (q) => {
        await q.delete(l).where(eq(l.udid, udid));
        await q.delete(d).where(eq(d.udid, udid));
      }),
    recordInstalled: (udid, id) => updateInstalled(udid, (list) => (list.includes(id) ? list : [...list, id])),
    forgetInstalled: (udid, id) => updateInstalled(udid, (list) => list.filter((item) => item !== id)),
    leaseWarm: (spec, lease) =>
      transaction(
        async (q) =>
          (
            await q
              .insert(l)
              .select(
                sql`select ${lease.leaseId},udid,${lease.owner},${lease.serverId},${lease.label},${lease.now},${lease.now},'simulator' from ${d} where ${warm} and needs_erase=0 and device_type=${spec.deviceType} and runtime=${spec.runtime} order by last_used_at desc limit 1`,
              )
              .onConflictDoNothing({ target: l.udid })
              .returning()
          )[0],
      ),
    getLease: async (id) => (await db.select().from(l).where(eq(l.lease_id, id)))[0],
    leasesOf: async (owner) => db.select().from(l).where(eq(l.owner_root, owner)).orderBy(l.acquired_at, l.lease_id),
    allLeases: async () => db.select().from(l).orderBy(l.acquired_at, l.lease_id),
    async touchLease(id, now) {
      await db.update(l).set({ last_used_at: now }).where(eq(l.lease_id, id));
    },
    release: (id, erase, now) =>
      transaction(async (q) => {
        const [row] = await q.delete(l).where(eq(l.lease_id, id)).returning();
        if (row)
          await q
            .update(d)
            .set({ dirty: 1, needs_erase: erase ? 1 : d.needs_erase, last_used_at: now })
            .where(eq(d.udid, row.udid));
        return row?.udid;
      }),
    leasePhone: async (udid, lease) =>
      (
        await db
          .insert(l)
          .values({ ...leaseValues(udid, lease), kind: 'device' })
          .onConflictDoNothing({ target: l.udid })
          .returning()
      )[0],
    async acquireLock(name, owner, expires_at, now) {
      return (
        (
          await db
            .insert(lock)
            .values({ name, owner, expires_at })
            .onConflictDoUpdate({
              target: lock.name,
              set: { owner, expires_at },
              setWhere: or(lt(lock.expires_at, now), eq(lock.owner, owner)),
            })
            .returning()
        )[0]?.owner === owner
      );
    },
    async releaseLock(name, owner) {
      await db.delete(lock).where(and(eq(lock.name, name), eq(lock.owner, owner)));
    },
    async enqueue(owner_root, server_id, expires_at) {
      const [row] = await db.insert(w).values({ owner_root, server_id, expires_at }).returning();
      if (!row) throw new Error('Could not join the iOS device queue.');
      return row.ticket;
    },
    claimHead: (ticket, now) =>
      transaction(
        async (q) =>
          (
            await q
              .update(w)
              .set({ expires_at: Number.MAX_SAFE_INTEGER })
              .where(
                and(
                  eq(w.ticket, ticket),
                  gt(w.expires_at, now),
                  sql`not exists(select 1 from ${w} where ticket < ${ticket} and expires_at > ${now})`,
                ),
              )
              .returning()
          ).length > 0,
      ),
    async restoreWaitExpiry(ticket, expires_at) {
      await db.update(w).set({ expires_at }).where(eq(w.ticket, ticket));
    },
    async dequeue(ticket) {
      await db.delete(w).where(eq(w.ticket, ticket));
    },
    queueDepth: async (now) => (await db.select({ n: count() }).from(w).where(gt(w.expires_at, now)))[0]?.n ?? 0,
  };
}
