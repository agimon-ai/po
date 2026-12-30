import { VaultError } from '../../dataTypes/VaultError';
import type { Vault } from '../vault/type';
import { assertEntryName } from '../vaultRules';

/**
 * `Vault.withLock` for a vault whose lock only has to hold inside this process: calls on one name
 * run one after another, and the op's signal aborts only when the caller's does.
 */
export function createLocalLock(): Vault['withLock'] {
  const locks = new Map<string, Promise<void>>();
  return async (namespace, key, op, signal) => {
    assertEntryName(namespace, key);
    if (typeof op !== 'function') throw new VaultError({ code: 'invalid' });
    const name = `${namespace}\0${key}`;
    const previous = locks.get(name) ?? Promise.resolve();
    const run = previous.then(async () => {
      signal?.throwIfAborted();
      const controller = new AbortController();
      const onAbort = () => controller.abort(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        return await op(controller.signal);
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    });
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    locks.set(name, tail);
    try {
      return await run;
    } finally {
      if (locks.get(name) === tail) locks.delete(name);
    }
  };
}
