import path from 'node:path';

import { loadServerPackages } from '@agimon-ai/po-core/serverPlugin';
import { createPoDb, PO_DB_FILE } from '@agimon-ai/po-db';
import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { createRegistryStore } from '@agimon-ai/po-registry';
import registryModels from '@agimon-ai/po-registry/extensions/models.sqlite';

/** Inspect committed rows independently of the runtime's in-memory index. */
export async function sessionIds(poHome: string, scope = path.join(poHome, 'agent')) {
  const db = createPoDb({ database: await openNodeSqliteDatabase(path.join(poHome, ...PO_DB_FILE)) });
  try {
    db.admitModels('@agimon-ai/po-registry', registryModels);
    return (await createRegistryStore(db, scope).sessions.list()).map((row) => row.sessionId);
  } finally {
    await db.close();
  }
}

const load = loadServerPackages;
export async function loadSandboxDatabase() {
  const packageName = '@agimon-ai/po-db';
  const entry = {
    packageName,
    entry: packageName,
    module: packageName,
    url: import.meta.resolve('@agimon-ai/po-db/extensions/server'),
    scopes: ['host'] as const,
    required: true,
    owners: [{ preset: 'minimal', layer: 'default' }],
  };
  return load('host', {
    entries: [entry],
    preset: 'minimal',
    activeLayers: ['default'],
    trustedStorageSources: new Map([[packageName, entry]]),
    importer: (url) => import(url),
  });
}
