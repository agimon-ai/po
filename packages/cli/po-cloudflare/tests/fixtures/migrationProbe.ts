import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import { defineRoot, defineEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { createPoPluginRegistry } from '@agimon-ai/po-core/pluginProtocol';
import {
  createPoServerHost,
  defineServiceContract,
  loadServerPackages,
  PoServerScope,
  type PoServerPackageFailure,
} from '@agimon-ai/po-core/serverPlugin';
import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import type { DurableObjectState } from '@cloudflare/workers-types';
import * as lite from 'drizzle-orm/sqlite-core';
import { Effect } from 'effect';

import { createDurableObjectPlatform } from '../../src/composition/platform';
import { EDGE_PACKAGE_ENTRIES, loadEdgePackages } from '../../src/composition/serverPackages';
import { probeManifest, probeMigrations } from './probeMigrations';

const marker = defineSqliteModel(({ table }) => ({
  marker: table('marker', { id: lite.integer('id').primaryKey() }),
}));

export async function migrationProbe(state: DurableObjectState, lose: boolean) {
  const platform = createDurableObjectPlatform({ storage: state.storage, objectId: state.id.toString() });
  const connection = await platform.dbAdapter.open({ kind: 'sqlite-memory' }, BACKGROUND_CONTEXT);
  const { supportsSavepoints, maxBindParams, maxStringBytes } = connection.capabilities;
  if (supportsSavepoints || maxBindParams !== 100 || maxStringBytes !== 2_000_000)
    throw new Error('Expected Durable Object SQLite limits');
  const [row] = await connection.allRows(
    'SELECT a.id, b.id FROM (SELECT 0 AS id) a JOIN (SELECT 100 AS id) b ON b.id = a.id + ? WHERE a.id = ?',
    100,
    0,
  );
  if (row?.length !== 2 || row[0] !== 0 || row[1] !== 100) throw new Error('Lost positional join columns');
  const [blob] = await connection.allRows('SELECT ? AS value, ? AS value', new Uint8Array([42]), null);
  if (!(blob?.[0] instanceof Uint8Array) || blob[0][0] !== 42 || blob[1] !== null)
    throw new Error('Lost positional values');
  const host = createPoServerHost({
    mountChannel: () => ({ dispose() {} }),
    pluginRegistry: createPoPluginRegistry(),
    scope: 'host',
    context: { scope: 'host', homeDirectory: platform.homeDirectory, onNotice: console.warn },
  });
  const scope = await PoServerScope.open('host');
  const events: string[] = [];
  const name = '@po-test/edge-forward';
  const prefix = sanitizePluginDbPrefix(name);
  const phase = () =>
    state.storage.sql.exec('SELECT name FROM sqlite_master WHERE name = ?', prefix + '_marker').toArray().length
      ? 'after-sql'
      : 'before-sql';

  const dependency = defineServiceContract<number>('test/edge-dependency', { scope: 'host' });
  try {
    await scope.serve({ host, platform });
    const withdraw = await scope.bind(dependency, 1);
    const old = defineEffectServerPlugin({
      name,
      host: {
        contributions: {},
        roots: [
          defineRoot(
            Effect.acquireRelease(
              Effect.sync(() => events.push('old')),
              () =>
                Effect.promise(async () => {
                  events.push('retire:' + phase());
                  if (lose) await withdraw();
                }),
            ),
          ),
        ],
      },
    });
    // Admit both real consumers before their protected provider in one cold batch.
    const selected = ['approval', 'wake', 'db'].map((id) =>
      EDGE_PACKAGE_ENTRIES.find((entry) => entry.packageName === '@agimon-ai/po-' + id)!,
    );
    const cold = await loadEdgePackages('host', console.warn, selected);
    await scope.install([...cold, old]);
    // Migrated tables alone do not prove the consumer received its scoped database grant.
    if (!scope.resolve(defineServiceContract<unknown>('po/approval-root', { scope: 'host' })))
      throw new Error('Cold approval queue did not bind');
    const next = defineEffectServerPlugin({
      name,
      host: {
        contributions: {},
        roots: [
          defineRoot(
            Effect.sync(() => {
              events.push('new:' + phase());
              throw new Error('post-SQL mount failure');
            }),
            { inject: [dependency] },
          ),
        ],
      },
    });
    const statements = ['CREATE TABLE ' + prefix + '_marker (id INTEGER PRIMARY KEY)'];
    const { packages } = await loadServerPackages('host', {
      entries: [
        {
          packageName: name,
          module: name,
          url: name,
          entry: 'server.ts',
          scopes: ['host'],
          owners: [{ preset: 'default', layer: 'default' }],
          required: false,
          migrations: await probeManifest(name, statements, ['marker']),
          loadMigrations: async () => ({ default: await probeMigrations(name, statements) }),
          loadModels: async () => ({ default: { marker } }),
        },
      ],
      preset: 'default',
      activeLayers: [],
      importer: async () => ({ default: next }),
    });
    const failures: PoServerPackageFailure[] = [];
    await scope.install(packages, { onPackageFailed: (failure) => failures.push(failure) });
    const result = { events: [...events], failures: failures.map(({ reason, previous }) => ({ reason, previous })) };
    await scope.uninstall([name, '@agimon-ai/po-wake', '@agimon-ai/po-approval']);
    return result;
  } finally {
    await scope.dispose();
    host.dispose();
  }
}
