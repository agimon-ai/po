import { type ScopedPoDbNamespace, migrationRunner, type MigrationSource, type PoDb } from '@agimon-ai/po-db';
import { scopedNamespace, createTestPoDb } from '@agimon-ai/po-db/testing';

import migrations, { models } from '../../generated/migrations';
const [migration] = migrations;
import { prepareEnvironment } from '../../src/services/environmentStore';

const ownerPackage = '@agimon-ai/po-environment';
export async function migrateEnvironment(db: PoDb, additional: MigrationSource[] = []) {
  const reports = await migrationRunner(db, [
    { ownerPackage, required: true, contributions: [migration], models: models[db.dialect as 'sqlite'] },
    ...additional,
  ]).apply();
  for (const report of reports) if (report.status === 'failed') throw new Error(report.failure ?? 'Migration failed');
  return {
    ready: async (prefix: string, owner: string) => {
      if (!reports.some((report) => report.prefix === prefix && report.ownerPackage === owner && report.committed))
        throw new Error('Unknown owner');
    },
  };
}

export async function prepareDatabase(db: PoDb) {
  await migrateEnvironment(db);
  await prepareEnvironment(environmentNamespace(db));
}
export async function environmentDatabase() {
  const db = await createTestPoDb();
  await prepareDatabase(db);
  return db;
}

export function environmentNamespace(db: PoDb): ScopedPoDbNamespace {
  const ns = scopedNamespace(db.namespace(migration.prefix, { ownerPackage: migration.ownerPackage }));
  return ns;
}
