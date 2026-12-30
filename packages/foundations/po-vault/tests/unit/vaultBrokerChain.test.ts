import { expect, it, vi } from 'vitest';

import { createVaultBroker } from '../../src/exports';
import { createMemoryVault } from '../../src/services/memoryVault';
import type { Vault } from '../../src/services/vault/type';
import type { VaultSessionIdentity } from '../../src/services/vaultBroker/type';
import { VAULT_MASK, vaultChain } from '../../src/services/vaultChain';
import { vaultAddress } from '../../src/services/vaultRules';

const USER = { issuer: 'https://id.example', subject: 'alice' };

async function setup(userStore?: Vault | 'missing') {
  const host = createMemoryVault();
  const user = createMemoryVault();
  const identity: { -readonly [K in keyof VaultSessionIdentity]: VaultSessionIdentity[K] } = {
    profile: { id: 'env-1', key: 'staging' },
    generation: 1,
    workspaceId: 'ws-1',
    agentProfile: { key: 'reviewer', verified: true },
    user: USER,
  };
  const broker = createVaultBroker(host, undefined, {
    userVault: () => () => (userStore === 'missing' ? undefined : (userStore ?? user)),
  });
  const session = broker.session(
    async () => ({ ...identity }),
    () => undefined,
  );
  const layers = await vaultChain({
    environment: { id: 'env-1', key: 'staging' },
    profile: 'reviewer',
    user: USER,
    workspace: 'ws-1',
  });
  const put = (rank: number, key: string, value: unknown, namespace = 'secrets') => {
    const layer = layers.find((entry) => entry.rank === rank)!;
    const store = layer.owner === 'user' ? user : host;
    return store.put(vaultAddress(layer.segment, namespace, key).namespace, key, value as never);
  };
  return { host, user, identity, session, put };
}

it('resolves profile secrets through every layer, profile first, env over Default', async () => {
  const { session, put } = await setup();
  await put(8, 'X', 'host-default');
  expect(await session.profile.get('secrets', 'X')).toMatchObject({ value: 'host-default' });
  await put(7, 'X', 'host-env');
  expect(await session.profile.get('secrets', 'X')).toMatchObject({ value: 'host-env' });
  await put(6, 'X', 'workspace-default');
  expect(await session.profile.get('secrets', 'X')).toMatchObject({ value: 'workspace-default' });
  await put(4, 'X', 'user-default');
  await put(3, 'X', 'user-env');
  expect(await session.profile.get('secrets', 'X')).toMatchObject({ value: 'user-env' });
  await put(2, 'X', 'profile-default');
  expect(await session.profile.get('secrets', 'X')).toMatchObject({ value: 'profile-default' });
  await put(1, 'X', VAULT_MASK);
  expect(await session.profile.get('secrets', 'X')).toBeUndefined();
});

it('reads MCP companions through the chain but writes only host + current env', async () => {
  const { session, put, host, user } = await setup();
  await put(5, 'k', 'workspace', 'mcp.secret');
  expect(await session.mcp.secrets.get('k')).toMatchObject({ value: 'workspace' });
  expect(await session.mcp.secrets.getOwn('k')).toBeUndefined();
  await session.mcp.secrets.put('k', 'own');
  expect(await host.get('@env-1:mcp.secret', 'k')).toMatchObject({ value: 'own' });
  expect(await session.mcp.secrets.get('k')).toMatchObject({ value: 'workspace' });
  expect(await user.list()).toEqual([]);
});

it('resolves MCP sign-ins inherited from the profile or user layer', async () => {
  const { session, put } = await setup();
  await put(8, 'srv', 'host-signin', 'mcp.private');
  await put(4, 'srv', 'user-signin', 'mcp.private');
  expect(await session.mcp.privateConnections.get('srv')).toMatchObject({ value: 'user-signin' });
  await put(2, 'srv', 'profile-signin', 'mcp.private');
  expect(await session.mcp.privateConnections.get('srv')).toMatchObject({ value: 'profile-signin' });
  await put(3, 'tok', 'user-env', 'mcp.secret');
  expect(await session.mcp.secrets.get('tok')).toMatchObject({ value: 'user-env' });
});

for (const change of ['profile', 'user', 'workspace', 'environment'] as const) {
  it('raises conflict when the ' + change + ' changes mid-read', async () => {
    const { session, identity, user, host, put } = await setup();
    await put(8, 'Y', 'host');
    const store = change === 'user' ? user : host;
    const original = store.get.bind(store);
    vi.spyOn(store, 'get').mockImplementationOnce(async (...args) => {
      if (change === 'profile') identity.agentProfile = { key: 'other', verified: true };
      if (change === 'user') identity.user = { issuer: USER.issuer, subject: 'bob' };
      if (change === 'workspace') identity.workspaceId = 'ws-2';
      if (change === 'environment') identity.profile = { id: 'env-1', key: 'renamed' };
      return original(...args);
    });
    await expect(session.profile.get('secrets', 'Y')).rejects.toMatchObject({ code: 'conflict' });
  });
}

it('fails closed for an unverified profile and an unreachable user layer', async () => {
  const offline = {
    ...createMemoryVault(),
    get: async () => Promise.reject(Object.assign(new Error('x'), { code: 'unreachable' })),
  };
  const a = await setup(offline);
  await a.put(6, 'Z', 'workspace');
  await expect(a.session.profile.get('secrets', 'Z')).rejects.toMatchObject({ code: 'unreachable' });
  const b = await setup('missing');
  await b.put(8, 'Z', 'host');
  await expect(b.session.profile.get('secrets', 'Z')).rejects.toMatchObject({ code: 'unavailable' });
  const c = await setup();
  await c.put(8, 'Z', 'host');
  c.identity.agentProfile = { key: 'reviewer', verified: false };
  await expect(c.session.profile.get('secrets', 'Z')).rejects.toMatchObject({ code: 'unavailable' });
  c.identity.agentProfile = undefined;
  c.identity.user = undefined;
  expect(await c.session.profile.get('secrets', 'Z')).toMatchObject({ value: 'host' });
});
