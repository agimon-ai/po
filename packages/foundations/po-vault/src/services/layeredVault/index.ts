import { VaultError } from '../../dataTypes/VaultError';
import type { VaultEntrySummary } from '../../types/vaultSettings';
import type { Vault } from '../vault/type';

/** Pin a single binding across selected and Default lookup, including any subsequent lease. */
function capture(device: Vault, account?: () => Vault | undefined) {
  const shared = account?.();
  const accountId = shared?.holderId;
  const primaryId = device.holderId;
  const primaryKind: 'device' | 'account' = device.status().backend === 'account' ? 'account' : 'device';
  function check() {
    if (account?.() !== shared || shared?.holderId !== accountId || device.holderId !== primaryId)
      throw new VaultError({ code: 'conflict' });
  }
  return {
    check,
    async lookup(namespace: string, key: string, skip?: Vault) {
      check();
      const own = device === skip ? undefined : await device.get(namespace, key);
      check();
      if (own === undefined && shared && shared !== skip) {
        const record = await shared.get(namespace, key);
        check();
        if (record !== undefined) return { store: shared, holder: 'account' as const, holderId: accountId, record };
      }
      return { store: device, holder: primaryKind, holderId: primaryId, record: own };
    },
  };
}

interface LayeredVault extends Vault {
  capture: () => ReturnType<typeof capture>;
}

export function captureVault(vault: Vault & Partial<Pick<LayeredVault, 'capture'>>) {
  return vault.capture?.() ?? capture(vault);
}

/** Device wins ties and owns new names. Never reinterpret an account failure as absence. */
export function createLayeredVault(device: Vault, account: () => Vault | undefined): LayeredVault {
  // Some hosts keep the adapter mounted even when no account is configured.
  const configured = () => {
    const bound = account();
    return bound?.status().accountConfigured === false ? undefined : bound;
  };
  const snapshot = () => capture(device, configured);
  return {
    capture: snapshot,
    async get(namespace, key) {
      return (await snapshot().lookup(namespace, key)).record;
    },
    async put(namespace, key, value, options) {
      const binding = snapshot();
      const { store } = await binding.lookup(namespace, key);
      binding.check();
      return store.put(namespace, key, value, options);
    },
    async delete(namespace, key, options) {
      const binding = snapshot();
      const { store } = await binding.lookup(namespace, key);
      binding.check();
      return store.delete(namespace, key, options);
    },
    async list(): Promise<VaultEntrySummary[]> {
      const binding = snapshot();
      const [own, shared] = await Promise.all([device.list(), configured()?.list() ?? []]);
      binding.check();
      const id = (entry: VaultEntrySummary) => `${entry.namespace}\0${entry.key}`;
      const names = new Set(own.map(id));
      return [...own, ...shared.filter((entry) => !names.has(id(entry)))].sort((a, b) =>
        id(a) < id(b) ? -1 : id(a) > id(b) ? 1 : 0,
      );
    },

    // Legacy host serialization. Environment-aware refresh uses the captured physical lease.
    withLock: (namespace, key, op, signal) =>
      device.withLock(
        namespace,
        key,
        async (guard) => {
          if (namespace === 'mcp.oauth' || namespace.endsWith(':mcp.oauth')) {
            const binding = snapshot();
            const target = await binding.lookup(namespace, key);
            binding.check();
            if (target.holder === 'account') throw new VaultError({ code: 'unsupported' });
          }
          return op(guard);
        },
        signal,
      ),

    status: () => device.status(),
  };
}
