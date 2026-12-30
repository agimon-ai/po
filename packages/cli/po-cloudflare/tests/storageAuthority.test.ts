/// <reference types="@cloudflare/workers-types" />
import { expect, it, vi } from 'vitest';

import { accountStore, accountWrite, resolveAccountRows, type AccountAuthority } from '../src/composition/accountRows';
import { DoDeadlines } from '../src/composition/doDeadlines';
import { storageAuthority } from '../src/composition/storageAuthority';
import { fileFixture } from './support/fileFixture';

function fixture() {
  const map = new Map<string, unknown>();
  const kv = {
    get: (key: string) => structuredClone(map.get(key)),
    put: (key: string, value: unknown) => map.set(key, structuredClone(value)),
  };
  const setAlarm = vi.fn();
  const storage = {
    ...fileFixture().storage,
    kv,
    transaction: async (run: (tx: unknown) => Promise<unknown>) => run({ ...kv, setAlarm, deleteAlarm: vi.fn() }),
  } as unknown as DurableObjectStorage;
  const head = vi.fn(async () => ({ size: 3, version: 'one' }));
  const put = vi.fn(async () => ({ size: 3 }));
  const remove = vi.fn(async () => {});
  const list = vi.fn();
  const bucket = { put, head, delete: remove, list } as unknown as R2Bucket;
  return { storage, bucket, put, remove, list, setAlarm };
}

it('reports settled shelf writes before alarm recovery without scanning the bucket', async () => {
  const { storage, bucket, list } = fixture();
  const authority = storageAuthority(storage, bucket, 'org:alice');
  await authority.put('alice/shelf/note', 'abc', 3);
  expect(await authority.usage()).toMatchObject({ bytes: 3, initializing: false });
  await authority.recover();
  expect((await authority.usage()).bytes).toBe(3);
  expect(list).not.toHaveBeenCalled();
});

it('arms recovery before R2, preserves calendar and keeps a dispatched delete hidden after eviction', async () => {
  const { storage, bucket, put, remove, list, setAlarm } = fixture();
  const open = () => storageAuthority(storage, bucket, 'account:alice');
  const key = 'v2/accounts/alice/spaces/personal/a';
  const deadlines = new DoDeadlines(storage);
  await deadlines.set('calendar', 10);
  setAlarm.mockClear();
  await open().put(key, 'abc', 3);
  expect(setAlarm.mock.invocationCallOrder[0]).toBeLessThan(put.mock.invocationCallOrder[0]);
  expect(await deadlines.get('calendar')).toMatchObject({ at: 10 });
  const gen = (await deadlines.get('ledger-reconcile'))!.gen;
  await open().recover();
  expect((await open().usage()).bytes).toBe(3);
  await expect(open().delete(key, 'stale')).rejects.toThrow('version');
  expect(remove).not.toHaveBeenCalled();
  remove.mockRejectedValueOnce(new Error('offline'));
  await expect(open().delete(key, 'one')).rejects.toThrow('offline');
  await open().recover();
  expect(open().hidden(key)).toBe(true);
  expect(await deadlines.clearIfGen('ledger-reconcile', gen)).toBe(false);
  await expect(open().put('other', 'abc', 3, undefined, key)).rejects.toThrow('Unresolved');
  expect(list).not.toHaveBeenCalled();
});

it('routes physical account keys for v1 layout across the RPC boundary', async () => {
  const { storage, bucket, put } = fixture();
  const prefix = 'space/users/alice/';
  const mutations = storageAuthority(storage, bucket, 'account:alice');
  const rpc: Pick<AccountAuthority, 'accountPut'> = {
    accountPut: (mount, ...args) => accountWrite(accountStore(bucket, 'v1', mount, storage, mutations).put(...args)),
  };
  const rows = resolveAccountRows(rpc as AccountAuthority, 'alice', 'personal', '/personal');
  await rows.put('/personal/a', 'file', new Uint8Array(3));
  expect(put).toHaveBeenCalledWith(
    prefix + 'a',
    expect.anything(),
    expect.objectContaining({ customMetadata: expect.objectContaining({ mutationGen: expect.any(String) }) }),
  );
});
