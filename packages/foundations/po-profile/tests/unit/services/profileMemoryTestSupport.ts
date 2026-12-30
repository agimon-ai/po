import type { DbConnection } from '@agimon-ai/po-contract/db';
import { createTestPoDb, scopedNamespace } from '@agimon-ai/po-db/testing';
import { onTestFinished } from 'vitest';

import contributions, { models } from '../../../generated/migrations';
const [profile] = contributions;
import { createProfileMemoryStore } from '../../../src/services/profileMemoryStore';

export async function fixture(
  file: string | DbConnection = ':memory:',
  clock?: () => number,
): Promise<{
  store: Awaited<ReturnType<typeof createProfileMemoryStore>>;
  db: DbConnection;
  database: ReturnType<typeof scopedNamespace>;
}> {
  const db = await createTestPoDb(file);
  onTestFinished(() => db.close());
  const namespace = db.namespace(profile.prefix, { ownerPackage: '@agimon-ai/po-profile' });
  await namespace.migrate(profile.migrations, models);
  let timestamp = 1000;
  const store = await createProfileMemoryStore({
    database: scopedNamespace(namespace),
    now: clock ?? (() => timestamp++),
  });
  return { store, database: scopedNamespace(namespace), db: namespace.connection };
}
