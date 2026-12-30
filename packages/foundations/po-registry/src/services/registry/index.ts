import type { DbExecutor } from '@agimon-ai/po-contract/db';
import type { RegistryLeaseStore } from '@agimon-ai/po-core/server';
import type { PoDb } from '@agimon-ai/po-db';

import { leaseTransaction } from './leases';
import { sessionRepositories } from './sessions';
import { storage, transactionStorage } from './storage';

/** For use only inside a host transaction, including session purge or sandbox handoff. */
export function createRegistryTransaction(tx: DbExecutor, homeScope: string) {
  return sessionRepositories(transactionStorage(tx), homeScope);
}
export function createRegistryStore(db: PoDb, homeScope: string, authorityScope = homeScope) {
  const store = storage(db);
  const leases: RegistryLeaseStore = {
    authorityScope,
    transaction: (fn) => store.transaction((tx) => fn(leaseTransaction(tx, authorityScope))),
  };
  return { ...sessionRepositories(store.read, homeScope), leases };
}
export type RegistryStore = ReturnType<typeof createRegistryStore>;
