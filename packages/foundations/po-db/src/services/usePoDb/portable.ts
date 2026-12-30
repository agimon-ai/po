import type { DbMigrationContribution } from '@agimon-ai/po-contract/db';
import type { SqliteDatabase } from '@agimon-ai/po-contract/sqlite';

import { migrationCatalog } from '../migrationCatalog';
import { createPoDb } from '../poDb';
import type { DialectModels, PoDb } from '../poDb/type';
import { scopedNamespace } from './scoped';

export async function migrateScopedNamespace(
  db: PoDb,
  contribution: DbMigrationContribution,
  models: DialectModels = {},
) {
  const { ownerPackage } = contribution;
  const [entry] = migrationCatalog([{ ownerPackage, required: true, contributions: [contribution] }]);
  const raw = db.namespace(entry.prefix, { ownerPackage });
  await raw.migrate(entry.migrations, models);
  return scopedNamespace(raw, db);
}

/** Standalone SQLite only. The caller owns the database and remains responsible for closing it. */
export function openPortableNamespace(
  database: SqliteDatabase,
  contribution: DbMigrationContribution,
  models?: DialectModels['sqlite'],
) {
  return migrateScopedNamespace(createPoDb({ database }), contribution, { sqlite: models });
}
