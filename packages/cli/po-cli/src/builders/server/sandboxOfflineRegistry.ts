import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createPoDb, migrationRunner, PO_DB_FILE } from '@agimon-ai/po-db';
import { createRegistryStore } from '@agimon-ai/po-registry';

import { cliHost, createCliPlatform } from '../../bin/hostBootstrap';
import { readHostDbAdapter } from './databaseAdapter';
import { registrySource } from './hostDatabase';
import { createOpenSessionRegistry } from './openSessionRegistry';

/** Only used under the handoff lock after provider.stop. Never pass through host environment or credentials. */
export async function openStoppedRegistry(poHome: string): Promise<{
  registry: ReturnType<typeof createRegistryStore>;
  sessions: import('@agimon-ai/po-session/history').OpenSessionRegistry;
  close(): Promise<void>;
}> {
  const { path } = cliHost;
  const file = path.join(poHome, ...PO_DB_FILE);
  for (const entry of [
    poHome,
    path.dirname(file),
    file,
    file + '-wal',
    file + '-shm',
    file + '-journal',
    path.join(poHome, 'config.yaml'),
  ]) {
    const stat = await cliHost.hostControlFiles.lstat(entry).catch((error: unknown) => {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
    });
    if (stat?.isSymbolicLink() || (stat?.isFile() && stat.nlink !== 1))
      throw new Error('Unsafe sandbox database path: ' + entry);
  }
  const platform = createCliPlatform({
    homeDirectory: poHome,
    sessionsRoot: path.join(poHome, 'agent', 'server', 'sessions'),
  });
  const adapter = await readHostDbAdapter(poHome, { PO_HOME: poHome, HOME: poHome });
  const db = adapter
    ? createPoDb({ connection: await adapter.open({ kind: 'remote' }, BACKGROUND_CONTEXT) })
    : createPoDb({ database: await platform.sqlite.open(file, BACKGROUND_CONTEXT) });
  try {
    const source = await registrySource(adapter?.dialect === 'postgres' ? 'postgres' : 'sqlite');
    const reports = await migrationRunner(db, [source]).apply();
    const report = reports.find((r) => r.ownerPackage === source.ownerPackage);
    if (report?.status !== 'active' || !report.committed)
      throw new Error(report?.failure ?? 'Sandbox registry not ready');
    const scope = 'sandbox';
    const registry = createRegistryStore(db, scope);
    const sessions = createOpenSessionRegistry();
    await sessions.hydrate(registry.sessions, scope);
    return { registry, sessions, close: () => db.close() };
  } catch (error) {
    await db.close();
    throw error;
  }
}
