import { DURABLE_OBJECT_SQLITE_DB_CAPABILITIES, fromSqliteDatabase } from '@agimon-ai/po-contract/db';
import type { RegistryOsCapabilities } from '@agimon-ai/po-contract/registry';
import type { SqliteDatabase } from '@agimon-ai/po-contract/sqlite';
import { createHostRegistries } from '@agimon-ai/po-core/serverPlugin';
import { createPoDb, migrationRunner } from '@agimon-ai/po-db';
import { createRegistryStore } from '@agimon-ai/po-registry';
import migrations from '@agimon-ai/po-registry/extensions/migrations.sqlite';
import models from '@agimon-ai/po-registry/extensions/models.sqlite';

// A Worker cannot verify a host PID or a loopback listener. Never report absence.
async function unavailable(): Promise<never> {
  throw Object.assign(new Error('Host OS probes are unavailable on Cloudflare'), {
    code: 'PO_OS_CAPABILITY_UNAVAILABLE',
  });
}
export const cloudRegistryOs: RegistryOsCapabilities = {
  processStartId: unavailable,
  isAlive: unavailable,
  processGroup: unavailable,
  signal: unavailable,
  probePort: unavailable,
  health: unavailable,
};

/** Borrow the object's serialized adapter. Only the object owns its lifetime. */
export async function openCloudRegistries(database: SqliteDatabase, objectId: string) {
  const connection = fromSqliteDatabase(database, DURABLE_OBJECT_SQLITE_DB_CAPABILITIES);
  const db = createPoDb({ connection });
  const ownerPackage = '@agimon-ai/po-registry';
  const reports = await migrationRunner(db, [
    { ownerPackage, required: true, contributions: migrations, models },
  ]).apply();
  const report = reports.find((entry) => entry.ownerPackage === ownerPackage);
  if (report?.status !== 'active' || !report.committed) throw new Error(report?.failure ?? 'Cloud registry not ready');
  const registry = createRegistryStore(db, objectId);
  return createHostRegistries({ store: registry.leases, os: cloudRegistryOs });
}
