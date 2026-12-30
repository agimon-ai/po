import { VaultError } from '../../dataTypes/VaultError';
import type { VaultLayerRef, VaultLayerSelector } from '../../types/vaultLayers';
import type { VaultRecord } from '../vault/type';
import { assertNotMask, VAULT_MASK } from '../vaultChain';
import { vaultAddress } from '../vaultRules';
import { lookupChain, type ChainStore } from './lookup';
import { pluginStorage } from './pluginStorage';
import type { PluginLayerStorage, PluginVault } from './type';

/** Resolves the caller's reachable layers fresh, with a check that the identity has not changed since. */
export type PluginChain = (signal: AbortSignal) => Promise<{ stores: ChainStore[]; check: () => Promise<void> }>;

const ref = ({ layer }: ChainStore): VaultLayerRef => ({
  rank: layer.rank,
  owner: layer.owner,
  environment: layer.environment,
});

/**
 * A plugin's own namespace across every layer its scope reaches. Reads merge per key, highest layer first;
 * writes and masks name one layer. The plugin never sees raw ids, other namespaces, `secrets` or `mcp.*`.
 */
export function createLayeredPluginVault(namespace: string, chain: PluginChain, live: AbortSignal): PluginVault {
  // Fails here, before any data access, for a namespace plugins may not hold.
  pluginStorage({} as never, namespace, async () => {
    throw new VaultError({ code: 'denied' });
  });
  function checked(signal?: AbortSignal) {
    const active = signal ? AbortSignal.any([live, signal]) : live;
    if (active.aborted) throw new VaultError({ code: 'revoked' });
    return active;
  }
  async function resolve(signal?: AbortSignal) {
    const active = checked(signal);
    const resolved = await chain(active);
    checked(signal);
    return resolved;
  }
  const physical = (store: ChainStore) => vaultAddress(store.layer.segment, namespace, 'k').namespace;

  async function keysOf(store: ChainStore) {
    const wanted = physical(store);
    return (await store.vault.list()).filter((entry) => entry.namespace === wanted).map((entry) => entry.key);
  }

  function layer(selector: VaultLayerSelector): PluginLayerStorage {
    async function pick(signal?: AbortSignal) {
      const { stores, check } = await resolve(signal);
      const store = stores.find(
        (entry) => entry.layer.owner === selector.owner && entry.layer.environment === selector.environment,
      );
      if (!store) throw new VaultError({ code: 'unavailable' });
      return { store, check };
    }
    // Bound per call so a layer change between calls is never served from a stale address.
    async function storage(signal?: AbortSignal) {
      const { store, check } = await pick(signal);
      const segment = store.layer.segment;
      const active = checked(signal);
      return pluginStorage(store.vault, namespace, async () => ({
        targetId: segment,
        signal: active,
        async authorize(sourceId) {
          // A layer handle never reaches past its own layer, not even to Default.
          if (sourceId !== segment) throw new VaultError({ code: 'denied' });
          await check();
          checked(signal);
        },
      }));
    }
    const handle: PluginLayerStorage = {
      layer: selector,
      get: async (key) => (await storage()).get(key),
      async put(key, value, options) {
        assertNotMask(value);
        return (await storage()).put(key, value, options);
      },
      delete: async (key, options) => (await storage()).delete(key, options),
      withLock: async (key, op, signal, mode) =>
        (await storage(signal)).withLock(
          key,
          (lockSignal, locked) =>
            op(lockSignal, {
              ...locked,
              put(name, value, putOptions) {
                assertNotMask(value);
                return locked.put(name, value, putOptions);
              },
            }),
          signal,
          mode,
        ),
      withSharedLock: async (key, op, signal) => (await storage(signal)).withSharedLock(key, op, signal),
      async mask(key) {
        await (await storage()).withLock(key, (_signal, locked) => locked.put(key, VAULT_MASK));
      },
      async list() {
        const { store, check } = await pick();
        const keys = await keysOf(store);
        await check();
        return keys;
      },
    };
    return Object.freeze(handle);
  }

  return Object.freeze({
    async get(key: string, signal?: AbortSignal): Promise<VaultRecord | undefined> {
      const { stores, check } = await resolve(signal);
      const found = await lookupChain(stores, namespace, key, true);
      found.check();
      await check();
      return found.record;
    },
    async list(signal?: AbortSignal) {
      const { stores, check } = await resolve(signal);
      const names = new Set<string>();
      for (const store of stores) for (const key of await keysOf(store)) names.add(key);
      const out: { key: string; layer: VaultLayerRef }[] = [];
      for (const key of [...names].sort()) {
        const found = await lookupChain(stores, namespace, key, true);
        if (found.record !== undefined) out.push({ key, layer: ref({ layer: found.layer, vault: found.store }) });
      }
      await check();
      return out;
    },
    async layers(signal?: AbortSignal) {
      const { stores } = await resolve(signal);
      return stores.map(ref);
    },
    layer,
  });
}
