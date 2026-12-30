import { loadServerPackages } from '@agimon-ai/po-core/serverPlugin';
export async function admitted(level: 'host' | 'workspace' | 'session') {
  const name = serverPlugin.name;
  const entry = {
    packageName: name,
    module: name,
    url: name,
    entry: 'server',
    required: true,
    scopes: [level],
    owners: [{ preset: 'code', layer: 'default' }],
  };
  return (
    await loadServerPackages(level, {
      entries: [entry],
      trustedStorageSources: new Map([[name, entry]]),
      preset: 'code',
      activeLayers: [],
      importer: async () => ({ default: serverPlugin }),
    })
  ).packages;
}
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PoServerScope, PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';

import contributions, { models } from '../generated/migrations';
import { serverPlugin } from '../generated/server';
export async function serveStorage(scope: PoServerScope, host: PoServerHostService) {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'wake-storage-'));
  const cleanup = () => rmSync(homeDirectory, { recursive: true, force: true });
  try {
    await scope.serve({
      host: {
        ...host,
        context: {
          ...host.context,
          homeDirectory,
          environment: { HOME: homeDirectory, PO_HOME: join(homeDirectory, '.po') },
        },
      },
      platform: {
        ...createNodePlatform({ homeDirectory }),
        dbMigrationSources: [{ ownerPackage: serverPlugin.name, required: true, contributions, models: models.sqlite }],
      },
    });
    return cleanup;
  } catch (error) {
    cleanup();
    throw error;
  }
}
