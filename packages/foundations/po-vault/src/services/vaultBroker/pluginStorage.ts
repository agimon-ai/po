import { VAULT_SECRETS_NAMESPACE } from '../../constants/vault';
import { VaultError } from '../../dataTypes/VaultError';
import type { Vault } from '../vault/type';
import { isVaultMask } from '../vaultChain';
import { asVaultError, vaultAddress } from '../vaultRules';
import { lookup } from './lookup';
import type { PluginBinding, PluginStorage } from './type';

function check(signal: AbortSignal) {
  if (signal.aborted) throw new VaultError({ code: 'revoked' });
}

async function guarded<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (error) {
    throw asVaultError(error);
  }
}

/** The environment provider binds the verified owner. The plugin supplies only record keys. */
export function pluginStorage(vault: Vault, namespace: string, bind: () => Promise<PluginBinding>): PluginStorage {
  vaultAddress('default', namespace, 'check');
  if (namespace === VAULT_SECRETS_NAMESPACE || namespace.startsWith('mcp.')) throw new VaultError({ code: 'denied' });

  async function select(key: string, signal?: AbortSignal) {
    const binding = await guarded(bind);
    vaultAddress(binding.targetId, namespace, key);
    const active = signal ? AbortSignal.any([binding.signal, signal]) : binding.signal;
    check(active);
    return { binding, active };
  }

  async function locate(key: string, inherit: boolean, signal?: AbortSignal) {
    const { binding, active } = await select(key, signal);
    const target = await guarded(() => lookup(vault, binding.targetId, namespace, key, inherit));
    const { holderId } = target.identity();
    async function authorize() {
      check(active);
      target.check();
      await guarded(() => binding.authorize(target.sourceId, key, holderId));
      check(active);
      target.check();
    }
    await authorize();
    return { target, authorize, active };
  }

  const storage: PluginStorage = {
    async get(key) {
      const { target, authorize } = await locate(key, true);
      const record = await guarded(target.recheck);
      await authorize();
      return record;
    },
    put: (key, value, options) => storage.withLock(key, (_, locked) => locked.put(key, value, options)),
    delete: (key, options) => storage.withLock(key, (_, locked) => locked.delete(key, options)),
    async withSharedLock(key, op, signal) {
      const { active } = await select(key, signal);
      return vault.withLock(
        namespace,
        key,
        async (held) => {
          check(held);
          const result = await op(held);
          check(held);
          return result;
        },
        active,
      );
    },
    async withLock(key, op, signal, mode = 'local') {
      if (mode !== 'local' && mode !== 'refresh') throw new VaultError({ code: 'invalid' });
      const refresh = mode === 'refresh';
      const { target, authorize, active } = await locate(key, refresh, signal);
      if (!target.store.withLease) throw new VaultError({ code: 'unsupported' });
      return target.store.withLease(
        target.physical,
        key,
        async (lease) => {
          // A waiting refresh may see a successor only on the same physical holder.
          let revision = (await guarded(target.currentRaw))?.revision ?? null;
          let open = true;
          let writes = 0;
          async function validate(name: string) {
            if (name !== key || !open) throw new VaultError({ code: 'denied' });
            const entry = await guarded(target.currentRaw);
            await authorize();
            check(lease.signal);
            if (!open || (entry?.revision ?? null) !== revision) throw new VaultError({ code: 'conflict' });
            // A mask is a layer decision, never a value a plugin reads back.
            return entry && isVaultMask(entry.value) ? undefined : entry;
          }
          const locked: Pick<PluginStorage, 'get' | 'put' | 'delete'> = {
            get: validate,
            async put(name, value, options) {
              const expected = options?.expectRevision;
              await validate(name);
              if ((refresh || expected !== undefined) && expected !== revision)
                throw new VaultError({ code: 'conflict' });
              if (refresh) {
                if (revision === null || writes >= 2) throw new VaultError({ code: 'denied' });
                if (writes === 0) {
                  // Refuse a previous uncertain redemption before replacing its marker.
                  await lease.beginRedemption(revision);
                  await validate(name);
                }
              }
              const record = await lease.commit(value, revision);
              revision = record.revision;
              writes++;
              // Fence the marker itself before the caller can send a redemption.
              if (refresh && writes === 1) await lease.beginRedemption(revision);
              await validate(name);
              return record;
            },
            async delete(name, options) {
              if (refresh) throw new VaultError({ code: 'denied' });
              const expected = options?.expectRevision;
              await validate(name);
              if (expected !== undefined && expected !== revision) throw new VaultError({ code: 'conflict' });
              if (revision === null) return;
              await lease.remove(revision);
              revision = null;
              await authorize();
            },
          };
          try {
            await authorize();
            check(lease.signal);
            const result = await op(lease.signal, locked);
            open = false;
            // A different holder can win while a trusted callback awaits network work.
            if (revision !== null && (await guarded(target.currentRaw))?.revision !== revision)
              throw new VaultError({ code: 'conflict' });
            await authorize();
            check(lease.signal);
            return result;
          } finally {
            open = false;
          }
        },
        active,
      );
    },
  };
  return Object.freeze(storage);
}
