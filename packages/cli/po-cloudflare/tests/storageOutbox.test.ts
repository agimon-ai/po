import { expect, it, vi } from 'vitest';

import { StorageLedger, type StorageChange } from '../src/composition/storageLedger';
import { StorageOutbox } from '../src/composition/storageOutbox';
import { fileFixture } from './support/fileFixture';

const prefix = 'v2/session/';
const key = prefix + 'file';
const reserve = { kind: 'reserve', key, opId: 'one', bytes: 42 } as const;
const settle = { kind: 'settle', key, opId: 'one' } as const;

it('replays a frozen batch after lost acknowledgement without dropping subsequent settlement', async () => {
  const { storage } = fileFixture();
  const open = () => new StorageOutbox(storage, prefix);
  const ledger = new StorageLedger(fileFixture().storage, 'org:test');
  const apply = vi.fn(async (writer: string, sequence: number, changes: StorageChange[]) =>
    ledger.apply(writer, sequence, changes),
  );
  open().enqueue(reserve);
  await expect(
    open().flush(async (...args) => {
      await apply(...args);
      throw new Error('lost reply');
    }),
  ).rejects.toThrow('lost reply');
  open().enqueue(settle);
  expect(await open().flush(apply)).toBe(false);
  expect(ledger.usage().reservedBytes).toBe(42);
  expect(await open().flush(apply)).toBe(true);
  expect(ledger.usage().pendingOpCount).toBe(0);
  expect(apply.mock.calls).toEqual([
    [prefix, 1, [reserve]],
    [prefix, 1, [reserve]],
    [prefix, 2, [settle]],
  ]);
});

it('rolls back with the caller and bounds each alarm batch', async () => {
  const { storage } = fileFixture();
  const outbox = new StorageOutbox(storage, prefix);
  expect(() =>
    storage.transactionSync(() => {
      outbox.enqueue(reserve);
      outbox.enqueue({ ...reserve, key: 'other/file' });
    }),
  ).toThrow('prefix');
  const apply = vi.fn(async () => true);
  expect(await outbox.flush(apply)).toBe(true);
  expect(apply).not.toHaveBeenCalled();
  const observe = { kind: 'observe', key } as const;
  for (let i = 0; i < 201; i++) outbox.enqueue(observe);
  expect(await outbox.flush(apply)).toBe(false);
  expect(await outbox.flush(apply)).toBe(true);
  expect(apply.mock.calls).toEqual([
    [prefix, 1, Array(200).fill(observe)],
    [prefix, 2, [observe]],
  ]);
});

it('ignores stale acknowledgements even after an empty queue reuses ticket numbers', async () => {
  const outbox = new StorageOutbox(fileFixture().storage, prefix);
  outbox.enqueue(reserve);
  expect(
    await outbox.flush(async () => {
      await outbox.flush(async () => true);
      outbox.enqueue(settle);
    }),
  ).toBe(false);
  const apply = vi.fn(async () => true);
  expect(await outbox.flush(apply)).toBe(true);
  expect(apply).toHaveBeenCalledWith(prefix, 2, [settle]);
});
