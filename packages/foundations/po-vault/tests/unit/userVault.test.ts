import { expect, it } from 'vitest';

import { createVaultBroker } from '../../src/exports';
import { createMemoryVault } from '../../src/services/memoryVault';
import { createUserVaults } from '../../src/services/userVault';
import type { VaultMemberCall } from '../../src/services/userVault/type';
import { vaultChain } from '../../src/services/vaultChain';
import { vaultAddress } from '../../src/services/vaultRules';

const ALICE = { issuer: 'https://id.example', subject: 'alice' };
const BOB = { issuer: 'https://id.example', subject: 'bob' };

/** A fake cloud: one partition per person, keyed by the calling owner or the grant subject. */
function cloud(owner = ALICE) {
  const partitions = new Map<string, ReturnType<typeof createMemoryVault>>();
  const calls: { operation: string; grant?: unknown }[] = [];
  let online = true;
  const partition = (who: string) => {
    let vault = partitions.get(who);
    if (!vault) partitions.set(who, (vault = createMemoryVault()));
    return vault;
  };
  const call: VaultMemberCall = async (operation, input, grant) => {
    calls.push({ operation, grant });
    if (!online) throw new Error('offline');
    const who = grant ? (grant as { subject: string }).subject : owner.subject;
    const vault = partition(who);
    const { namespace = '', key = '' } = input;
    switch (operation) {
      case 'vault.member.get': {
        const record = await vault.get(namespace, key);
        return { ok: true, version: 2, ...(record ? { record } : { missing: true }) };
      }
      case 'vault.member.put':
        return {
          ok: true,
          version: 2,
          record: await vault.put(namespace, key, input.value!, { expectRevision: input.expectRevision }),
        };
      case 'vault.member.delete':
        await vault.delete(namespace, key);
        return { ok: true, version: 2 };
      case 'vault.member.list':
        return { ok: true, version: 2, entries: await vault.list() };
      case 'vault.member.lease':
        return { ok: true, version: 2 };
    }
  };
  return { call, calls, partition, setOnline: (value: boolean) => (online = value) };
}

async function userLayer(user: typeof ALICE, env = 'default') {
  const layers = await vaultChain({ environment: { id: 'env-1', key: 'staging' }, user });
  const layer = layers.find(
    (entry) => entry.owner === 'user' && entry.environment === (env === 'default' ? 'default' : 'current'),
  )!;
  return (key: string) => vaultAddress(layer.segment, 'secrets', key).namespace;
}

it('serves the signed-in person remote first, keeps a read-through copy, and refuses offline writes', async () => {
  const remote = cloud();
  const mirror = createMemoryVault();
  const vaults = createUserVaults({
    self: () => ALICE,
    call: remote.call,
    grantFor: () => undefined,
    mirror: () => mirror,
    connected: () => true,
    onMirrorError: (error) => {
      throw error;
    },
  });
  const vault = vaults(ALICE);
  const address = await userLayer(ALICE);
  await vault.put(address('A'), 'A', 'remote-value');
  expect(await remote.partition('alice').get('secrets', 'A')).toMatchObject({ value: 'remote-value' });
  expect(await mirror.get(address('A'), 'A')).toMatchObject({ value: 'remote-value' });
  const envAddress = await userLayer(ALICE, 'staging');
  await vault.put(envAddress('B'), 'B', 'env');
  expect(await remote.partition('alice').get('@staging:secrets', 'B')).toMatchObject({ value: 'env' });
  remote.setOnline(false);
  expect(await vault.get(address('A'), 'A')).toMatchObject({ value: 'remote-value' });
  await expect(vault.put(address('A'), 'A', 'offline')).rejects.toMatchObject({ code: 'unreachable' });
  expect(await mirror.get(address('A'), 'A')).toMatchObject({ value: 'remote-value' });
  remote.setOnline(true);
  await remote.partition('alice').delete('secrets', 'A');
  expect(await vault.get(address('A'), 'A')).toBeUndefined();
  expect(await mirror.get(address('A'), 'A')).toBeUndefined();
});

it('reaches another person only through their grant, writes nothing to disk, and fails closed', async () => {
  const remote = cloud();
  const mirror = createMemoryVault();
  let grant: unknown = { subject: 'bob' };
  const vaults = createUserVaults({
    self: () => ALICE,
    call: remote.call,
    grantFor: () => grant,
    mirror: () => mirror,
    connected: () => true,
    onMirrorError: (error) => {
      throw error;
    },
  });
  const vault = vaults(BOB);
  const address = await userLayer(BOB);
  await remote.partition('bob').put('secrets', 'T', 'bob-value');
  expect(await vault.get(address('T'), 'T')).toMatchObject({ value: 'bob-value' });
  expect(remote.calls.at(-1)?.grant).toEqual({ subject: 'bob' });
  expect(await mirror.list()).toEqual([]);
  remote.setOnline(false);
  await expect(vault.get(address('T'), 'T')).rejects.toMatchObject({ code: 'unreachable' });
  remote.setOnline(true);
  grant = undefined;
  await expect(vault.get(address('T'), 'T')).rejects.toMatchObject({ code: 'unavailable' });
  expect(await mirror.list()).toEqual([]);
  // A user address for someone else is refused before any call.
  const alice = await userLayer(ALICE);
  await expect(vault.get(alice('T'), 'T')).rejects.toMatchObject({ code: 'denied' });
});

it('never falls through to workspace or host values when another person is unreachable', async () => {
  const remote = cloud();
  const host = createMemoryVault();
  const vaults = createUserVaults({
    self: () => ALICE,
    call: remote.call,
    grantFor: () => undefined,
    mirror: () => host,
    connected: () => true,
    onMirrorError: (error) => {
      throw error;
    },
  });
  const broker = createVaultBroker(host, undefined, { userVault: () => vaults });
  await host.put('secrets', 'K', 'host');
  const bob = broker.session(
    async () => ({ profile: { id: 'default', key: 'default' }, generation: 1, workspaceId: 'ws', user: BOB }),
    () => undefined,
  );
  await expect(bob.profile.get('secrets', 'K')).rejects.toMatchObject({ code: 'unavailable' });
  const alice = broker.session(
    async () => ({ profile: { id: 'default', key: 'default' }, generation: 1, workspaceId: 'ws', user: ALICE }),
    () => undefined,
  );
  expect(await alice.profile.get('secrets', 'K')).toMatchObject({ value: 'host' });
  await remote.partition('alice').put('secrets', 'K', 'alice');
  expect(await alice.profile.get('secrets', 'K')).toMatchObject({ value: 'alice' });
  expect((await host.list()).map((entry) => entry.namespace).filter((ns) => ns.startsWith('@u-')).length).toBe(1);
});
