import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { createVaultBroker } from '../../src/exports';
import { createMemoryVault } from '../../src/services/memoryVault';
import { createLayeredPluginVaultProvider, pluginNamespace } from '../../src/services/vaultBroker/pluginVault';
import type { VaultEnvironments } from '../../src/services/vaultBroker/type';

const { hostCrypto } = createNodePlatform();

const PLUGIN = '@fixture/layered';
const OTHER = '@fixture/other';

function setup() {
  const host = createMemoryVault();
  const user = createMemoryVault();
  const broker = createVaultBroker(host, undefined, { userVault: () => () => user });
  const identity = {
    profile: { id: 'env-1', key: 'staging' },
    generation: 1,
    workspaceId: 'ws-1',
    agentProfile: { key: 'reviewer', verified: true },
    user: { issuer: 'https://id.example', subject: 'alice' },
  };
  const environments: VaultEnvironments = {
    listEnvironments: async () => [],
    validate: async () => undefined,
    current: async () => ({ profile: { id: 'default', key: 'default', label: 'Default' }, generation: 1 }),
    subscribe: () => () => {},
  };
  const session = broker.session(
    async () => identity,
    () => undefined,
    'sess-1',
  );
  const lifetime = new AbortController();
  const sessionVaults = createLayeredPluginVaultProvider(broker, environments, lifetime.signal, 'session', hostCrypto);
  const workspaceVaults = createLayeredPluginVaultProvider(
    broker,
    environments,
    lifetime.signal,
    'workspace',
    hostCrypto,
  );
  const own = vi.fn();
  const forSession = (caller: string) =>
    sessionVaults.forCaller(caller, () => true, own, { level: 'session', sessionId: 'sess-1', workspaceId: 'ws-1' });
  const forWorkspace = (caller: string, workspaceId: string) =>
    workspaceVaults.forCaller(caller, () => true, own, { level: 'workspace', workspaceId });
  return { host, user, broker, identity, session, forSession, forWorkspace };
}

it('reaches every session layer, merges per key and writes only the named layer', async () => {
  const { forSession, host, user } = setup();
  const vault = forSession(PLUGIN);
  expect((await vault.layers()).map((l) => l.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  await vault.layer({ owner: 'host', environment: 'default' }).put('token', 'host');
  expect((await vault.get('token'))?.value).toBe('host');
  await vault.layer({ owner: 'workspace', environment: 'current' }).put('token', 'workspace');
  expect((await vault.get('token'))?.value).toBe('workspace');
  await vault.layer({ owner: 'user', environment: 'default' }).put('token', 'user');
  expect((await vault.get('token'))?.value).toBe('user');
  expect((await user.list()).every((e) => e.namespace.includes(pluginNamespace(PLUGIN, 'pe', hostCrypto)))).toBe(true);
  await vault.layer({ owner: 'profile', environment: 'current' }).mask('token');
  expect(await vault.get('token')).toBeUndefined();
  expect(await vault.list()).toEqual([]);
  expect(await vault.layer({ owner: 'host', environment: 'default' }).get('token')).toMatchObject({ value: 'host' });
  expect(await vault.layer({ owner: 'workspace', environment: 'current' }).list()).toEqual(['token']);
  // Host Default rows are the same rows po/plugin-environment-vault reads: no data moves.
  expect(await host.get(pluginNamespace(PLUGIN, 'pe', hostCrypto), 'token')).toMatchObject({ value: 'host' });
});

it('rejects the mask value through plain writes', async () => {
  const { forSession } = setup();
  const layer = forSession(PLUGIN).layer({ owner: 'host', environment: 'current' });
  await expect(layer.put('k', { $poVaultMask: 1 })).rejects.toMatchObject({ code: 'invalid' });
});

it('isolates plugins and closed namespaces', async () => {
  const { forSession } = setup();
  await forSession(PLUGIN).layer({ owner: 'workspace', environment: 'default' }).put('shared', 'mine');
  expect(await forSession(OTHER).get('shared')).toBeUndefined();
  expect(() => forSession('secrets')).not.toThrow();
  expect(pluginNamespace('secrets', 'pe', hostCrypto)).not.toBe('secrets');
});

it('shows workspace writes only in the same workspace and hides other layers from workspace code', async () => {
  const { forSession, forWorkspace } = setup();
  await forSession(PLUGIN).layer({ owner: 'workspace', environment: 'default' }).put('w', 'ws-1');
  await forSession(PLUGIN).layer({ owner: 'profile', environment: 'default' }).put('p', 'profile');
  const same = forWorkspace(PLUGIN, 'ws-1');
  expect((await same.layers()).map((l) => l.owner)).toEqual(['workspace', 'host']);
  expect((await same.get('w'))?.value).toBe('ws-1');
  expect(await same.get('p')).toBeUndefined();
  expect(await forWorkspace(PLUGIN, 'ws-2').get('w')).toBeUndefined();
  expect(() => same.layer({ owner: 'profile', environment: 'default' })).not.toThrow();
  await expect(same.layer({ owner: 'profile', environment: 'default' }).get('p')).rejects.toMatchObject({
    code: 'unavailable',
  });
});

it('fails after the session is gone or its identity changes mid-read', async () => {
  const { forSession, session, identity, host } = setup();
  const vault = forSession(PLUGIN);
  await vault.layer({ owner: 'host', environment: 'default' }).put('k', 1);
  const original = host.get.bind(host);
  vi.spyOn(host, 'get').mockImplementationOnce(async (...args) => {
    identity.workspaceId = 'ws-2';
    return original(...args);
  });
  await expect(vault.get('k')).rejects.toMatchObject({ code: 'conflict' });
  session.dispose();
  await expect(vault.get('k')).rejects.toMatchObject({ code: 'unavailable' });
});
