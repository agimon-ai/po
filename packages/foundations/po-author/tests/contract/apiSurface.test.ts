import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { assertContractSurface } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { serverPlugin } from '../../generated/server';
import { apiContracts } from '../../src/schemas/apiContracts';

type MountedApi = Parameters<PoServerHostService['registerApi']>[0];

const dirs: string[] = [];
const scopes: PoServerScope[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Applies the real generated server plugin at one scope and collects what it mounted. */
async function mountedApis(scope: PoServerHostService['scope']): Promise<MountedApi[]> {
  const registered: MountedApi[] = [];
  const host = {
    scope,
    context: { locality: 'local' } as unknown as PoServerHostService['context'],
    registerApi(candidate: MountedApi) {
      registered.push(candidate);
      return { mounted: true, dispose() {} };
    },
    registerMethod: () => ({ dispose() {} }),
    registerChannel: () => ({ dispose() {} }),
    mounted: () => registered.map((candidate) => candidate.basePath),
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
  // A scope root of the host's level: the plugin reads the server scope at every level.
  const serverScope = await PoServerScope.open(scope);
  scopes.push(serverScope);
  await serverScope.serve({ host, platform: createNodePlatform() });
  expect(await serverScope.install([serverPlugin])).toEqual([serverPlugin.name]);
  return registered;
}

/**
 * Checks that what the contract promises is what the server plugin serves.
 *
 * Twelve session routes are declared across three Hono apps that the mount
 * folds into one, and nothing compared the two halves before this: a bridge
 * path could move in the app and stay put in the contract, and only a browser
 * hitting a 404 would say so.
 */
describe('the declared API surface', () => {
  it('mounts every route the contract declares at session scope', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'po-author-surface-'));
    dirs.push(cwd);

    await expect(
      assertContractSurface({
        contract: apiContracts,
        scope: 'session',
        apis: await mountedApis('session'),
        mount: { sessionId: 's1', cwd },
      }),
    ).resolves.toBeUndefined();
  });
});
