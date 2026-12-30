import { expect, it } from 'vitest';

import { createMemoryVault } from '../../src/services/memoryVault';
import { vaultChain } from '../../src/services/vaultChain';
import { serveVaultSettings } from '../../src/services/vaultSettings';
import type { VaultSettingsSources } from '../../src/services/vaultSettings/type';

const ROUTE = 'http://host/entries/layers';

function setup() {
  const host = createMemoryVault();
  const user = createMemoryVault();
  const sources: VaultSettingsSources = {
    device: host,
    async layers(scope) {
      const chain = await vaultChain({
        environment: { id: scope.environmentId, key: scope.environmentId },
        ...(scope.profileKey ? { profile: scope.profileKey } : {}),
        ...(scope.workspaceId ? { workspace: scope.workspaceId } : {}),
        user: { issuer: 'https://id.example', subject: 'owner' },
      });
      return chain.map((layer) => ({ layer, vault: layer.owner === 'user' ? user : host }));
    },
  };
  const call = async (method: string, query: Record<string, string>, body?: unknown) => {
    const url = new URL(ROUTE);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const response = await serveVaultSettings(
      sources,
      new Request(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    );
    return { status: response!.status, body: (await response!.json()) as Record<string, unknown> };
  };
  return { host, user, call };
}

it('lists names from one layer view with source, inheritance and masks, never values', async () => {
  const { call } = setup();
  const scope = { workspaceId: 'ws-1', profileKey: 'owner:p' };
  const put = (owner: string, environment: string, key: string, extra: Record<string, unknown>) =>
    call('PUT', {}, { ...scope, owner, environment, key, expectRevision: null, ...extra });
  expect((await put('host', 'default', 'A', { text: 'host-secret' })).status).toBe(200);
  expect((await put('workspace', 'default', 'B', { text: 'ws-secret' })).status).toBe(200);
  expect((await put('user', 'default', 'A', { text: 'user-secret' })).status).toBe(200);
  expect((await put('profile', 'default', 'B', { mask: true })).status).toBe(200);
  expect((await put('profile', 'default', 'C', { text: '{"$poVaultMask":1}' })).status).toBe(400);
  const fromWorkspace = await call('GET', { ...scope, owner: 'workspace', environment: 'default' });
  expect(fromWorkspace.body.entries).toEqual([
    expect.objectContaining({
      key: 'A',
      inherited: true,
      masked: false,
      sourceLayer: expect.objectContaining({ owner: 'host' }),
    }),
    expect.objectContaining({ key: 'B', inherited: false, masked: false }),
  ]);
  const fromProfile = await call('GET', { ...scope, owner: 'profile', environment: 'default' });
  expect(fromProfile.body.entries).toEqual([
    expect.objectContaining({ key: 'A', sourceLayer: expect.objectContaining({ owner: 'user' }) }),
    expect.objectContaining({ key: 'B', masked: true, inherited: false }),
  ]);
  for (const value of ['host-secret', 'ws-secret', 'user-secret'])
    expect(JSON.stringify(fromProfile.body)).not.toContain(value);
});

it('refuses a layer the selection cannot reach and keeps writes on the named layer', async () => {
  const { call, host } = setup();
  const missing = await call('GET', { owner: 'profile', environment: 'default' });
  expect(missing.status).toBe(409);
  await call(
    'PUT',
    {},
    { workspaceId: 'ws-1', owner: 'workspace', environment: 'default', key: 'K', text: 'v', expectRevision: null },
  );
  expect((await host.list()).map((entry) => entry.namespace)).toEqual([
    expect.stringMatching(/^@w-[0-9a-f]{32}:secrets$/u),
  ]);
  const removed = await call('DELETE', {
    workspaceId: 'ws-1',
    owner: 'workspace',
    environment: 'default',
    key: 'K',
    revision: '1',
  });
  expect(removed.status).toBe(200);
  expect(await host.list()).toEqual([]);
});

it('returns undefined on cloud hosts without layer support and 503 on non-cloud hosts', async () => {
  const cloud = { account: createMemoryVault(), cloud: { owner: 'org' as const, canManage: true } };
  expect(await serveVaultSettings(cloud, new Request(ROUTE + '/options'))).toBeUndefined();
  expect(await serveVaultSettings(cloud, new Request(ROUTE + '?owner=host&environment=default'))).toBeUndefined();
  const local = await serveVaultSettings({}, new Request(ROUTE + '/options'));
  expect(local?.status).toBe(503);
  const localLayers = await serveVaultSettings({}, new Request(ROUTE + '?owner=host&environment=default'));
  expect(localLayers?.status).toBe(503);
});
