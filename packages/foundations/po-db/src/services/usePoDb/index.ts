import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import { PO_DB_SCOPED_CONTRACT, PO_DB_STATUS_CONTRACT } from '../../schemas/contracts';
import type { ScopedPoDbNamespace, ScopedPoDbSessionHook } from './scoped';

type Teardown = () => void | Promise<void>;

export interface UsePoDbOptions {
  /** Idempotent cleanup of one purged session's rows; replayed on mount for purges missed while unloaded. */
  readonly onSessionRemoved?: ScopedPoDbSessionHook;
  /**
   * Builds the package's service over a migrated namespace and binds what it derives (contracts, alarms). Its
   * teardown runs before the next binding, on withdrawal, and when the root closes.
   */
  readonly onBind: (namespace: ScopedPoDbNamespace) => Promise<Teardown | void> | Teardown | void;
  /** `po/db` cannot serve this package: unavailable at the host, or this package's migration failed. */
  readonly onUnavailable?: (message: string, error?: unknown) => void;
}

/** Follow the admitted namespace, replay missed purges and serialize setup and withdrawal. */
export function usePoDb(scope: PoServerScopeService, options: UsePoDbOptions): () => void {
  let generation: Promise<void> = Promise.resolve();
  const report = (message: string, error?: unknown) => options.onUnavailable?.(message, error);
  const stopStatus = scope.follow(PO_DB_STATUS_CONTRACT, (status) => {
    if (status.status === 'unavailable')
      report(`po/db unavailable (${status.reason})`, 'error' in status ? status.error : undefined);
    // The host publishes the scoped provider before ready. A denied follower never fires.
    else if (!scope.resolve(PO_DB_SCOPED_CONTRACT)) report(`po/db access denied for ${scope.owner.packageName}`);
  });
  const stopDb = scope.follow(PO_DB_SCOPED_CONTRACT, (admission) => {
    // Observe failures immediately, even if the preceding generation is still draining.
    void admission.catch(() => undefined);
    const binding: { closed: boolean; teardown?: Teardown; unhook?: () => void } = { closed: false };
    generation = generation
      .then(async () => {
        if (binding.closed) return;
        const namespace = await admission;
        if (binding.closed) return;
        if (options.onSessionRemoved !== undefined)
          binding.unhook = await namespace.onSessionRemoved(options.onSessionRemoved);
        if (binding.closed) {
          binding.unhook?.();
          return;
        }
        binding.teardown = (await options.onBind(namespace)) ?? undefined;
      })
      .catch((error: unknown) => report(`po/db migration for ${scope.owner.packageName} failed`, error));
    return () => {
      binding.closed = true;
      // Serialized behind this generation's setup and before the next binding's.
      generation = generation
        .then(async () => {
          binding.unhook?.();
          await binding.teardown?.();
        })
        .catch((error: unknown) => report(`po/db teardown for ${scope.owner.packageName} failed`, error));
    };
  });
  scope.own(() => generation);
  return () => {
    stopStatus();
    stopDb();
  };
}
