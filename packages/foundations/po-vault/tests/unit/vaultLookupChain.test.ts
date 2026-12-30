import { expect, it } from 'vitest';

import { createMemoryVault } from '../../src/services/memoryVault';
import type { Vault } from '../../src/services/vault/type';
import { lookupChain, type ChainStore } from '../../src/services/vaultBroker/lookup';
import { VAULT_MASK, vaultChain } from '../../src/services/vaultChain';
import { vaultAddress } from '../../src/services/vaultRules';

const ENV = { id: 'env-1', key: 'staging' };
const NS = 'secrets';

async function chain() {
  const host = createMemoryVault();
  const user = createMemoryVault();
  const layers = await vaultChain({
    environment: ENV,
    profile: 'reviewer',
    user: { issuer: 'https://id.example', subject: 'alice' },
    workspace: 'ws-1',
  });
  const stores: ChainStore[] = layers.map((layer) => ({ layer, vault: layer.owner === 'user' ? user : host }));
  const put = (rank: number, key: string, value: unknown) => {
    const store = stores.find((entry) => entry.layer.rank === rank)!;
    return (store.vault as Vault).put(vaultAddress(store.layer.segment, NS, key).namespace, key, value as never);
  };
  return { host, user, stores, put };
}

it('resolves each key from the highest of eight layers without merging values', async () => {
  const { stores, put } = await chain();
  for (let rank = 8; rank >= 1; rank--) {
    await put(rank, 'K' + rank, { rank });
    for (let lower = rank; lower <= 8; lower++) await put(lower, 'K' + rank, { rank: lower, extra: true });
  }
  for (let rank = 1; rank <= 8; rank++) {
    const found = await lookupChain(stores, NS, 'K' + rank, true);
    expect(found.record?.value).toEqual({ rank, extra: true });
    expect(found.layer.rank).toBe(rank);
  }
  await put(8, 'only-host', 'h');
  expect((await lookupChain(stores, NS, 'only-host', true)).layer).toMatchObject({
    owner: 'host',
    environment: 'default',
  });
});

it('lets workspace beat host env and a profile mask hide the user value', async () => {
  const { stores, put } = await chain();
  await put(7, 'A', 'host-env');
  await put(6, 'A', 'workspace-default');
  expect((await lookupChain(stores, NS, 'A', true)).record?.value).toBe('workspace-default');
  await put(3, 'B', 'user-env');
  await put(2, 'B', VAULT_MASK);
  const masked = await lookupChain(stores, NS, 'B', true);
  expect(masked.record).toBeUndefined();
  expect(masked.masked).toBe(true);
  expect(masked.layer).toMatchObject({ owner: 'profile', environment: 'default' });
});

it('writes only to the first layer when not inheriting', async () => {
  const { stores, host, user, put } = await chain();
  await put(8, 'C', 'host-default');
  const target = await lookupChain(stores.slice(4), NS, 'C', false);
  expect(target.record).toBeUndefined();
  await target.store.put(target.physical, 'C', 'workspace', { expectRevision: target.revision });
  expect(await host.get(NS, 'C')).toMatchObject({ value: 'host-default' });
  expect((await lookupChain(stores, NS, 'C', true)).record?.value).toBe('workspace');
  expect(await user.list()).toEqual([]);
});

it('throws when a layer cannot answer instead of falling through', async () => {
  const { stores, put } = await chain();
  await put(8, 'D', 'host');
  const broken = stores.map((entry) =>
    entry.layer.owner === 'user'
      ? {
          ...entry,
          vault: {
            ...entry.vault,
            get: async () => Promise.reject(Object.assign(new Error('x'), { code: 'unreachable' })),
          },
        }
      : entry,
  );
  await expect(lookupChain(broken, NS, 'D', true)).rejects.toMatchObject({ code: 'unreachable' });
});
