import { afterEach, expect, it, vi } from 'vitest';

import { PoWorkspaceObject } from '../src/composition/poWorkspaceObject';
import type { RunOwner } from '../src/composition/runSupervisor';
import { fileFixture } from './support/fileFixture';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

const scope = ['org', 'ws'] as const;
const owner: RunOwner = {
  sessionId: 'session',
  authority: 'issuer',
  actor: 'user',
  orgId: 'org',
  incarnation: 1,
  workspaceRevision: 'rev',
  approvedOperation: 'op',
  trustClass: 'trusted-session',
};

function fixture() {
  const { storage, database } = fileFixture();
  const values = new Map<string, unknown>();
  const tx = {
    get: (key: string) => structuredClone(values.get(key)),
    put: (key: string, value: unknown) => values.set(key, structuredClone(value)),
    setAlarm: vi.fn(),
    deleteAlarm: vi.fn(),
  };
  Object.assign(storage, { transaction: (fn: (t: typeof tx) => unknown) => fn(tx) });
  const open = () =>
    new PoWorkspaceObject(
      { storage, id: 'org/ws' } as unknown as ConstructorParameters<typeof PoWorkspaceObject>[0],
      { PO_WORKSPACES: { idFromName: (id: string) => id } } as unknown as ConstructorParameters<
        typeof PoWorkspaceObject
      >[1],
    );
  return { open, tx, database, w: open() };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it('authenticates callbacks across restart without exposing credentials, and fences stale updates', async () => {
  const { w, open, database } = fixture();
  const lease = await w.startRun(...scope, owner);
  const next = await w.startRun(...scope, owner);
  expect(next.leaseGeneration).toBeGreaterThan(lease.leaseGeneration);
  expect(JSON.stringify(database.prepare('SELECT * FROM workspace_runs').all())).not.toContain(lease.callbackToken);
  const reopened = open();
  const updated = await reopened.updateRun(...scope, lease, { logOffset: 12 });
  expect(updated).not.toHaveProperty('callbackToken');
  expect(updated).toMatchObject({ owner, status: 'running', logOffset: 12 });
  for (const bad of [
    { ...lease, callbackToken: next.callbackToken },
    { ...lease, leaseGeneration: next.leaseGeneration },
    { ...lease, runId: next.runId },
  ])
    await expect(reopened.updateRun(...scope, bad, { status: 'failed' })).rejects.toThrow('stale');
  await expect(reopened.updateRun(...scope, lease, { logOffset: 11 })).rejects.toThrow('stale');
  await expect(reopened.updateRun(...scope, lease, { logOffset: NaN })).rejects.toThrow('Invalid');
  await reopened.updateRun(...scope, lease, { status: 'succeeded' });
  await expect(open().updateRun(...scope, lease, {})).rejects.toThrow('stale');
  expect(await open().readRun(...scope, lease.runId, owner)).toMatchObject({ status: 'succeeded', logOffset: 12 });
});

it('refuses wrong authority, binds cancellation to exact owner and does not accept success after cancellation', async () => {
  const { w, open } = fixture();
  await expect(w.startRun('org', 'different', owner)).rejects.toThrow('Wrong workspace');
  for (const change of [
    { trustClass: 'untrusted-project' },
    { orgId: 'other' },
    { incarnation: 0 },
    { approvedOperation: '' },
  ])
    await expect(w.startRun(...scope, { ...owner, ...change } as RunOwner)).rejects.toThrow('authority');
  const lease = await w.startRun(...scope, owner);
  for (const change of [
    { actor: 'other' },
    { sessionId: 'other' },
    { authority: 'other' },
    { incarnation: 2 },
    { workspaceRevision: 'other' },
    { approvedOperation: 'other' },
  ])
    await expect(w.cancelRun(...scope, lease.runId, { ...owner, ...change })).rejects.toThrow('owner');
  expect((await w.readRun(...scope, lease.runId, owner)).cancellation).toBe(false);
  await w.cancelRun(...scope, lease.runId, owner);
  expect((await open().updateRun(...scope, lease, {})).cancellation).toBe(true);
  expect((await open().updateRun(...scope, lease, { status: 'succeeded' })).status).toBe('cancelled');
});

it('rearms for the next live heartbeat, rejects late callbacks even before alarm and durably expires stale leases', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
  const { w, open, tx } = fixture();
  const first = await w.startRun(...scope, owner);
  const second = await w.startRun(...scope, owner);
  clock.mockReturnValue(60100);
  await w.updateRun(...scope, second, {});
  expect(tx.setAlarm).toHaveBeenLastCalledWith(120101);
  clock.mockReturnValue(120101);
  await expect(w.updateRun(...scope, first, {})).rejects.toThrow('stale');
  await open().alarm();
  expect(tx.setAlarm).toHaveBeenLastCalledWith(180101);
  expect(await open().readRun(...scope, first.runId, owner)).toMatchObject({ status: 'orphaned', cancellation: true });
  await w.updateRun(...scope, second, { status: 'failed' });
  clock.mockReturnValue(180101);
  await open().alarm();
  expect(tx.deleteAlarm).toHaveBeenCalledOnce();
});

it('fences deleted sessions and refuses a run when alarm persistence fails', async () => {
  const { w, open, tx, database } = fixture();
  tx.setAlarm.mockRejectedValueOnce(new Error('offline'));
  await expect(w.startRun(...scope, owner)).rejects.toThrow('offline');
  expect(database.prepare('SELECT run_id FROM workspace_runs').all()).toHaveLength(0);
  const lease = await w.startRun(...scope, owner);
  await w.releaseSessionBlobs(...scope, owner.sessionId);
  await expect(open().updateRun(...scope, lease, {})).rejects.toThrow('stale');
  await expect(open().startRun(...scope, owner)).rejects.toThrow('Session deleted');
});
