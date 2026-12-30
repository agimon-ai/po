import { createTestPoDb, scopedNamespace } from '@agimon-ai/po-db/testing';

import contributions, { models } from '../generated/migrations';
export const [bundle] = contributions;
export async function objectiveBookDatabase(): Promise<
  ReturnType<typeof scopedNamespace> & { raw: import('@agimon-ai/po-contract/db').DbConnection; close(): Promise<void> }
> {
  const db = await createTestPoDb();
  const raw = db.namespace(bundle.prefix, { ownerPackage: bundle.ownerPackage });
  await raw.connection.exec('PRAGMA foreign_keys=ON');
  await raw.migrate(bundle.migrations, models);
  return { ...scopedNamespace(raw), raw: raw.connection, close: () => db.close() };
}
