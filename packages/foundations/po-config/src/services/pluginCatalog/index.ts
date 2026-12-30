import { type FileSystem, getOrThrow, readTextIfExists } from '@agimon-ai/po-core/platform';

import type { ConfigPath } from '../../types/configPath';
import type { PluginCatalog, PluginCatalogEntry, PluginManifestMetadata } from '../../types/domains';
import { readHostMarketplaceOrigin } from '../config';
import {
  LEGACY_PLUGIN_MANIFEST_PATHS,
  MARKETPLACE_MANIFEST_RELATIVE_PATHS,
  type MarketplaceLocation,
  type PluginCatalogConfigSource,
  catalogEntry,
  discoveredPluginEntry,
  isAgentPluginRootManifest,
  manifestMetadataFromRecord,
  marketplaceSnapshotEntries,
  marketplaceSnapshotPath,
  marketplaceInstalledEntries,
  marketplaceInstalledPath,
  marketplaceRootFromManifest,
  parseConfiguredEntries,
  parseConfiguredRoots,
  parseJsonRecord,
  parseMarketplaceDocument,
  parseMarketplacePlugin,
} from './parse';

type Context = Parameters<FileSystem['readTextFile']>[1];

export {
  MARKETPLACE_MANIFEST_RELATIVE_PATHS,
  isRemotePluginSource,
  parseConfiguredPluginList,
  pluginDirectoryForSource,
  type PluginCatalogConfigSource,
  marketplaceSnapshotPath,
  marketplaceSnapshotEntries,
  marketplaceInstalledEntries,
  marketplaceInstalledPath,
} from './parse';
export { readHostMarketplaceOrigin } from '../config';

/** Kind of the file a path names after following symbolic links, or undefined when nothing is there. */
async function resolvedKind(
  fs: FileSystem,
  filePath: string,
  context: Context,
): Promise<'file' | 'directory' | 'symlink' | undefined> {
  const info = await fs.fileInfo(filePath, context);
  if (!info.ok) {
    if (info.error.code === 'not_found') return undefined;
    throw info.error;
  }
  if (info.value.kind !== 'symlink') return info.value.kind;
  const target = await fs.canonicalPath(filePath, context);
  if (!target.ok && target.error.code === 'not_found') return undefined;
  const targetInfo = await fs.fileInfo(getOrThrow(target), context);
  if (!targetInfo.ok && targetInfo.error.code === 'not_found') return undefined;
  return getOrThrow(targetInfo).kind;
}

async function isFile(fs: FileSystem, filePath: string, context: Context): Promise<boolean> {
  return (await resolvedKind(fs, filePath, context)) === 'file';
}

async function findMarketplace(
  path: ConfigPath,
  fs: FileSystem,
  rootOrManifest: string,
  context: Context,
): Promise<MarketplaceLocation | undefined> {
  if (await isFile(fs, rootOrManifest, context)) {
    const root = marketplaceRootFromManifest(path, rootOrManifest);
    return root ? { manifestPath: path.resolve(rootOrManifest), root } : undefined;
  }
  for (const relativePath of MARKETPLACE_MANIFEST_RELATIVE_PATHS) {
    const manifestPath = path.join(rootOrManifest, relativePath);
    if (await isFile(fs, manifestPath, context)) {
      return { manifestPath: path.resolve(manifestPath), root: path.resolve(rootOrManifest) };
    }
  }
  return undefined;
}

async function readText(fs: FileSystem, filePath: string, context: Context): Promise<string> {
  return getOrThrow(await fs.readTextFile(filePath, context));
}

/** Matches Codex manifest precedence, including schema-gated root plugin.json. */
export async function findPluginManifestPathAsync(
  fs: FileSystem,
  pluginRoot: string,
  context: Context,
  path: ConfigPath,
): Promise<string | undefined> {
  const rootManifest = path.join(pluginRoot, 'plugin.json');
  try {
    const metadata = getOrThrow(await fs.fileInfo(rootManifest, context));
    if (metadata.kind !== 'file') return undefined;
    if (isAgentPluginRootManifest(await readText(fs, rootManifest, context))) return rootManifest;
  } catch {
    // A missing, unreadable, or unrelated root manifest does not outrank legacy manifests.
  }
  for (const relativePath of LEGACY_PLUGIN_MANIFEST_PATHS) {
    const manifestPath = path.join(pluginRoot, relativePath);
    if (await isFile(fs, manifestPath, context)) return manifestPath;
  }
  return undefined;
}

async function readPluginManifestMetadata(
  path: ConfigPath,
  fs: FileSystem,
  pluginRoot: string,
  diagnostics: string[],
  context: Context,
): Promise<PluginManifestMetadata | undefined> {
  const manifestPath = await findPluginManifestPathAsync(fs, pluginRoot, context, path);
  if (!manifestPath) return undefined;
  try {
    const manifest = parseJsonRecord(await readText(fs, manifestPath, context), manifestPath, 'Plugin manifest');
    return manifestMetadataFromRecord(manifestPath, manifest);
  } catch (error) {
    diagnostics.push(error instanceof Error ? error.message : String(error));
    return { path: manifestPath };
  }
}

async function discoverPluginRoot(
  path: ConfigPath,
  fs: FileSystem,
  pluginRoot: string,
  entries: Record<string, PluginCatalogEntry>,
  diagnostics: string[],
  context: Context,
): Promise<boolean> {
  const diagnosticCount = diagnostics.length;
  const manifest = await readPluginManifestMetadata(path, fs, pluginRoot, diagnostics, context);
  if (!manifest || diagnostics.length !== diagnosticCount) return false;
  const discovered = discoveredPluginEntry(path, pluginRoot, manifest, diagnostics);
  if (!discovered) return false;
  entries[discovered.name] = discovered.entry;
  return true;
}

async function discoverPluginFolder(
  path: ConfigPath,
  fs: FileSystem,
  root: string,
  entries: Record<string, PluginCatalogEntry>,
  diagnostics: string[],
  context: Context,
): Promise<number> {
  if ((await resolvedKind(fs, root, context)) !== 'directory') return 0;
  if (await findPluginManifestPathAsync(fs, root, context, path)) {
    return (await discoverPluginRoot(path, fs, root, entries, diagnostics, context)) ? 1 : 0;
  }

  let discovered = 0;
  const children = getOrThrow(await fs.listDir(root, context))
    .filter((entry) => entry.kind === 'directory')
    .sort((left, right) => left.name.localeCompare(right.name));
  for (const child of children) {
    if (await discoverPluginRoot(path, fs, path.join(root, child.name), entries, diagnostics, context)) discovered += 1;
  }
  return discovered;
}

async function parseMarketplace(
  path: ConfigPath,
  fs: FileSystem,
  marketplace: MarketplaceLocation,
  entries: Record<string, PluginCatalogEntry>,
  diagnostics: string[],
  context: Context,
): Promise<void> {
  const record = parseJsonRecord(
    await readText(fs, marketplace.manifestPath, context),
    marketplace.manifestPath,
    'Marketplace manifest',
  );
  const document = parseMarketplaceDocument(marketplace, record);
  for (let index = 0; index < document.plugins.length; index += 1) {
    try {
      const plugin = parseMarketplacePlugin(path, marketplace, document, index, entries);
      if (!plugin) continue;
      const manifest =
        plugin.source.type === 'local'
          ? await readPluginManifestMetadata(path, fs, plugin.source.path, diagnostics, context)
          : undefined;
      entries[plugin.id] = catalogEntry(plugin.source, plugin.description, manifest, document.name);
    } catch (error) {
      diagnostics.push(error instanceof Error ? error.message : String(error));
    }
  }
}

/** Builds the plugin catalog from home, repo, and configured roots through the injected file system. */
export async function loadPluginCatalogAsync(
  path: ConfigPath,
  fs: FileSystem,
  sources: readonly PluginCatalogConfigSource[],
  repoRoot: string,
  homeDirectory: string,
  context: Context,
  environment: Readonly<Record<string, string | undefined>> = {},
  hostMarketplaceOrigin?: string | null,
): Promise<PluginCatalog> {
  const diagnostics: string[] = [];
  const entries: Record<string, PluginCatalogEntry> = {};
  const roots = [...new Set(sources.flatMap((source) => parseConfiguredRoots(path, source)))];
  const candidates = [homeDirectory, repoRoot, ...roots];
  const marketplaces: string[] = [];
  const seenMarketplaces = new Set<string>();

  for (const candidate of candidates) {
    const marketplace = await findMarketplace(path, fs, candidate, context);
    if (!marketplace) continue;
    if (seenMarketplaces.has(marketplace.manifestPath)) continue;
    seenMarketplaces.add(marketplace.manifestPath);
    marketplaces.push(marketplace.manifestPath);
    try {
      await parseMarketplace(path, fs, marketplace, entries, diagnostics, context);
    } catch (error) {
      diagnostics.push(error instanceof Error ? error.message : String(error));
    }
  }

  for (const root of roots) {
    if (await findMarketplace(path, fs, root, context)) continue;
    if ((await discoverPluginFolder(path, fs, root, entries, diagnostics, context)) === 0) {
      diagnostics.push(`Plugin root contains neither a supported marketplace nor discoverable plugins: ${root}`);
    }
  }

  const origin =
    hostMarketplaceOrigin === undefined
      ? await readHostMarketplaceOrigin(fs, homeDirectory, environment, context, path)
      : hostMarketplaceOrigin;
  let remoteEntries: Record<string, PluginCatalogEntry> = {};
  if (origin !== null) {
    try {
      const snapshot = await readTextIfExists(
        fs,
        marketplaceSnapshotPath(homeDirectory, environment, origin, path),
        context,
      );
      if (snapshot !== undefined) {
        remoteEntries = marketplaceSnapshotEntries(snapshot, origin, path);
        for (const [id, entry] of Object.entries(remoteEntries)) {
          if (!Object.hasOwn(entries, id)) entries[id] = entry;
        }
      }
    } catch (error) {
      diagnostics.push(error instanceof Error ? error.message : String(error));
    }
  }

  for (const source of sources) {
    for (const parsed of parseConfiguredEntries(path, source)) {
      const manifest =
        parsed.source.type === 'local'
          ? await readPluginManifestMetadata(path, fs, parsed.source.path, diagnostics, context)
          : undefined;
      entries[parsed.name] = catalogEntry(parsed.source, parsed.description, manifest);
    }
  }
  if (origin === null) return { roots, marketplaces, entries, diagnostics };
  const uninstalledEntries = { ...entries };
  for (const file of new Set([
    marketplaceInstalledPath(homeDirectory, environment, origin, undefined, path),
    marketplaceInstalledPath(homeDirectory, environment, origin, repoRoot, path),
  ])) {
    const text = await readTextIfExists(fs, file, context);
    if (text === undefined) continue;
    for (const [id, installed] of Object.entries(marketplaceInstalledEntries(text, origin, path))) {
      if (installed === null) {
        if (uninstalledEntries[id]) entries[id] = uninstalledEntries[id];
        else delete entries[id];
        continue;
      }
      const candidate = remoteEntries[id]?.available;
      entries[id] = {
        ...installed,
        ...(candidate?.package === installed.installed?.package ? { available: candidate } : {}),
      };
    }
  }
  return { roots, marketplaces, entries, diagnostics };
}
