import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Use the CLI's graph verifier directly: this checkout-only helper isn't a public export.
const {
  executableGraphSha256,
  verifyExecutableGraph,
}: {
  executableGraphSha256(url: string): Promise<string>;
  verifyExecutableGraph(url: string, expected: string): Promise<void>;
} = await import(new URL('../../../../cli/po-cli/src/builders/server/packageUrl.ts', import.meta.url).href);

/** Pin checkout migrations at admission, before the host defers their import. */
export async function pinMigration(directory: string, server: string, dist: string, models?: string) {
  const snapshotRoot = fs.realpathSync(directory);
  const migration = path.resolve(snapshotRoot, dist);
  const migrationUrl = pathToFileURL(migration).href;
  const checkPaths = () => {
    for (const file of [server, migration]) {
      if (!file.startsWith(snapshotRoot + path.sep) || fs.realpathSync(file) !== file)
        throw new Error('Executable escapes migration snapshot');
    }
  };
  checkPaths();
  const migrationSha256 = await executableGraphSha256(migrationUrl);
  const verify = async () => {
    checkPaths();
    await verifyExecutableGraph(migrationUrl, migrationSha256);
  };
  return {
    migrationSnapshot: Object.freeze({
      serverUrl: pathToFileURL(server).href,
      migrationUrl,
      migrationSha256,
      snapshotRoot,
      verify,
    }),
    loadMigrations: async () => {
      await verify();
      return import(migrationUrl);
    },
    ...(models && { loadModels: () => import(pathToFileURL(path.resolve(snapshotRoot, models)).href) }),
  };
}
