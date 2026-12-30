import { tmpdir } from 'node:os';

import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_SESSION_TEMP_DIR } from '@agimon-ai/po-core/platform';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { assertContractSurface } from '@agimon-ai/po-core/testing';
import { createPoDb } from '@agimon-ai/po-db';
import { createNodePlatform, openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { serverPlugin } from '../generated/server';
import { apiContracts } from '../src/schemas/apiContracts';
import { bindWorkflowDatabase, storagePackages } from './helpers/workflowDatabase';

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
    context: {
      onNotice: () => undefined,
      locality: 'local',
      cwd: process.cwd(),
      homeDirectory: tmpdir(),
      environment: { [PO_SESSION_TEMP_DIR]: tmpdir() },
      directEvents: { publish: () => undefined, subscribe: () => () => undefined },
    } as unknown as PoServerHostService['context'],
    registerApi(candidate: MountedApi) {
      registered.push(candidate);
      return { mounted: true, dispose() {} };
    },
    registerMethod: () => ({ mounted: true, dispose() {} }),
    registerChannel: () => ({ mounted: true, dispose() {} }),
    mounted: () => registered.map((candidate) => candidate.basePath),
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
  // po/db is host scoped, so it binds on a host parent this plugin is not installed in; the
  // installed level then builds the enclosing roots itself.
  const hostScope = await PoServerScope.open('host');
  scopes.push(hostScope);
  const db = createPoDb({ database: await openNodeSqliteDatabase(':memory:') });
  await bindWorkflowDatabase(hostScope, db);
  const serverScope = scope === 'host' ? hostScope : await PoServerScope.open(scope, hostScope);
  if (serverScope !== hostScope) scopes.unshift(serverScope);
  await serverScope.serve({
    host,
    platform: createNodePlatform({ homeDirectory: tmpdir(), temporaryDirectory: tmpdir() }),
  });
  // A session mounts its workflow runtime for the session's agent, so the session binds one.
  if (scope === 'session')
    await serverScope.bind(PoHeadlessHost, {
      context: {
        sessionId: 's1',
        cwd: process.cwd(),
        environment: {},
        session: { onAdmissionReady: () => () => undefined },
        client: { notify: () => undefined },
      },
      forOwner() {
        return this;
      },
      registerTool: () => ({ dispose() {} }),
      registerCommand: () => ({ dispose() {} }),
      registerHook: () => ({ dispose() {} }),
      registerResource: () => ({ dispose() {} }),
      registerActivity: (activity: { start: (context: unknown) => unknown }) => {
        void activity.start({});
        return { dispose() {} };
      },
      registerToolRestriction: () => ({ dispose() {} }),
      subscribeSelection: () => () => undefined,
    } as unknown as PoHeadlessHostService);
  expect(
    await serverScope.install(await storagePackages(serverPlugin, scope), {
      onNotice: (message) => {
        throw new Error(message);
      },
    }),
  ).toEqual(scope === 'host' ? ['@agimon-ai/po-db', serverPlugin.name] : [serverPlugin.name]);
  return registered;
}

/**
 * Checks that what the contract promises is what the server plugin serves.
 *
 * Nothing else compares the two halves: the contract is validated for shape,
 * and the Hono app is tested directly, so an app mounted under a different
 * segment than `workflow` passes both. The browser's client now takes that
 * segment from the folder this server plugin is built out of, so a rename that
 * moved the mount would move every URL the cockpit sends with it, silently.
 *
 * All three scopes are asserted because the contract declares all three. The
 * global tree contributes the API and the generated entry cascades it into
 * workspace and session; the session tree mounts it again for a session's own
 * server, and the global contribution stands aside there, which is what keeps
 * exactly one mount at every scope.
 */
describe('the declared API surface', () => {
  for (const scope of ['host', 'workspace', 'session'] as const) {
    it(`mounts every route the contract declares at ${scope} scope, exactly once`, async () => {
      const apis = await mountedApis(scope);

      // Once, not twice. Both trees offer this API, and the global one returns
      // nothing at session scope so the session's own copy is the only mount
      // there. A second registration would answer the same URL from a second
      // Hono app with its own terminal caches.
      expect(apis.map((api) => api.basePath)).toEqual(['workflow']);
      await expect(
        assertContractSurface({ contract: apiContracts, scope, apis, mount: { sessionId: 's1' } }),
      ).resolves.toBeUndefined();
    });
  }
});
