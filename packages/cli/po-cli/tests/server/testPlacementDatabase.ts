import { createTestPoDb, scopedNamespace } from '@agimon-ai/po-db/testing';
import { FEDERATION_DB_PREFIX } from '@agimon-ai/po-federation';
import federationMigrations from '@agimon-ai/po-federation/extensions/migrations.sqlite';
import federationModels from '@agimon-ai/po-federation/extensions/models.sqlite';
import networkMigrations from '@agimon-ai/po-network/extensions/migrations.sqlite';
import networkModels from '@agimon-ai/po-network/extensions/models.sqlite';

type Host = Awaited<ReturnType<typeof createTestPoDb>>;
type PlacementDatabase = ReturnType<typeof scopedNamespace> & {
  federation: ReturnType<typeof scopedNamespace>;
  raw: Host['connection'];
  close: Host['close'];
};

export async function testPlacementDatabase(file = ':memory:'): Promise<PlacementDatabase> {
  const host = await createTestPoDb(file);
  try {
    const network = networkMigrations[0];
    const placement = host.namespace(network.prefix, { ownerPackage: '@agimon-ai/po-network' });
    const federation = host.namespace(FEDERATION_DB_PREFIX, { ownerPackage: '@agimon-ai/po-federation' });
    await placement.migrate(network.migrations, { sqlite: networkModels });
    await federation.migrate(federationMigrations[0].migrations, { sqlite: federationModels });
    return {
      ...scopedNamespace(placement),
      federation: scopedNamespace(federation),
      raw: host.connection,
      close: () => host.close(),
    };
  } catch (error) {
    await host.close();
    throw error;
  }
}
