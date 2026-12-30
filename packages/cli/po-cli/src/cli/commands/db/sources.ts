import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import { loadServerMigrationSources } from '@agimon-ai/po-core/serverPlugin';
import type { MigrationSource } from '@agimon-ai/po-db';

import { cliHost } from '../../../bin/hostBootstrap';
import { createBundlerService } from '../../../builders/server/bundlerService';
import { readHostDatabaseModels, readHostDbDialect } from '../../../builders/server/databaseAdapter';
import { sessionRemovalSource } from '../../../builders/server/hostDatabase';

async function hostComposition(homeDirectory: string, environment: Record<string, string | undefined>) {
  const dialect = await readHostDbDialect(homeDirectory, environment);
  const root = globalPoConfigDirectory(homeDirectory, environment, cliHost.path);
  const databaseModels = await readHostDatabaseModels(homeDirectory, environment);
  const bundler = createBundlerService({
    homeDirectory,
    environment,
    files: cliHost.files(root),
    readOnly: true,
    dbDialect: dialect,
    databaseModels,
    onNotice: () => {},
  });
  return { bundler, databaseModels, dialect, root };
}

/** The host's model overrides, and what one installed package declares about its own models. */
export async function databaseModelTarget(
  homeDirectory: string,
  environment: Record<string, string | undefined>,
  packageName: string,
) {
  const { bundler, databaseModels, root } = await hostComposition(homeDirectory, environment);
  const entry = (await bundler.packageEntries(root)).find((candidate) => candidate.packageName === packageName);
  return { databaseModels, installed: entry !== undefined, manifest: entry?.migrations };
}

/** Discover the host's default composition without starting the server or opening storage. */
export async function databaseSources(
  homeDirectory: string,
  environment: Record<string, string | undefined>,
): Promise<readonly MigrationSource[]> {
  const { bundler, dialect, root } = await hostComposition(homeDirectory, environment);
  const { preset, activeLayers } = await bundler.defaultSelection(root);
  const entries = await bundler.packageEntries(root);
  const sources = await loadServerMigrationSources({
    entries,
    trustedStorageSources: bundler.trustedStorageSources(entries),
    preset,
    activeLayers,
    poisoned: bundler.poisoned,
    importer: bundler.importer,
  });
  return [await sessionRemovalSource(dialect), ...sources];
}
