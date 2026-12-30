import { expect, it, vi } from 'vitest';

import { StorageLedger } from '../src/composition/storageLedger';
import { fileFixture } from './support/fileFixture';

const key = 'shared/shelf/a';
const observe = { kind: 'observe', key } as const;
const reserve = { kind: 'reserve', key, opId: 'a', bytes: 10 } as const;
const settle = { kind: 'settle', key, opId: 'a' } as const;

it('persists contiguous writer batches and rolls back conflicts including the watermark', () => {
  const { storage } = fileFixture();
  const open = () => new StorageLedger(storage, 'org:test');
  expect(open().apply('one', 1, [reserve])).toBe(true);
  expect(open().apply('one', 1, [reserve])).toBe(false);
  expect(() => open().apply('one', 3, [settle])).toThrow('gap');
  expect(() =>
    open().apply('one', 2, [
      { ...reserve, opId: 'b' },
      { ...reserve, bytes: 3 },
    ]),
  ).toThrow('conflict');
  expect(open().usage()).toEqual({ bytes: 0, reservedBytes: 10, pendingOpCount: 1 });
  expect(open().apply('one', 2, [settle])).toBe(true);
  expect(open().usage()).toEqual({ bytes: 0, reservedBytes: 0, pendingOpCount: 0 });
});

it('counts shared keys once and confirms absence only after every pending operation settles', async () => {
  const { storage } = fileFixture();
  const ledger = new StorageLedger(storage, 'org:test');
  const head = vi.fn(async (): Promise<{ size: number } | null> => ({ size: 42 }));
  ledger.apply('one', 1, [observe]);
  ledger.apply('two', 1, [observe]);
  await ledger.reconcile({ head });
  expect(head).toHaveBeenCalledTimes(1);
  storage.transactionSync(() => ledger.local([reserve, reserve, { ...reserve, opId: 'b', bytes: 0 }, settle]));
  head.mockResolvedValue(null);
  await ledger.reconcile({ head });
  expect(ledger.usage()).toEqual({ bytes: 42, reservedBytes: 0, pendingOpCount: 1 });
  storage.transactionSync(() => ledger.local([{ ...settle, opId: 'b' }]));
  await ledger.reconcile({ head });
  expect(ledger.usage().bytes).toBe(0);
});

it('bounds work by scope, retries head failures and fences stale responses across awaits', async () => {
  const { storage } = fileFixture();
  const ledger = new StorageLedger(storage, 'account:test');
  new StorageLedger(storage, 'org:test').apply('one', 1, [observe]);
  ledger.apply('one', 1, [observe, { ...observe, key: 'second' }]);
  const head = vi.fn(async () => ({ size: 12 }));
  head.mockRejectedValueOnce(new Error('offline'));
  await expect(ledger.reconcile({ head }, 1)).rejects.toThrow('offline');
  head.mockImplementationOnce(async () => {
    ledger.apply('two', 1, [observe]);
    return { size: 99 };
  });
  expect(await ledger.reconcile({ head }, 1)).toEqual({ processed: 0, more: true });
  expect(ledger.usage().bytes).toBe(0);
  expect(await ledger.reconcile({ head }, 1)).toEqual({ processed: 1, more: true });
  expect(await ledger.reconcile({ head }, 1)).toEqual({ processed: 1, more: false });
  expect(ledger.usage().bytes).toBe(24);
  ledger.apply('one', 2, [observe]);
  await ledger.reconcile({ head: async () => ({ size: 0 }) });
  expect(ledger.usage().bytes).toBe(12);
});
