import { defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { loadServerPackages, PO_SERVER_SCOPE_CONTRACT, type PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { PO_DB_SCOPED_PROVIDER, type PoDb } from '@agimon-ai/po-db';
import { Effect } from 'effect';

import { workflowNamespace } from '../../src/services/workflowStore/testing';
export { openWorkflowStore, workflowNamespace } from '../../src/services/workflowStore/testing';

/** Exercise the same verified package projection as host startup. */
export async function storagePackages(
  plugin: ReturnType<typeof defineEffectServerPlugin>,
  level: 'session' | 'host' | 'workspace',
) {
  const entry = {
    packageName: plugin.name,
    entry: './generated/server.ts',
    module: '/fixture/' + plugin.name + '/server.mjs',
    url: 'file:///fixture/' + plugin.name + '/server.mjs',
    scopes: [level],
    required: true,
    owners: [{ preset: 'default', layer: 'default' }],
  };
  const loaded = await loadServerPackages(level, {
    entries: [entry],
    preset: 'default',
    activeLayers: [],
    trustedStorageSources: new Map([[plugin.name, entry]]),
    importer: async () => ({ default: plugin }),
  });
  return loaded.packages;
}
export async function bindWorkflowDatabase(host: PoServerScope, db: PoDb) {
  const root = defineRoot(
    Effect.gen(function* () {
      const scope = yield* PO_SERVER_SCOPE_CONTRACT;
      const release = yield* Effect.promise(() => scope.provide(PO_DB_SCOPED_PROVIDER, () => workflowNamespace(db)));
      yield* Effect.addFinalizer(() => Effect.promise(release));
      return {};
    }),
    { publishes: [PO_DB_SCOPED_PROVIDER] },
  );
  const plugin = defineEffectServerPlugin({ name: '@agimon-ai/po-db', host: { roots: [root], contributions: {} } });
  await host.install(await storagePackages(plugin, 'host'));
  return () => host.uninstall([plugin.name]);
}
