import { expect, it, vi } from 'vitest';

import { PoWorkspaceObject } from '../src/composition/poWorkspaceObject';
import { workspaceBlobKey } from '../src/composition/r2Keys';
import { fileFixture } from './support/fileFixture';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

function fixture() {
  const { storage } = fileFixture();
  const remove = vi.fn(async (_keys: string[]) => {});
  const drainJobRefs = vi.fn(async () => {});
  const owner = vi.fn((_id: string) => ({ drainJobRefs }));
  const child = vi.fn(async () => 'purged');
  const list = vi.fn(async () => ({ objects: [], truncated: false }));
  const tx = { get: vi.fn(), put: vi.fn(), setAlarm: vi.fn(), deleteAlarm: vi.fn() };
  Object.assign(storage, { transaction: (fn: (txn: typeof tx) => unknown) => fn(tx) });
  const open = () =>
    new PoWorkspaceObject(
      { storage, id: 'org/ws' } as unknown as ConstructorParameters<typeof PoWorkspaceObject>[0],
      {
        PO_OWNER: { idFromName: (id: string) => id, get: owner },
        PO_WORKSPACES: { idFromName: (id: string) => id },
        PO_ARTIFACTS: { delete: remove, list },
        PO_SESSIONS: { idFromName: (id: string) => id, get: () => ({ purgeHostedSession: child }) },
      } as unknown as ConstructorParameters<typeof PoWorkspaceObject>[1],
    );
  return { owner, drainJobRefs, open, remove, child, list, tx, storage, workspace: open() };
}
const ref = () => ({ blobId: crypto.randomUUID(), acquisitionGen: 1 });
const scope = ['org', 'ws', 'a'] as const;

it('shares once per session and ignores delayed releases after reacquisition', async () => {
  const { workspace: w, remove } = fixture();
  const r = ref(),
    newer = { ...r, acquisitionGen: 2 };
  await w.acquireBlobRef(...scope, r);
  await w.acquireBlobRef(...scope, r);
  await w.acquireBlobRef('org', 'ws', 'b', r);
  await w.acquireBlobRef(...scope, newer);
  await w.releaseBlobRefs(...scope, [r, r]);
  await w.cancelOrReleasePendingBlob('org', 'ws', 'b', r);
  expect(remove).not.toHaveBeenCalled();
  await expect(w.acquireBlobRef('org', 'ws', 'b', r)).rejects.toThrow('cancelled');
  await w.releaseBlobRefs(...scope, [newer]);
  expect(remove).toHaveBeenCalledExactlyOnceWith([workspaceBlobKey('org', 'ws', r.blobId)]);
});

it('fences a delayed acquire after cancellation and restart', async () => {
  const { workspace: w, open, remove } = fixture();
  const r = ref();
  await w.cancelOrReleasePendingBlob(...scope, r);
  expect(remove).toHaveBeenCalledOnce();
  await expect(open().acquireBlobRef(...scope, r)).rejects.toThrow('cancelled');
  await expect(open().acquireBlobRef('org', 'ws', 'other', r)).rejects.toThrow('retired');
});

it('rolls back invalid batches and retries failed R2 deletes as one batch', async () => {
  const { workspace: w, open, remove } = fixture();
  const refs = [ref(), ref()];
  for (const r of refs) await w.acquireBlobRef(...scope, r);
  await expect(w.releaseBlobRefs(...scope, [...refs, { ...ref(), acquisitionGen: 0 }])).rejects.toThrow('Invalid');
  for (const r of refs) await w.acquireBlobRef(...scope, r);
  remove.mockRejectedValueOnce(new Error('offline'));
  await expect(w.releaseBlobRefs(...scope, refs)).rejects.toThrow('offline');
  await open().releaseBlobRefs(...scope, refs);
  expect(remove.mock.calls).toEqual([1, 2].map(() => [refs.map((r) => workspaceBlobKey('org', 'ws', r.blobId))]));
});

it('rejects invalid UUIDs, wrong scopes and purged workspaces', async () => {
  const { workspace: w, open, remove } = fixture();
  await expect(w.acquireBlobRef(...scope, { ...ref(), blobId: '../x' })).rejects.toThrow();
  await expect(w.releaseBlobRefs('org', 'other', 'a', [ref()])).rejects.toThrow('Wrong workspace');
  await w.purge('org', 'ws', []);
  await expect(open().cancelOrReleasePendingBlob(...scope, ref())).rejects.toThrow('deleted');
  expect(remove).not.toHaveBeenCalled();
});

it('fences before child cleanup, resumes on alarm and only acknowledges the completed sweep', async () => {
  const { workspace, open, child, list, tx, storage } = fixture();
  child.mockResolvedValueOnce('never-admitted');
  await expect(workspace.purge('org', 'ws', ['a'])).rejects.toThrow('incomplete');
  expect(tx.setAlarm).toHaveBeenCalled();
  await expect(open().read('org', 'ws')).rejects.toThrow('deleted');
  expect(list).not.toHaveBeenCalled();
  await expect(open().purge('org', 'ws', [])).rejects.toThrow('mismatch');
  await open().alarm();
  expect(child).toHaveBeenCalledTimes(2);
  expect(list).toHaveBeenCalledTimes(2);
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ prefix: 'v2/orgs/org/workspaces/ws/' }));
  expect(storage.sql.exec('SELECT state,receipt FROM purge_progress').toArray()).toEqual([
    { state: 'tombstoned-complete', receipt: expect.any(String) },
  ]);
  await open().purge('org', 'ws', ['a']);
  expect(child).toHaveBeenCalledTimes(2);
});

it('releases only the deleted session, fences late acquisitions and quarantines ambiguous blob cleanup across retries', async () => {
  const { workspace, open, remove } = fixture();
  const shared = ref(),
    single = ref();
  await workspace.acquireBlobRef(...scope, shared);
  await workspace.acquireBlobRef('org', 'ws', 'b', shared);
  await workspace.acquireBlobRef(...scope, single);
  remove.mockRejectedValueOnce(new Error('offline'));
  await expect(workspace.releaseSessionBlobs(...scope)).rejects.toThrow('offline');
  await expect(open().acquireBlobRef(...scope, ref())).rejects.toThrow('deleted');
  await expect(open().releaseSessionBlobs(...scope)).rejects.toThrow('unresolved');
  expect(remove.mock.calls).toEqual([1, 2].map(() => [[workspaceBlobKey('org', 'ws', single.blobId)]]));
  await open().releaseSessionBlobs('org', 'ws', 'b');
  expect(remove).toHaveBeenLastCalledWith([workspaceBlobKey('org', 'ws', shared.blobId)]);
});

it('retires uploads that settled before the first workspace acquire', async () => {
  const { workspace, remove } = fixture();
  const pending = ref();
  await workspace.releaseSessionBlobs(...scope, [pending]);
  expect(remove).toHaveBeenCalledExactlyOnceWith([workspaceBlobKey('org', 'ws', pending.blobId)]);
  await expect(workspace.acquireBlobRef(...scope, pending)).rejects.toThrow('deleted');
});

it('blocks child acknowledgement while fenced even for ambiguous ordinary releases', async () => {
  const { workspace, open, remove, child, storage } = fixture();
  const r = ref();
  await workspace.acquireBlobRef(...scope, r);
  remove.mockRejectedValueOnce(new Error('offline'));
  await expect(workspace.releaseBlobRefs(...scope, [r])).rejects.toThrow('offline');
  child.mockImplementation(async () => {
    await open().releaseSessionBlobs(...scope);
    return 'purged';
  });
  await expect(open().purge('org', 'ws', ['a'])).rejects.toThrow('unresolved');
  await expect(open().alarm()).rejects.toThrow('unresolved');
  expect(storage.sql.exec('SELECT receipt FROM purge_progress').toArray()).toEqual([{ receipt: null }]);
  expect(storage.sql.exec('SELECT kind FROM active_physical_ops').toArray()).toEqual([{ kind: 'delete_inflight' }]);
});

it('requires hosted job drain and commits local cleanup atomically with completion', async () => {
  const { workspace, open, owner, drainJobRefs, storage, list } = fixture();
  const { sql } = storage;
  await workspace.acquireBlobRef(...scope, ref());
  drainJobRefs.mockRejectedValueOnce(new Error('pending'));
  await expect(workspace.purge('org', 'ws', [])).rejects.toThrow('pending');
  expect(owner).toHaveBeenCalledWith('org:org');
  expect(drainJobRefs).toHaveBeenCalledWith('org', 'ws');
  expect(list).not.toHaveBeenCalled();
  sql.exec(
    "CREATE TRIGGER fail_cleanup BEFORE DELETE ON workspace_state BEGIN SELECT RAISE(ABORT,'cleanup failed'); END",
  );
  await expect(open().alarm()).rejects.toThrow('cleanup failed');
  expect(sql.exec('SELECT state,receipt FROM purge_progress').toArray()).toEqual([
    { state: 'tombstoned-purging', receipt: null },
  ]);
  expect(sql.exec('SELECT * FROM workspace_blob_refs').toArray()).toHaveLength(1);
  sql.exec('DROP TRIGGER fail_cleanup');
  await open().alarm();
  expect(sql.exec('SELECT * FROM workspace_blob_refs').toArray()).toEqual([]);
  expect(sql.exec('SELECT receipt FROM purge_progress').toArray()).toEqual([{ receipt: expect.any(String) }]);
});

it('keeps unattributable legacy deletes quarantined even without a cancellation row', async () => {
  const { workspace, open, storage, remove } = fixture();
  remove.mockRejectedValueOnce(new Error('offline'));
  await expect(workspace.releaseSessionBlobs(...scope, [ref()])).rejects.toThrow('offline');
  // Older writers did not attach a session ID to physical operations.
  storage.sql.exec('UPDATE active_physical_ops SET object_key=NULL');
  await expect(open().releaseSessionBlobs('org', 'ws', 'b')).rejects.toThrow('unresolved');
});

it('does not acknowledge a second release while a live delete can still fail', async () => {
  const { workspace, remove } = fixture();
  const gate = Promise.withResolvers<void>();
  remove.mockImplementationOnce(() => gate.promise);
  const first = workspace.releaseSessionBlobs(...scope, [ref()]);
  await expect(workspace.releaseSessionBlobs(...scope)).rejects.toThrow('unresolved');
  gate.resolve();
  await first;
  await workspace.releaseSessionBlobs(...scope);
  await expect(workspace.releaseBlobRefs(...scope, [ref()])).rejects.toThrow('deleted');
});
