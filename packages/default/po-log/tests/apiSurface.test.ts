import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { assertContractSurface } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { serverPlugin } from '../generated/server';
import { apiContracts } from '../src/schemas/apiContracts';

type MountedApi = Parameters<PoServerHostService['registerApi']>[0];

const scopes: PoServerScope[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
});

/** Installs the real generated server plugin at one scope and collects what it mounted. */
async function mountedApis(scope: PoServerHostService['scope']): Promise<MountedApi[]> {
  const registered: MountedApi[] = [];
  const host = {
    scope,
    context: { locality: 'local' } as unknown as PoServerHostService['context'],
    registerApi(candidate: MountedApi) {
      registered.push(candidate);
      return { mounted: true, dispose() {} };
    },
    registerMethod: () => ({ mounted: true, dispose() {} }),
    registerChannel: () => ({ mounted: true, dispose() {} }),
    mounted: () => registered.map((candidate) => candidate.basePath),
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
  const serverScope = await PoServerScope.open(scope);
  scopes.push(serverScope);
  await serverScope.serve({ host, platform: createNodePlatform() });
  expect(await serverScope.install([serverPlugin])).toEqual([serverPlugin.name]);
  return registered;
}

/**
 * Checks that what the contract promises is what the server plugin serves.
 *
 * Nothing else compares the two halves: the contract is validated for shape,
 * and the Hono app is tested directly, so an app that is never mounted, or
 * mounted under a different segment, passes both.
 *
 * Only the two scopes the contract declares are asserted. The plugin contributes
 * this API globally and the generated server entry cascades a global
 * contribution down into workspace and session, so the routes do answer at
 * session scope too; the contract deliberately does not describe that, and
 * asserting it here would read the cascade as a promise.
 */
describe('the declared API surface', () => {
  for (const scope of ['host', 'workspace'] as const) {
    it(`mounts every route the contract declares at ${scope} scope`, async () => {
      await expect(
        assertContractSurface({ contract: apiContracts, scope, apis: await mountedApis(scope) }),
      ).resolves.toBeUndefined();
    });
  }
});
