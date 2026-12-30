/// <reference types="@cloudflare/workers-types" />
/// <reference lib="es2024.promise" />
import { expect, it, onTestFinished, vi } from 'vitest';

import { StorageLedger } from '../src/composition/storageLedger';
import { StorageMutex } from '../src/composition/storageMutex';
import { fileFixture } from './support/fileFixture';

function setup(scope: 'account:a' | 'org:o' = 'account:a') {
  const { storage, database } = fileFixture();
  onTestFinished(() => database.close());
  const bucket = {
    head: vi.fn<R2Bucket['head']>().mockResolvedValue({ version: 'one' } as R2Object),
    put: vi.fn<(...args: Parameters<R2Bucket['put']>) => Promise<R2Object | null>>().mockResolvedValue(null),
    delete: vi.fn<R2Bucket['delete']>().mockResolvedValue(undefined),
  };
  const ledger = new StorageLedger(storage, scope);
  const restart = () => new StorageMutex(storage, bucket, ledger);
  return { mutex: restart(), restart, ledger, bucket, database, storage };
}

it('serializes overlapping reversed key sets across instances without blocking unrelated keys', async () => {
  const { mutex, restart } = setup();
  const gate = Promise.withResolvers<void>();
  const first = mutex.withKeys(['a', 'b', 'a'], async () => {
    await gate.promise;
    throw new Error('failed');
  });
  const next = vi.fn(async () => true);
  const second = restart().withKeys(['b', 'a'], next);
  await mutex.withKeys(['c'], async (locked) => {
    await expect(locked.delete('a')).rejects.toThrow('not locked');
  });
  expect(next).not.toHaveBeenCalled();
  gate.resolve();
  await expect(first).rejects.toThrow('failed');
  await expect(second).resolves.toBe(true);
});

it('holds the version check and unconditional delete together through acknowledgement', async () => {
  const { mutex, bucket, restart, ledger } = setup('org:o');
  expect(await mutex.delete('x', 'stale')).toBe(false);
  expect(bucket.delete).not.toHaveBeenCalled();
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  bucket.delete.mockImplementationOnce(() => {
    started.resolve();
    return gate.promise;
  });
  const removing = mutex.delete('x', 'one');
  await started.promise;
  const writing = restart().put('x', 'new', { size: 3, onlyIf: { etagDoesNotMatch: '*' } });
  await mutex.withKeys(['y'], async () => true);
  expect(bucket.put).not.toHaveBeenCalled();
  gate.resolve();
  expect(await removing).toBe(true);
  expect(await writing).toBeNull();
  expect(bucket.put).toHaveBeenCalledWith('x', 'new', expect.objectContaining({ onlyIf: { etagDoesNotMatch: '*' } }));
  expect(ledger.usage().pendingOpCount).toBe(0);
});

it('does not release a lost delete on absence and rejects all reuse after restart', async () => {
  const { mutex, bucket, database, restart, ledger } = setup();
  bucket.delete.mockRejectedValueOnce(new Error('lost'));
  await expect(mutex.delete('x')).rejects.toThrow('lost');
  expect(database.prepare('SELECT expected_version,rpc_dispatched FROM storage_mutations').get()).toEqual({
    expected_version: 'one',
    rpc_dispatched: 1,
  });
  bucket.head.mockResolvedValue(null);
  const recovered = restart();
  expect(await recovered.recover('x')).toBe(false);
  expect(recovered.hidden('x')).toBe(true);
  await expect(recovered.put('x', '', { size: 0 })).rejects.toThrow('Unresolved');
  await expect(recovered.put('x', '', { size: 0, onlyIf: { etagDoesNotMatch: '*' } })).rejects.toThrow('Unresolved');
  await expect(recovered.delete('x')).rejects.toThrow('Unresolved');
  expect(bucket.delete).toHaveBeenCalledTimes(1);
  expect(bucket.put).not.toHaveBeenCalled();
  expect(ledger.usage().pendingOpCount).toBe(1);
});

it('streams intact and requires exact publication proof before releasing a reservation', async () => {
  const { mutex, bucket, restart, ledger } = setup();
  const stream = new ReadableStream<Uint8Array>();
  bucket.put.mockRejectedValueOnce(new Error('lost'));
  await expect(
    mutex.put('x', stream, { size: 10, customMetadata: { opId: 'transfer', sha256: 'digest' } }),
  ).rejects.toThrow('lost');
  const [, body, options] = bucket.put.mock.calls[0];
  expect(body).toBe(stream);
  const customMetadata = options?.customMetadata;
  expect(customMetadata).toMatchObject({ opId: 'transfer', sha256: 'digest', mutationGen: expect.any(String) });
  const prior: Record<string, string> = { opId: 'transfer' };
  bucket.head.mockResolvedValue({ customMetadata: prior } as R2Object);
  expect(await restart().recover('x')).toBe(false);
  expect(ledger.usage().reservedBytes).toBe(10);
  bucket.head.mockResolvedValue({ customMetadata } as R2Object);
  expect(await restart().recoverPending()).toEqual({ processed: 1, more: false });
  expect(ledger.usage().reservedBytes).toBe(0);
});

it('isolates scope recovery and releases undispatched reservations without probing R2', async () => {
  const { mutex, storage, bucket, database, ledger } = setup();
  const other = new StorageMutex(storage, bucket, new StorageLedger(storage, 'org:o'));
  bucket.put.mockRejectedValue(new Error('lost'));
  await expect(mutex.put('x', 'hello', { size: 5 })).rejects.toThrow('lost');
  expect(await other.recoverPending()).toEqual({ processed: 0, more: false });
  database.exec('UPDATE storage_mutations SET rpc_dispatched=0');
  expect(await mutex.recover('x')).toBe(true);
  expect(ledger.usage().reservedBytes).toBe(0);
  expect(bucket.head).not.toHaveBeenCalled();
});

it('does not dispatch if the recovery alarm cannot be armed', async () => {
  const { storage, bucket, ledger } = setup();
  const mutex = new StorageMutex(storage, bucket, ledger, async () => {
    expect(ledger.usage().pendingOpCount).toBe(0);
    throw new Error('alarm unavailable');
  });
  await expect(mutex.delete('x')).rejects.toThrow('alarm unavailable');
  expect(bucket.delete).not.toHaveBeenCalled();
  expect(ledger.usage().pendingOpCount).toBe(0);
});
