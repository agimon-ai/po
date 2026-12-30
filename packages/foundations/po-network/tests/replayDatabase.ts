import type { DbConnection } from '@agimon-ai/po-contract/db';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import { createTestPoDb, scopedNamespace } from '@agimon-ai/po-db/testing';

import migrations, { models } from '../generated/migrations';

export async function replayDatabase(
  file = ':memory:',
): Promise<ScopedPoDbNamespace & { raw: DbConnection; close(): Promise<void> }> {
  const host = await createTestPoDb(file);
  try {
    const contribution = migrations[0];
    const namespace = host.namespace(contribution.prefix, { ownerPackage: '@agimon-ai/po-network' });
    await namespace.migrate(contribution.migrations, models);
    return { ...scopedNamespace(namespace), raw: host.connection, close: () => host.close() };
  } catch (error) {
    await host.close();
    throw error;
  }
}
