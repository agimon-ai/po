import { normalizeFederationOperations } from '@agimon-ai/po-core';
import { expect, it } from 'vitest';

import { defineWebPlugin } from '../../src/extensions/webPlugin';
import { parseApiContract } from '../../src/schemas/apiContracts';
import { createPoPluginRegistry, poPluginMountFromWire } from '../../src/schemas/pluginProtocol';
import { declaredServerPackagesOf } from '../../src/schemas/serverPlugin';
import { defineServiceContract } from '../../src/schemas/serverScope';
import { hubRevision, setHubRevisions } from '../../src/web/services/hubRevisions';

const refusal = "The 'global' scope was renamed to 'host'. Update this client.";

it('refuses old manifest scopes with an actionable message', () => {
  expect(() =>
    declaredServerPackagesOf('/legacy', {
      name: 'legacy',
      poServer: { entry: './src/server.ts', dist: './dist/server.js', scopes: ['global'] },
    }),
  ).toThrow(refusal);
});

it('refuses old service contract scopes', () => {
  expect(() => defineServiceContract('legacy', { scope: 'global' as never })).toThrow(refusal);
});

it('refuses old mounts on the registry and wire boundaries', async () => {
  await expect(
    createPoPluginRegistry().invoke(
      { mount: { scope: 'global' }, service: 'test', method: 'echo', input: {} },
      'client-to-server',
    ),
  ).rejects.toThrow(refusal);
  expect(() => poPluginMountFromWire({ scope: 'global' } as never)).toThrow(refusal);
});

it('refuses old revision topics, including host-prefixed topics', () => {
  expect(() => setHubRevisions('legacy', { 'global:remote': 4 })).toThrow(refusal);
  expect(() => hubRevision('h1/global:remote')).toThrow(refusal);
});

it('refuses old federation and API contract scopes', () => {
  expect(() => normalizeFederationOperations([{ scope: 'global', names: ['list'] }])).toThrow(refusal);
  expect(() => parseApiContract({ version: 1, http: [{ scope: 'global' }], sockets: [], dynamic: [] })).toThrow(
    refusal,
  );
});

it('refuses old web plugin levels', () => {
  expect(() => defineWebPlugin({ id: 'legacy', global: {} } as never)).toThrow(refusal);
});
