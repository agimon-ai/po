import { getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';

import type { ConfigPath } from '../../types/configPath';
import type { DomainManifest, PluginEntry } from '../../types/domains';
import { globalPoConfigDirectory, globalPoConfigPath } from '../config/core';
import { poConfigCandidates, readPoConfigSourcesAsync } from '../layeredConfig';
import { ORG_ACTIVATION_FILE } from '../layeredConfig/orgActivation';
import { loadPluginCatalogAsync, MARKETPLACE_MANIFEST_RELATIVE_PATHS } from '../pluginCatalog';
import {
  DOMAINS_FILE,
  completeDomainManifest,
  domainNamesOf,
  missingPluginDirectoryMessage,
  pluginEntrySteps,
  sharedSkillsFor,
  summarizeDomainSources,
} from './core';

type IoContext = Parameters<FileSystem['readTextFile']>[1];

export { PO_DIR } from '../layeredConfig';
export { DEFAULT_DOMAIN, PO_DOMAINS_ENV, defaultDomainsForPreset } from './core';

/** Whether a path names a directory after following symbolic links. */
async function isDirectory(fs: FileSystem, filePath: string, context: IoContext): Promise<boolean> {
  const info = await fs.fileInfo(filePath, context);
  if (!info.ok) {
    if (info.error.code === 'not_found') return false;
    throw info.error;
  }
  if (info.value.kind !== 'symlink') return info.value.kind === 'directory';
  const target = await fs.canonicalPath(filePath, context);
  if (!target.ok && target.error.code === 'not_found') return false;
  const targetInfo = await fs.fileInfo(getOrThrow(target), context);
  if (!targetInfo.ok && targetInfo.error.code === 'not_found') return false;
  return getOrThrow(targetInfo).kind === 'directory';
}

/**
 * Reads domains and plugin catalogs from global and repository configs over a FileSystem.
 *
 * Named domains and explicit plugin entries are replaced by later repository
 * definitions. Configured roots accumulate, with exact marketplace manifests
 * deduplicated in discovery order. Explicit entries override discovered IDs.
 */
export async function loadDomainsAsync(
  fs: FileSystem,
  repoRoot: string,
  context: IoContext,
  homeDirectory: string,
  environment: Parameters<typeof readPoConfigSourcesAsync>[5] | undefined,
  /** Host-approved origin; null excludes remote entries, omission retains startup file loading. */
  hostMarketplaceOrigin: string | null | undefined,
  path: ConfigPath,
  workspaceSource?: Parameters<typeof readPoConfigSourcesAsync>[7],
): Promise<DomainManifest> {
  const sources = await readPoConfigSourcesAsync<unknown>(
    fs,
    DOMAINS_FILE,
    repoRoot,
    context,
    homeDirectory,
    environment,
    path,
    workspaceSource,
  );
  const summary = summarizeDomainSources(sources);
  const plugins = await loadPluginCatalogAsync(
    path,
    fs,
    summary.catalogSources,
    repoRoot,
    homeDirectory,
    context,
    environment,
    hostMarketplaceOrigin,
  );
  return completeDomainManifest(summary, plugins);
}

export async function listDomainNamesAsync(
  fs: FileSystem,
  repoRoot: string,
  context: IoContext,
  homeDirectory: string,
  environment: Parameters<typeof readPoConfigSourcesAsync>[5] | undefined,
  path: ConfigPath,
): Promise<string[]> {
  // Domain names and aliases do not depend on remote marketplace receipts.
  return domainNamesOf(await loadDomainsAsync(fs, repoRoot, context, homeDirectory, environment, null, path));
}

/**
 * Whether to include .claude/skills as shared fallbacks.
 *
 * Shared skills are included unless every selected domain opts out, so mixing a
 * trimmed domain with an untrimmed one cannot strip the untrimmed one's skills.
 */
export async function resolveSharedSkillsAsync(
  fs: FileSystem,
  repoRoot: string,
  domainNames: string[],
  context: IoContext,
  homeDirectory: string,
  environment: Parameters<typeof readPoConfigSourcesAsync>[5] | undefined,
  path: ConfigPath,
  hostMarketplaceOrigin?: string | null,
): Promise<boolean> {
  return sharedSkillsFor(
    await loadDomainsAsync(fs, repoRoot, context, homeDirectory, environment, hostMarketplaceOrigin, path),
    domainNames,
  );
}

/** Resolves named domain plugins while preserving each subset filter. */
export async function resolvePluginEntriesAsync(
  fs: FileSystem,
  repoRoot: string,
  domainNames: string[],
  explicitDirectories: string[],
  context: IoContext,
  homeDirectory: string,
  environment: Parameters<typeof readPoConfigSourcesAsync>[5] | undefined,
  hostMarketplaceOrigin: string | null | undefined,
  path: ConfigPath,
): Promise<PluginEntry[]> {
  const manifest = await loadDomainsAsync(
    fs,
    repoRoot,
    context,
    homeDirectory,
    environment,
    hostMarketplaceOrigin,
    path,
  );
  return resolveManifestPluginEntriesAsync(
    fs,
    manifest,
    domainNames,
    explicitDirectories,
    context,
    homeDirectory,
    path,
  );
}

/** Resolve a selection against an already loaded catalog, still validating the selected directories. */
export async function resolveManifestPluginEntriesAsync(
  fs: FileSystem,
  manifest: DomainManifest,
  domainNames: string[],
  explicitDirectories: string[],
  context: IoContext,
  homeDirectory: string,
  path: ConfigPath,
): Promise<PluginEntry[]> {
  const entries: PluginEntry[] = [];
  const seen = new Set<string>();
  for (const step of pluginEntrySteps(path, manifest, domainNames, explicitDirectories, homeDirectory)) {
    if ('error' in step) throw new Error(step.error);
    const { directory } = step.entry;
    if (step.mustBeDirectory && !(await isDirectory(fs, directory, context))) {
      throw new Error(missingPluginDirectoryMessage(directory));
    }
    if (seen.has(directory)) continue;
    seen.add(directory);
    entries.push(step.entry);
  }
  return entries;
}

export async function resolvePluginDirectoriesAsync(
  fs: FileSystem,
  repoRoot: string,
  domainNames: string[],
  explicitDirectories: string[],
  context: IoContext,
  homeDirectory: string,
  path: ConfigPath,
): Promise<string[]> {
  const entries = await resolvePluginEntriesAsync(
    fs,
    repoRoot,
    domainNames,
    explicitDirectories,
    context,
    homeDirectory,
    undefined,
    undefined,
    path,
  );
  return entries.map((entry) => entry.directory);
}

/** Always retain the config targets, including while a document is missing or awaiting repair. */
export async function domainWatchTargets(
  fs: FileSystem,
  repoRoot: string,
  context: IoContext,
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>>,
  path: ConfigPath,
): Promise<{ path: string; recursive?: boolean }[]> {
  const home = globalPoConfigDirectory(homeDirectory, environment, path);
  const files = [
    ...poConfigCandidates(DOMAINS_FILE, repoRoot, homeDirectory, environment, path).map(({ filePath }) => filePath),
    ...[homeDirectory, repoRoot].flatMap((root) =>
      MARKETPLACE_MANIFEST_RELATIVE_PATHS.map((relative) => path.join(root, relative)),
    ),
    globalPoConfigPath(homeDirectory, environment, path),
    path.join(home, ORG_ACTIVATION_FILE),
    path.join(home, 'mcp.json'),
    path.join(repoRoot, '.mcp.json'),
    path.join(repoRoot, 'mcp-config.yaml'),
  ];
  const roots = new Set([
    path.join(home, 'marketplace'),
    path.join(repoRoot, '.po', 'skills'),
    path.join(repoRoot, '.claude', 'skills'),
  ]);
  const manifest = await loadDomainsAsync(fs, repoRoot, context, homeDirectory, environment, undefined, path).catch(
    () => {
      // Only discovery is best-effort. Keep watching the config files and default roots so a repair
      // triggers rediscovery. Normal domain loading still reports the configuration error.
      return undefined;
    },
  );
  if (manifest) {
    for (const root of manifest.plugins.roots) roots.add(root);
    for (const { source } of Object.values(manifest.plugins.entries)) {
      if (source.type === 'local') roots.add(source.path);
    }
  }
  return [...files.map((file) => ({ path: file })), ...Array.from(roots, (root) => ({ path: root, recursive: true }))];
}
