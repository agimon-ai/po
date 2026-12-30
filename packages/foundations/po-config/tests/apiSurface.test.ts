import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { assertContractSurface } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it } from 'vitest';

import { serverPlugin } from '../generated/server';
import { apiContracts } from '../src/schemas/apiContracts';

type MountedApi = Parameters<PoServerHostService['registerApi']>[0];

/** Collect local registrations before the runtime can fall back to a parent handler. */
async function installApis(scope: PoServerHostService['scope'], serverScope: PoServerScope): Promise<MountedApi[]> {
  const registered: MountedApi[] = [];
  const host = {
    scope,
    context: { locality: 'local', homeDirectory: '/tmp/po-test-home' } as unknown as PoServerHostService['context'],
    registerApi(candidate: MountedApi) {
      registered.push(candidate);
      return { mounted: true, dispose() {} };
    },
    registerMethod: () => ({ mounted: true, dispose() {} }),
    registerChannel: () => ({ mounted: true, dispose() {} }),
    mounted: () => registered.map((candidate) => candidate.basePath),
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
  await serverScope.serve({ host, platform: createNodePlatform() });
  // A failed install is reported as a notice rather than thrown, so it is collected here.
  const notices: string[] = [];
  await serverScope.install([serverPlugin], { onNotice: (notice) => notices.push(notice) });
  expect(notices).toEqual([]);
  return registered;
}

async function checkMountedApis(scope: 'host' | 'workspace'): Promise<void> {
  const host = await PoServerScope.open('host');
  try {
    const hostApis = await installApis('host', host);
    if (scope === 'host') return await assertContractSurface({ contract: apiContracts, scope, apis: hostApis });
    // A standalone workspace also builds host contributions, hiding a missing workspace route.
    const workspace = await PoServerScope.open('workspace', host);
    try {
      await assertContractSurface({ contract: apiContracts, scope, apis: await installApis('workspace', workspace) });
    } finally {
      await workspace.dispose();
    }
  } finally {
    await host.dispose();
  }
}

/**
 * Checks that what the contract promises is what the server plugin serves.
 *
 * Nothing else compares the two halves: the contract is validated for shape and
 * the mount is tested directly through `createSettingsApi`, so a mount registered
 * under a different segment, or not registered at all, passes both.
 *
 * Only global and workspace, which are the scopes the contract declares. A
 * session host gets no settings mount at all: the routed contribution answers
 * `undefined` there and the mount itself throws if it is started anyway, so
 * there is nothing to compare.
 */
describe('the declared API surface', () => {
  for (const scope of ['host', 'workspace'] as const) {
    it(`mounts every route the contract declares at ${scope} scope`, async () => {
      await expect(checkMountedApis(scope)).resolves.toBeUndefined();
    });
  }
});
