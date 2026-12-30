import { sanitizePluginDbPrefix, type DbConnection } from '@agimon-ai/po-contract/db';
import { createPoDb, migrationRunner, scopedNamespace } from '@agimon-ai/po-db';
import migrations from '@agimon-ai/po-network/extensions/migrations.sqlite';
import models from '@agimon-ai/po-network/extensions/models.sqlite';

/** Network and session objects keep independent placement journals on their own SQLite connection. */
export async function placementDatabase(connection: DbConnection) {
  const ownerPackage = '@agimon-ai/po-network';
  const db = createPoDb({ connection });
  const reports = await migrationRunner(db, [
    { ownerPackage, required: true, contributions: migrations, models },
  ]).apply();
  const report = reports.find((entry) => entry.ownerPackage === ownerPackage);
  if (report?.status !== 'active' || !report.committed)
    throw new Error(report?.failure ?? 'Placement database not ready');
  return scopedNamespace(db.namespace(sanitizePluginDbPrefix(ownerPackage), { ownerPackage }), db);
}
