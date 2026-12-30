import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
/** Pure plugin catalog parsing. */
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { exactPackageVersion, marketplaceOrigin, sha512Integrity } from '@agimon-ai/po-core/verifiedArchive';

import type { ConfigPath } from '../../types/configPath';
import type { GitPluginSource, PluginCatalogEntry, PluginManifestMetadata, PluginSource } from '../../types/domains';

export const AGENT_PLUGIN_SCHEMA_PREFIX = 'https://agent-plugins.org/schemas/';
const CACHE_DIRECTORY = 'plugin-cache';
const PLUGIN_ID_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const NPM_PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
export const LEGACY_PLUGIN_MANIFEST_PATHS = [
  '.codex-plugin/plugin.json',
  '.claude-plugin/plugin.json',
  '.cursor-plugin/plugin.json',
] as const;

export const MARKETPLACE_MANIFEST_RELATIVE_PATHS = [
  '.agents/plugins/marketplace.json',
  '.agents/plugins/api_marketplace.json',
  '.claude-plugin/marketplace.json',
  '.cursor-plugin/marketplace.json',
] as const;

export interface PluginCatalogConfigSource {
  filePath: string;
  baseDirectory: string;
  value: unknown;
}

export interface MarketplaceLocation {
  manifestPath: string;
  root: string;
}

interface ParsedConfiguredEntry {
  source: PluginSource;
  description?: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  return value;
}

export function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  return value.trim();
}

export function requireString(value: unknown, label: string): string {
  const result = optionalString(value, label);
  if (!result) throw new Error(`${label} must be a non-empty string`);
  return result;
}

function assertOnlyKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unexpected = Object.keys(record).filter((key) => !allowed.includes(key));
  if (unexpected.length > 0) throw new Error(`${label} contains unsupported field "${unexpected[0]}"`);
}

export function validatePluginIdSegment(value: string, label: string): void {
  if (!PLUGIN_ID_SEGMENT.test(value)) {
    throw new Error(`${label} must start with an alphanumeric character and contain only alphanumerics, ., _, or -`);
  }
}

function validatePluginId(value: string, label: string): void {
  const segments = value.split('@');
  if (segments.length > 2 || segments.some((segment) => !PLUGIN_ID_SEGMENT.test(segment))) {
    throw new Error(`${label} must be a plugin name or plugin@marketplace identifier`);
  }
}

function normalizeRemoteSubdirectory(value: unknown, label: string): string | undefined {
  const raw = optionalString(value, label);
  if (!raw) return undefined;
  const normalized = raw.replaceAll('\\', '/').replace(/^\.\//, '');
  if (
    normalized.startsWith('/') ||
    normalized.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new Error(`${label} must stay within the remote repository root`);
  }
  return normalized;
}

function normalizeGitUrl(path: ConfigPath, value: unknown, baseDirectory: string, label: string): string {
  const url = requireString(value, label);
  if (/^(?:https?|ssh|file):\/\//.test(url) || /^git@[^:]+:.+/.test(url) || path.isAbsolute(url)) return url;
  if (url.startsWith('./') || url.startsWith('.\\')) {
    const relative = url.replaceAll('\\', '/').slice(2);
    if (!relative || relative.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
      throw new Error(`${label} must stay within its declaring root`);
    }
    return path.resolve(baseDirectory, relative);
  }
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/.test(url)) {
    return `https://github.com/${url.endsWith('.git') ? url : `${url}.git`}`;
  }
  throw new Error(`${label} is not a supported Git URL`);
}

function resolveMarketplaceLocalPath(
  path: ConfigPath,
  rawPath: string,
  marketplace: MarketplaceLocation,
  label: string,
): string {
  if (rawPath === '.' || rawPath === './') return marketplace.root;
  const cursorMarketplace = marketplace.manifestPath.endsWith('.cursor-plugin/marketplace.json');
  const relative = rawPath.startsWith('./') ? rawPath.slice(2) : cursorMarketplace ? rawPath : undefined;
  if (!relative) throw new Error(`${label} must start with ./`);
  const normalized = relative.replaceAll('\\', '/');
  if (normalized.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`${label} must stay within the marketplace root`);
  }
  return path.resolve(marketplace.root, normalized);
}

function parseSourceObject(
  path: ConfigPath,
  value: Record<string, unknown>,
  baseDirectory: string,
  label: string,
  marketplace?: MarketplaceLocation,
): PluginSource {
  const sourceType = requireString(value.source, `${label}.source`);
  if (sourceType === 'local') {
    assertOnlyKeys(value, ['source', 'path', 'description'], label);
    const rawPath = requireString(value.path, `${label}.path`);
    return {
      type: 'local',
      path: marketplace
        ? resolveMarketplaceLocalPath(path, rawPath, marketplace, `${label}.path`)
        : path.resolve(baseDirectory, rawPath),
    };
  }
  if (sourceType === 'url' || sourceType === 'git-subdir') {
    assertOnlyKeys(value, ['source', 'url', 'path', 'ref', 'sha', 'description'], label);
    const remotePath = normalizeRemoteSubdirectory(value.path, `${label}.path`);
    if (sourceType === 'git-subdir' && !remotePath) {
      throw new Error(`${label}.path must be a non-empty string for git-subdir sources`);
    }
    const ref = optionalString(value.ref, `${label}.ref`);
    const sha = optionalString(value.sha, `${label}.sha`);
    return {
      type: 'git',
      url: normalizeGitUrl(path, value.url, marketplace?.root ?? baseDirectory, `${label}.url`),
      ...(remotePath ? { path: remotePath } : {}),
      ...(ref ? { ref } : {}),
      ...(sha ? { sha } : {}),
    };
  }
  if (sourceType === 'npm') {
    assertOnlyKeys(value, ['source', 'package', 'version', 'registry', 'integrity', 'description'], label);
    const packageName = requireString(value.package, `${label}.package`);
    if (!NPM_PACKAGE_NAME.test(packageName)) throw new Error(`${label}.package must be a valid npm package name`);
    const version = optionalString(value.version, `${label}.version`);
    const registry = optionalString(value.registry, `${label}.registry`);
    const integrity = optionalString(value.integrity, `${label}.integrity`);
    if (integrity && (!sha512Integrity.test(integrity) || !version || !exactPackageVersion.test(version))) {
      throw new Error(`${label} requires an exact version and valid SHA-512 integrity`);
    }
    return {
      type: 'npm',
      package: packageName,
      ...(version ? { version } : {}),
      ...(registry ? { registry } : {}),
      ...(integrity ? { integrity } : {}),
    };
  }
  throw new Error(`${label}.source must be local, url, git-subdir, or npm`);
}

function parsePluginSource(
  path: ConfigPath,
  value: unknown,
  baseDirectory: string,
  label: string,
  marketplace?: MarketplaceLocation,
): PluginSource {
  if (typeof value === 'string') {
    const rawPath = requireString(value, label);
    return {
      type: 'local',
      path: marketplace
        ? resolveMarketplaceLocalPath(path, rawPath, marketplace, label)
        : path.resolve(baseDirectory, rawPath),
    };
  }
  return parseSourceObject(path, requireRecord(value, label), baseDirectory, label, marketplace);
}

function parseConfiguredEntry(
  path: ConfigPath,
  value: unknown,
  baseDirectory: string,
  label: string,
): ParsedConfiguredEntry {
  if (typeof value === 'string') return { source: parsePluginSource(path, value, baseDirectory, label) };
  const record = requireRecord(value, label);
  const description = optionalString(record.description, `${label}.description`);
  if (record.source === undefined && typeof record.path === 'string') {
    assertOnlyKeys(record, ['path', 'description'], label);
    return {
      source: { type: 'local', path: path.resolve(baseDirectory, requireString(record.path, `${label}.path`)) },
      ...(description ? { description } : {}),
    };
  }
  if (typeof record.source === 'string' && !['local', 'url', 'git-subdir', 'npm'].includes(record.source)) {
    assertOnlyKeys(record, ['source', 'description'], label);
    return {
      source: parsePluginSource(path, record.source, baseDirectory, `${label}.source`),
      ...(description ? { description } : {}),
    };
  }
  if (isRecord(record.source)) {
    assertOnlyKeys(record, ['source', 'description'], label);
    return {
      source: parsePluginSource(path, record.source, baseDirectory, `${label}.source`),
      ...(description ? { description } : {}),
    };
  }
  return {
    source: parseSourceObject(path, record, baseDirectory, label),
    ...(description ? { description } : {}),
  };
}

export function marketplaceRootFromManifest(path: ConfigPath, manifestPath: string): string | undefined {
  const normalized = path.resolve(manifestPath);
  for (const relativePath of MARKETPLACE_MANIFEST_RELATIVE_PATHS) {
    const suffix = path.normalize(relativePath);
    if (!normalized.endsWith(suffix)) continue;
    let root = normalized;
    for (const _segment of relativePath.split('/')) root = path.dirname(root);
    return root;
  }
  return undefined;
}

export function parseJsonRecord(text: string, filePath: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(
      `${label} at ${filePath} is invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return requireRecord(parsed, `${label} at ${filePath}`);
}

/** True when a root plugin.json opts into the Agent Plugins schema, which outranks legacy manifests. */
export function isAgentPluginRootManifest(text: string): boolean {
  const parsed = JSON.parse(text) as unknown;
  const schema = isRecord(parsed) && typeof parsed.$schema === 'string' ? parsed.$schema : undefined;
  return schema?.startsWith(AGENT_PLUGIN_SCHEMA_PREFIX) ?? false;
}

export function manifestMetadataFromRecord(
  manifestPath: string,
  manifest: Record<string, unknown>,
): PluginManifestMetadata {
  const schema = optionalString(manifest.$schema, `${manifestPath}.$schema`);
  const name = optionalString(manifest.name, `${manifestPath}.name`);
  const version = optionalString(manifest.version, `${manifestPath}.version`);
  const description = optionalString(manifest.description, `${manifestPath}.description`);
  return {
    path: manifestPath,
    ...(name ? { name } : {}),
    ...(version ? { version } : {}),
    ...(description ? { description } : {}),
    ...(schema?.startsWith(AGENT_PLUGIN_SCHEMA_PREFIX) ? { agentPluginSchema: schema } : {}),
  };
}

/** Entry for a discovered plugin root, or undefined after recording why its name is invalid. */
export function discoveredPluginEntry(
  path: ConfigPath,
  pluginRoot: string,
  manifest: PluginManifestMetadata,
  diagnostics: string[],
): { name: string; entry: PluginCatalogEntry } | undefined {
  const name = manifest.name ?? path.basename(pluginRoot);
  try {
    validatePluginIdSegment(name, `Plugin name in ${manifest.path}`);
  } catch (error) {
    diagnostics.push(error instanceof Error ? error.message : String(error));
    return undefined;
  }
  return {
    name,
    entry: {
      source: { type: 'local', path: pluginRoot },
      ...(manifest.description ? { description: manifest.description } : {}),
      manifest,
    },
  };
}

export interface MarketplaceDocument {
  name: string;
  plugins: unknown[];
}

export function parseMarketplaceDocument(
  marketplace: MarketplaceLocation,
  document: Record<string, unknown>,
): MarketplaceDocument {
  const name = requireString(document.name, `${marketplace.manifestPath}.name`);
  validatePluginIdSegment(name, `${marketplace.manifestPath}.name`);
  if (!Array.isArray(document.plugins)) throw new Error(`${marketplace.manifestPath}.plugins must be an array`);
  return { name, plugins: document.plugins };
}

export interface ParsedMarketplacePlugin {
  id: string;
  source: PluginSource;
  description?: string;
}

/** One marketplace plugin, or undefined when an earlier entry already claimed its id. Throws on invalid input. */
export function parseMarketplacePlugin(
  path: ConfigPath,
  marketplace: MarketplaceLocation,
  document: MarketplaceDocument,
  index: number,
  entries: Record<string, PluginCatalogEntry>,
): ParsedMarketplacePlugin | undefined {
  const label = `${marketplace.manifestPath}.plugins[${index}]`;
  const plugin = requireRecord(document.plugins[index], label);
  const pluginName = requireString(plugin.name, `${label}.name`);
  validatePluginIdSegment(pluginName, `${label}.name`);
  const id = `${pluginName}@${document.name}`;
  if (Object.hasOwn(entries, id)) return undefined;
  const source = parsePluginSource(path, plugin.source, marketplace.root, `${label}.source`, marketplace);
  const description = optionalString(plugin.description, `${label}.description`);
  return { id, source, ...(description ? { description } : {}) };
}

export function catalogEntry(
  source: PluginSource,
  description: string | undefined,
  manifest: PluginManifestMetadata | undefined,
  marketplace?: string,
): PluginCatalogEntry {
  const resolvedDescription = description ?? manifest?.description;
  return {
    source,
    ...(marketplace ? { marketplace } : {}),
    ...(resolvedDescription ? { description: resolvedDescription } : {}),
    ...(manifest ? { manifest } : {}),
  };
}

export function parseConfiguredRoots(path: ConfigPath, source: PluginCatalogConfigSource): string[] {
  if (source.value === undefined) return [];
  const document = requireRecord(source.value, `plugins in ${source.filePath}`);
  assertOnlyKeys(document, ['roots', 'entries', 'standalone', 'disabled'], `plugins in ${source.filePath}`);
  if (document.roots === undefined) return [];
  if (!Array.isArray(document.roots)) throw new Error(`plugins.roots in ${source.filePath} must be an array`);
  return document.roots.map((root, index) =>
    path.resolve(source.baseDirectory, requireString(root, `plugins.roots[${index}] in ${source.filePath}`)),
  );
}

/**
 * The plugin IDs one source lists under `plugins.standalone` (load in every session) or
 * `plugins.disabled` (never load). Throws on the first invalid value.
 */
export function parseConfiguredPluginList(source: PluginCatalogConfigSource, key: 'standalone' | 'disabled'): string[] {
  if (source.value === undefined) return [];
  const document = requireRecord(source.value, `plugins in ${source.filePath}`);
  const value = document[key];
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`plugins.${key} in ${source.filePath} must be an array`);
  return value.map((name, index) => requireString(name, `plugins.${key}[${index}] in ${source.filePath}`));
}

/** Validates the configured `plugins.entries` of one source. Throws on the first invalid entry. */
export function parseConfiguredEntries(
  path: ConfigPath,
  source: PluginCatalogConfigSource,
): Array<{ name: string; source: PluginSource; description?: string }> {
  if (source.value === undefined) return [];
  const document = requireRecord(source.value, `plugins in ${source.filePath}`);
  if (document.entries === undefined) return [];
  const configuredEntries = requireRecord(document.entries, `plugins.entries in ${source.filePath}`);
  return Object.entries(configuredEntries).map(([name, value]) => {
    validatePluginId(name, `Plugin entry "${name}" in ${source.filePath}`);
    const parsed = parseConfiguredEntry(
      path,
      value,
      source.baseDirectory,
      `plugins.entries.${name} in ${source.filePath}`,
    );
    return { name, ...parsed };
  });
}

export function pluginDirectoryForSource(source: PluginSource, homePoDirectory: string, path: ConfigPath): string {
  if (source.type === 'local') return source.path;
  const identity =
    source.type === 'git'
      ? ['git', source.url, source.path ?? '', source.ref ?? '', source.sha ?? '']
      : [
          'npm',
          source.package,
          source.version ?? '',
          source.registry ?? '',
          ...(source.integrity ? [source.integrity] : []),
        ];
  const digest = sha256(JSON.stringify(identity));
  return path.join(homePoDirectory, CACHE_DIRECTORY, digest);
}

/** Private generated snapshot, never a user-owned marketplace manifest. */
export function marketplaceSnapshotPath(
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>>,
  origin: string,
  path: ConfigPath,
): string {
  const authority = marketplaceOrigin(origin);
  const digest = sha256(authority);
  return path.join(poHomeDirectory(homeDirectory, environment, path), 'marketplace', digest, 'catalog.json');
}

/** Validate the entire snapshot before admitting any remote entry. Local explicit entries still win. */
export function marketplaceSnapshotEntries(
  text: string,
  origin: string,
  path: ConfigPath,
): Record<string, PluginCatalogEntry> {
  if (text.length > 2 * 1024 * 1024) throw new Error('Marketplace snapshot exceeds the size limit');
  const authority = marketplaceOrigin(origin);
  const snapshot = requireRecord(JSON.parse(text), 'Marketplace snapshot');
  if (snapshot.origin !== authority) throw new Error('Marketplace snapshot authority mismatch');
  const document = requireRecord(snapshot.document, 'Marketplace snapshot document');
  if (document.version !== 1) throw new Error('Unsupported marketplace snapshot version');
  const location = { root: '/', manifestPath: `${authority}/marketplace/v1/catalog.json` };
  const remote = parseMarketplaceDocument(location, requireRecord(document.marketplace, 'Marketplace document'));
  const entries: Record<string, PluginCatalogEntry> = {};
  for (let index = 0; index < remote.plugins.length; index += 1) {
    const plugin = parseMarketplacePlugin(path, location, remote, index, entries);
    if (!plugin) throw new Error('Duplicate marketplace plugin id');
    if (
      plugin.source.type !== 'npm' ||
      !plugin.source.integrity ||
      !plugin.source.version ||
      !exactPackageVersion.test(plugin.source.version) ||
      !sha512Integrity.test(plugin.source.integrity)
    ) {
      throw new Error('Marketplace plugins require pinned npm sources');
    }
    entries[plugin.id] = {
      ...catalogEntry(
        { ...plugin.source, registry: `${authority}/registry` },
        plugin.description,
        undefined,
        remote.name,
      ),
      available: {
        origin: authority,
        package: plugin.source.package,
        version: plugin.source.version,
        integrity: plugin.source.integrity,
      },
    };
  }
  return entries;
}

export function isRemotePluginSource(
  source: PluginSource,
): source is GitPluginSource | Extract<PluginSource, { type: 'npm' }> {
  return source.type !== 'local';
}

/** Host-owned receipt lookup is scope-bound, not origin-bound: changing authority must never hide an accepted pin. */
export function marketplaceInstalledPath(
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>>,
  origin: string,
  workspaceRoot: string | undefined,
  path: ConfigPath,
): string {
  const scope =
    workspaceRoot && path.resolve(workspaceRoot) !== path.resolve(homeDirectory)
      ? sha256(path.resolve(workspaceRoot))
      : 'host';
  return path.join(
    path.dirname(path.dirname(marketplaceSnapshotPath(homeDirectory, environment, origin, path))),
    `installed-${scope}.json`,
  );
}

/** Read only from marketplaceInstalledPath, never from plugins fields or repository-authored receipts. */
export function marketplaceInstalledEntries(
  text: string,
  origin: string,
  path: ConfigPath,
): Record<string, PluginCatalogEntry | null> {
  if (text.length > 2 * 1024 * 1024) throw new Error('Installed marketplace receipts exceed the size limit');
  const authority = marketplaceOrigin(origin);
  const receipt = requireRecord(JSON.parse(text), 'Installed marketplace receipt');
  if (receipt.version !== 1) throw new Error('Unsupported installed marketplace receipt version');
  const entries: Record<string, PluginCatalogEntry | null> = {};
  for (const [id, value] of Object.entries(requireRecord(receipt.entries, 'Installed marketplace entries'))) {
    // An explicit release in a workspace also masks an inherited host receipt, without approving a replacement.
    if (value === null) {
      entries[id] = null;
      continue;
    }
    const record = requireRecord(value, `Installed marketplace plugin ${id}`);
    const marketplace = requireString(record.marketplace, `Installed marketplace plugin ${id}.marketplace`);
    const plugin = id.slice(0, -(marketplace.length + 1));
    const approvedOrigin = marketplaceOrigin(requireString(record.origin, `Installed marketplace plugin ${id}.origin`));
    if (!id.endsWith(`@${marketplace}`) || record.origin !== approvedOrigin)
      throw new Error('Installed marketplace plugin identity mismatch');
    const normalized = marketplaceSnapshotEntries(
      JSON.stringify({
        origin: approvedOrigin,
        document: {
          version: 1,
          marketplace: {
            name: marketplace,
            plugins: [
              {
                name: plugin,
                description: record.description,
                source: {
                  source: 'npm',
                  package: record.package,
                  version: record.version,
                  integrity: record.integrity,
                },
              },
            ],
          },
        },
      }),
      approvedOrigin,
      path,
    )[id];
    if (!normalized?.available) throw new Error('Invalid installed marketplace plugin');
    const { available, ...entry } = normalized;
    entries[id] = {
      ...entry,
      installed: available,
      ...(approvedOrigin !== authority ? { authorityMismatch: true } : {}),
    };
  }
  return entries;
}
