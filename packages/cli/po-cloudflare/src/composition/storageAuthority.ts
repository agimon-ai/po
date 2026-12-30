import { DoDeadlines, setSlot } from './doDeadlines';
import type { R2Mutations } from './r2FileStore';
import { StorageLedger, type StorageChange } from './storageLedger';
import { StorageMutex } from './storageMutex';

interface StorageAuthority extends R2Mutations {
  recover(): Promise<void>;
  apply(writer: string, sequence: number, changes: readonly StorageChange[]): Promise<boolean>;
  usage(): Promise<ReturnType<StorageLedger['usage']> & { initializing: boolean }>;
}

/** Scope is selected by the receiving DO, never by a file route. */
export function storageAuthority(
  storage: DurableObjectStorage,
  bucket: R2Bucket,
  scope: `account:${string}` | `org:${string}`,
): StorageAuthority {
  const ledger = new StorageLedger(storage, scope);
  const deadlines = new DoDeadlines(storage);
  const schedule = (delay = 1000) =>
    deadlines.update((state) => {
      const at = Date.now() + delay;
      // Renew the generation even when a concurrent alarm already captured this slot.
      const prior = state.slots['ledger-reconcile']?.at;
      setSlot(state, 'ledger-reconcile', prior && prior > Date.now() ? Math.min(at, prior) : at);
    });
  const mutex = new StorageMutex(storage, bucket, ledger, schedule);
  return {
    hidden: (key) => mutex.hidden(key),
    blocked: (key) => mutex.blocked(key),
    async usage() {
      // Account for recent moves before the recovery alarm runs, without scanning the bucket.
      const { more } = await ledger.reconcile(bucket, 40);
      return { ...ledger.usage(), initializing: more };
    },
    async apply(writer, sequence, changes) {
      await schedule();
      return ledger.apply(writer, sequence, changes);
    },
    async put(key, value, size, options, peer) {
      return mutex.withKeys(peer ? [key, peer] : [key], (locked) => locked.put(key, value, { ...options, size }));
    },
    async delete(key, expectedVersion, peer) {
      await mutex.withKeys(peer ? [key, peer] : [key], async (locked) => {
        if (!(await locked.delete(key, expectedVersion)) && expectedVersion !== undefined)
          throw new Error('R2 version changed');
      });
    },
    async recover() {
      try {
        const pending = await mutex.recoverPending(20);
        const reconcile = await ledger.reconcile(bucket, 40);
        if (reconcile.more) await schedule();
        else if (pending.more) await schedule(60_000);
      } catch (error) {
        await schedule(30_000);
        throw error;
      }
    },
  };
}
