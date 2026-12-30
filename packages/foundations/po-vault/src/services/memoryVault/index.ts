import { VaultError } from '../../dataTypes/VaultError';
import type { VaultEntrySummary } from '../../types/vaultSettings';
import { createLocalLock } from '../localLock';
import type { Vault, VaultLease, VaultDeleteOptions, VaultPutOptions, VaultRecord, VaultValue } from '../vault/type';
import { assertEntryName, assertRevision, serializeValue } from '../vaultRules';

interface MemoryEntry {
  readonly text: string;
  readonly revision: number;
  readonly updatedAt: number;
}

/**
 * An in-memory vault for tests, with the same names, limits, revisions, conflicts and lock
 * ordering as the real one. Values are copied in and out, so a caller can't mutate a stored
 * entry. The lock is in-process only and its signal aborts only when the caller's does.
 */
export function createMemoryVault(): Vault {
  const lock = createLocalLock();
  const deleted = new Map<string, number>();
  const uncertain = new Set<string>();
  const entries = new Map<string, MemoryEntry>();
  const id = (namespace: string, key: string) => `${namespace}\0${key}`;
  let clock = 0;
  const tick = () => {
    clock = Math.max(clock + 1, Date.now());
    return clock;
  };

  const record = (entry: MemoryEntry): VaultRecord => ({
    value: JSON.parse(entry.text) as VaultValue,
    revision: entry.revision,
    updatedAt: entry.updatedAt,
  });

  const vault: Vault = {
    holderId: 'memory',
    async get(namespace: string, key: string): Promise<VaultRecord | undefined> {
      assertEntryName(namespace, key);
      const entry = entries.get(id(namespace, key));
      return entry === undefined ? undefined : record(entry);
    },

    async put(namespace: string, key: string, value: VaultValue, options?: VaultPutOptions): Promise<VaultRecord> {
      assertEntryName(namespace, key);
      const expectRevision = options?.expectRevision;
      if (expectRevision !== undefined && expectRevision !== null) assertRevision(expectRevision);
      const text = serializeValue(value);
      const name = id(namespace, key);
      const current = entries.get(name);
      if (expectRevision === null && current !== undefined) throw new VaultError({ code: 'conflict' });
      if (typeof expectRevision === 'number' && current?.revision !== expectRevision)
        throw new VaultError({ code: 'conflict' });
      const next: MemoryEntry = {
        text,
        revision: (current?.revision ?? deleted.get(name) ?? 0) + 1,
        updatedAt: tick(),
      };
      uncertain.delete(name);
      deleted.delete(name);
      entries.set(name, next);
      return record(next);
    },

    async delete(namespace: string, key: string, options?: VaultDeleteOptions): Promise<void> {
      assertEntryName(namespace, key);
      const expectRevision = options?.expectRevision;
      if (expectRevision !== undefined) assertRevision(expectRevision);
      const name = id(namespace, key);
      if (expectRevision !== undefined && entries.get(name)?.revision !== expectRevision)
        throw new VaultError({ code: 'conflict' });
      const current = entries.get(name);
      if (current) deleted.set(name, current.revision);
      uncertain.delete(name);
      entries.delete(name);
    },

    async list(): Promise<VaultEntrySummary[]> {
      // `namespace\0key` sorts as (namespace, key) in code-unit order, the same order SQLite's BINARY gives.
      return [...entries]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, entry]) => {
          const [namespace = '', key = ''] = name.split('\0');
          return { namespace, key, revision: entry.revision, updatedAt: entry.updatedAt };
        });
    },

    withLock: lock,
    withLease<T>(namespace: string, key: string, op: (lease: VaultLease) => Promise<T>, signal?: AbortSignal) {
      return lock(
        namespace,
        key,
        async (held) => {
          let active = true;
          const check = () => {
            if (!active || held.aborted) throw new VaultError({ code: 'conflict' });
          };
          try {
            return await op({
              signal: held,
              async beginRedemption(expectRevision) {
                check();
                assertRevision(expectRevision);
                const name = id(namespace, key);
                if (entries.get(name)?.revision !== expectRevision) throw new VaultError({ code: 'conflict' });
                if (uncertain.has(name)) throw new VaultError({ code: 'uncertain' });
                uncertain.add(name);
              },
              async commit(value, expectRevision) {
                check();
                if (expectRevision !== null) assertRevision(expectRevision);
                return vault.put(namespace, key, value, { expectRevision });
              },
              async remove(expectRevision) {
                check();
                assertRevision(expectRevision);
                return vault.delete(namespace, key, { expectRevision });
              },
            });
          } finally {
            active = false;
          }
        },
        signal,
      );
    },

    status() {
      return { backend: undefined };
    },
  };
  return vault;
}
