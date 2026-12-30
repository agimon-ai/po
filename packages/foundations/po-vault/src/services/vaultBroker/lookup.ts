import { VaultError } from '../../dataTypes/VaultError';
import type { VaultChainLayer } from '../../types/vaultLayers';
import { captureVault } from '../layeredVault';
import type { Vault, VaultLease, VaultRecord } from '../vault/type';
import { isVaultMask } from '../vaultChain';
import { vaultAddress } from '../vaultRules';

/** One readable layer: where it sits in the chain and the store that holds it. */
export interface ChainStore {
  readonly layer: Pick<VaultChainLayer, 'rank' | 'owner' | 'environment' | 'segment'>;
  readonly vault: Vault;
}

const DEFAULT_ID = 'default';
/** Host layers sit at the bottom of the eight-layer chain. */
const HOST_CURRENT_RANK = 7;
const HOST_DEFAULT_RANK = 8;

/** The two host layers today's callers know: the selected environment, then Default. */
export function hostLayers(vault: Vault, targetId: string): ChainStore[] {
  const hostDefault: ChainStore = {
    layer: { rank: HOST_DEFAULT_RANK, owner: 'host', environment: 'default', segment: DEFAULT_ID },
    vault,
  };
  if (targetId === DEFAULT_ID) return [hostDefault];
  return [
    { layer: { rank: HOST_CURRENT_RANK, owner: 'host', environment: 'current', segment: targetId }, vault },
    hostDefault,
  ];
}
/** A missing selected entry can be a write target. Only reads may inherit. */
export function lookup(vault: Vault, targetId: string, namespace: string, key: string, inherit: boolean) {
  return lookupChain(hostLayers(vault, targetId), namespace, key, inherit);
}

/**
 * Walks layers highest first and stops at the first record or mask. The first layer is the write target when
 * `inherit` is false. A layer that cannot answer throws: absence is never inferred from a failure.
 */
export async function lookupChain(layers: readonly ChainStore[], namespace: string, key: string, inherit: boolean) {
  if (layers.length === 0) throw new VaultError({ code: 'unavailable' });
  const bindings = new Map<Vault, ReturnType<typeof captureVault>>();
  const bind = (vault: Vault) => {
    let binding = bindings.get(vault);
    if (!binding) bindings.set(vault, (binding = captureVault(vault)));
    return binding;
  };
  const addresses = layers.map(({ layer }) => vaultAddress(layer.segment, namespace, key).namespace);
  for (const { vault } of layers) bind(vault);
  const check = () => {
    for (const binding of bindings.values()) binding.check();
  };
  const reach = inherit ? layers.length : 1;

  async function read(skip?: { index: number; store: Vault }) {
    let first: Awaited<ReturnType<typeof at>> | undefined;
    for (let index = 0; index < reach; index++) {
      const found = await at(index, skip?.index === index ? skip.store : undefined);
      first ??= found;
      if (found.raw !== undefined) return found;
    }
    return first!;
  }
  async function at(index: number, skip?: Vault) {
    const { layer, vault } = layers[index]!;
    const physical = addresses[index]!;
    const local = await bind(vault).lookup(physical, key, skip);
    const raw: VaultRecord | undefined = local.record;
    const masked = raw !== undefined && isVaultMask(raw.value);
    return {
      ...local,
      index,
      layer,
      raw,
      masked,
      record: masked ? undefined : raw,
      sourceId: layer.segment,
      physical,
    };
  }

  const selected = await read();
  const { store, physical, sourceId, record, raw, masked, holder, holderId, layer, index } = selected;
  const revision = raw?.revision ?? null;
  const updatedAt = raw?.updatedAt;
  async function current() {
    const next = await read();
    if (next.store !== store || next.index !== index) throw new VaultError({ code: 'conflict' });
    return next.record;
  }
  /** The stored record even when it is a mask, for revision checks inside a lease. */
  async function currentRaw() {
    const next = await read();
    if (next.store !== store || next.index !== index) throw new VaultError({ code: 'conflict' });
    return next.raw;
  }
  async function recheck() {
    const next = await read();
    if (next.store !== store || next.index !== index) throw new VaultError({ code: 'conflict' });
    if ((next.raw?.revision ?? null) !== revision || next.raw?.updatedAt !== updatedAt)
      throw new VaultError({ code: 'conflict' });
    return next.record;
  }
  return {
    store,
    physical,
    sourceId,
    layer,
    masked,
    record,
    revision,
    check,
    /** What a reader would see once this record is gone: the next holder of the same layer, then lower layers. */
    afterRemoval: () => read({ index, store }),
    current,
    currentRaw,
    recheck,
    identity() {
      if (!holderId) throw new VaultError({ code: 'unsupported' });
      return { holder, holderId };
    },
    async leased<T>(gate: () => Promise<void>, run: (lease: VaultLease) => Promise<T>, signal?: AbortSignal) {
      if (!store.withLease) throw new VaultError({ code: 'unsupported' });
      await gate();
      check();
      return store.withLease(
        physical,
        key,
        async (lease) => {
          await recheck();
          await gate();
          check();
          if (lease.signal.aborted) throw new VaultError({ code: 'conflict' });
          return run(lease);
        },
        signal,
      );
    },
  };
}
