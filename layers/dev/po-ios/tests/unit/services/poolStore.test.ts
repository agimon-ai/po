import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { describe, expect, it } from 'vitest';

import migrations, { models } from '../../../generated/migrations';
const [migration] = migrations;
import { createPoolStore, installedBundles } from '../../../src/services/poolStore';

const SPEC = { deviceType: 'iphone', runtime: 'ios' };

async function store() {
  const db = await createTestPoDb();
  await db.migrate(migration.prefix, migration.migrations, { ...migration, models });
  return { store: createPoolStore(scopedNamespace(db.namespace(migration.prefix, migration))), db };
}

describe('pool store', () => {
  it('reads installed bundles defensively', () => {
    expect(installedBundles({ installed_json: '["a", 1, "b"]' })).toEqual(['a', 'b']);
    expect(installedBundles({ installed_json: 'not json' })).toEqual([]);
    expect(installedBundles({ installed_json: '{}' })).toEqual([]);
    expect(installedBundles(undefined)).toEqual([]);
  });

  it('never admits past the cap or the device limit, and never leases one device twice', async () => {
    const { store: pool, db } = await store();
    const claim = { spec: SPEC, serverId: 's', cap: 1, maxDevices: 2, now: 1 };
    expect(await pool.claimCreate({ ...claim, placeholder: 'p1', name: 'a' })).toBe(true);
    // One device is creating, so the booted cap of 1 is full.
    expect(await pool.claimCreate({ ...claim, placeholder: 'p2', name: 'b' })).toBe(false);
    await pool.adoptCreated('p1', 'U1');
    const lease = await pool.finishBoot('U1', { leaseId: 'L1', owner: 'o', serverId: 's', label: null, now: 2 });
    expect(lease).toMatchObject({ lease_id: 'L1', udid: 'U1' });
    await expect(
      pool.finishBoot('U1', { leaseId: 'L2', owner: 'o', serverId: 's', label: null, now: 3 }),
    ).rejects.toThrow();
    expect(
      await pool.leaseWarm(SPEC, { leaseId: 'L3', owner: 'p', serverId: 's', label: null, now: 3 }),
    ).toBeUndefined();
    expect(await pool.release('nope', false, 4)).toBeUndefined();
    expect(await pool.release('L1', true, 4)).toBe('U1');
    expect(await pool.getDevice('U1')).toMatchObject({ dirty: 1, needs_erase: 1 });
    await db.close();
  });

  it('keeps installed bundles unique and ignores unknown devices', async () => {
    const { store: pool, db } = await store();
    await pool.recordInstalled('missing', 'com.a');
    await pool.claimCreate({ spec: SPEC, serverId: 's', cap: 2, maxDevices: 2, now: 1, placeholder: 'U1', name: 'a' });
    await pool.recordInstalled('U1', 'com.a');
    await pool.recordInstalled('U1', 'com.a');
    await pool.recordInstalled('U1', 'com.b');
    await pool.forgetInstalled('U1', 'com.a');
    expect(installedBundles(await pool.getDevice('U1'))).toEqual(['com.b']);
    await db.close();
  });

  it('queues tickets in order and ignores expired ones', async () => {
    const { store: pool, db } = await store();
    const first = await pool.enqueue('a', 's', 100);
    const second = await pool.enqueue('b', 's', 1_000);
    expect(await pool.claimHead(first, 50)).toBe(true);
    expect(await pool.claimHead(second, 50)).toBe(false);
    expect(await pool.claimHead(second, 200)).toBe(false);
    await pool.restoreWaitExpiry(first, 100);
    expect(await pool.claimHead(first, 200)).toBe(false);
    expect(await pool.claimHead(second, 200)).toBe(true);
    expect(await pool.queueDepth(50)).toBe(2);
    await pool.dequeue(first);
    expect(await pool.queueDepth(50)).toBe(1);
    await db.close();
  });

  it('defaults leases without a kind to simulators', async () => {
    const db = await createTestPoDb();
    await db.migrate(migration.prefix, migration.migrations, { ...migration, models });
    await db.connection.run(
      `INSERT INTO ${migration.prefix}_lease (lease_id, udid, owner_root, server_id, label, acquired_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      'OLD',
      'U1',
      'o',
      's',
      null,
      1,
      1,
    );
    await db.migrate(migration.prefix, migration.migrations, { ...migration, models });
    const pool = createPoolStore(scopedNamespace(db.namespace(migration.prefix, migration)));
    expect(await pool.allLeases()).toMatchObject([{ lease_id: 'OLD', udid: 'U1', kind: 'simulator' }]);
    await db.close();
  });

  it('leases a phone once, as a device lease with no device row', async () => {
    const { store: pool, db } = await store();
    const lease = { leaseId: 'P1', owner: 'o', serverId: 's', label: 'phone', now: 5 };
    expect(await pool.leasePhone('PHONE', lease)).toMatchObject({
      lease_id: 'P1',
      udid: 'PHONE',
      kind: 'device',
      owner_root: 'o',
    });
    // Held: the same or another owner gets nothing back, and the first lease stays.
    expect(await pool.leasePhone('PHONE', { ...lease, leaseId: 'P2', owner: 'other' })).toBeUndefined();
    expect(await pool.leasePhone('PHONE', { ...lease, leaseId: 'P3' })).toBeUndefined();
    expect((await pool.allLeases()).map((row) => row.lease_id)).toEqual(['P1']);
    expect(await pool.getDevice('PHONE')).toBeUndefined();
    // Releasing a phone lease touches no device row and frees the phone for the next lease.
    expect(await pool.release('P1', false, 6)).toBe('PHONE');
    expect(await pool.listDevices()).toEqual([]);
    expect(await pool.leasePhone('PHONE', { ...lease, leaseId: 'P4', owner: 'other' })).toMatchObject({
      lease_id: 'P4',
    });
    await db.close();
  });
});

it.each(['sqlite', 'postgres'])(
  'serializes competing claims and recovers abandoned devices on %s',
  async (dialect) => {
    const db = await createTestPoDb(dialect === 'postgres' ? await openPgliteConnection() : undefined);
    try {
      const namespace = db.namespace(migration.prefix, { ownerPackage: '@agimon-ai/po-ios' });
      await namespace.migrate(migration.migrations, models);
      const pool = createPoolStore(scopedNamespace(namespace));
      const now = Date.now();
      const server = {
        server_id: 's',
        pid: 123,
        started_at: new Date(now).toISOString(),
        heartbeat_at: now,
        max_booted: 2,
      };
      await pool.registerServer(server);
      await pool.registerServer({ ...server, max_booted: 1 });
      expect(await pool.effectiveCap(2)).toBe(1);
      const claim = { spec: SPEC, serverId: 's', cap: 2, maxDevices: 2, now };
      expect(
        (await Promise.all(['a', 'b'].map((name) => pool.claimCreate({ ...claim, name, placeholder: name })))).filter(
          Boolean,
        ),
      ).toHaveLength(1);
      const [device] = await pool.listDevices();
      expect(device.created_at).toBe(now);
      await pool.adoptCreated(device.udid, 'U');
      const first = await pool.enqueue('o', 's', now + 1000);
      expect(await pool.claimHead(first, now)).toBe(true);
      await pool.reapServer('s');
      expect(await pool.queueDepth(now)).toBe(0);
      await namespace.migrate(migration.migrations, models);
      expect(await pool.enqueue('o', 't', now + 1000)).toBeGreaterThan(first);
      expect(await pool.claimUnknown('t')).toMatchObject({ udid: 'U', needs_erase: 1 });
      await pool.settle('U', { state: 'booted', dirty: false, needsErase: false, now });
      const leases = await Promise.all(
        ['a', 'b'].map((leaseId) => pool.leaseWarm(SPEC, { leaseId, owner: 'o', serverId: 't', label: null, now })),
      );
      expect(leases.filter(Boolean)).toHaveLength(1);
      const [lease] = await pool.allLeases();
      expect(lease.acquired_at).toBe(now);
      await expect(
        pool.finishBoot('U', { leaseId: 'duplicate', owner: 'o', serverId: 't', label: null, now: now + 1 }),
      ).rejects.toThrow();
      expect((await pool.getDevice('U'))?.last_used_at).toBe(now);
      expect(await pool.release(lease.lease_id, true, now)).toBe('U');
      expect(await pool.claimDirty('t')).toMatchObject({ udid: 'U', needs_erase: 1 });
      await pool.suppressCapture('U');
      await pool.suppressCapture('U');
      expect(await pool.isCaptureSuppressed('U')).toBe(true);
      expect(await pool.acquireLock('lock', 't', now + 1000, now)).toBe(true);
      expect(await pool.acquireLock('lock', 'u', now + 1000, now)).toBe(false);
    } finally {
      await db.close();
    }
  },
  30000,
);
