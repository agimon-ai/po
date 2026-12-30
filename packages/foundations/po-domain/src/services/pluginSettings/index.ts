import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import {
  loadDomainsAsync,
  marketplaceInstalledEntries,
  marketplaceInstalledPath,
  type MarketplacePluginPin,
  pluginDirectoryForSource,
  type DomainManifest,
  type PluginCatalogEntry,
} from '@agimon-ai/po-config/domains';
import { BACKGROUND_CONTEXT, getOrThrow, writeFileAtomic, type FileSystem } from '@agimon-ai/po-core/platform';
import { parseSkillRelations } from '@agimon-ai/po-core/skills';
import type { Path } from 'effect';
import { Document, isMap, isScalar, isSeq, parseDocument, type YAMLSeq } from 'yaml';

import { PluginSettingsError } from '../../dataTypes/pluginSettingsErrors';
import { SAFE_DOMAIN_NAME } from '../../types/domains';
import type {
  DomainPluginOrigin,
  DomainPluginSummary,
  DomainSummary,
  PluginSettingsView,
} from '../../types/webDomainSettings';
import { materializePluginEntries } from '../pluginMaterializer';
import { skillName } from '../resourceCollector/skillParse';
import type { PluginSettingsHost } from './type';

export type { PluginSettingsHost } from './type';

const io = BACKGROUND_CONTEXT;
const DOMAINS_FILE = 'domains.yaml';
/** Where uploads land, relative to `~/.po`; also the `plugins.roots` entry that discovers them. */
export const UPLOADED_PLUGINS_DIRECTORY = 'plugins';
const SKILL_FILE = 'SKILL.md';
/** A plugin's skills sit at most this deep under `skills/`, so a stray tree cannot stall the page. */
const MAX_SKILL_DEPTH = 4;

type YamlKey = string | number;

export function globalDomainsFile(host: PluginSettingsHost): string {
  return host.path.join(globalPoConfigDirectory(host.homeDirectory, host.environment, host.path), DOMAINS_FILE);
}

/** The file an edit lands in: the workspace's own when the page is opened for one, else the personal one. */
function domainsFile(host: PluginSettingsHost): string {
  return host.workspaceRoot ? host.path.join(host.workspaceRoot, '.po', DOMAINS_FILE) : globalDomainsFile(host);
}

export function uploadedPluginsDirectory(host: PluginSettingsHost): string {
  return host.path.join(
    globalPoConfigDirectory(host.homeDirectory, host.environment, host.path),
    UPLOADED_PLUGINS_DIRECTORY,
  );
}

function isInside(path: Path.Path, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

async function readTextIfPresent(fs: FileSystem, filePath: string): Promise<string | undefined> {
  const result = await fs.readTextFile(filePath, io);
  if (result.ok) return result.value;
  if (result.error.code === 'not_found') return undefined;
  throw result.error;
}

/** Skill names under `skills/`, by frontmatter name or folder; unreadable files are left out. */
async function skillNames(
  path: Path.Path,
  fs: FileSystem,
  pluginDirectory: string,
  directChildren: boolean,
): Promise<string[]> {
  const names: string[] = [];
  const walk = async (directory: string, depth: number): Promise<void> => {
    const listing = await fs.listDir(directory, io);
    if (!listing.ok) return;
    for (const item of listing.value) {
      const child = path.join(directory, item.name);
      if (item.kind === 'file' && item.name === SKILL_FILE && depth > 0) {
        const text = await fs.readTextFile(child, io);
        if (!text.ok) continue;
        names.push(skillName(child, parseSkillRelations(text.value).attributes));
      } else if (item.kind === 'directory' && depth < (directChildren ? 1 : MAX_SKILL_DEPTH)) {
        await walk(child, depth + 1);
      }
    }
  };
  await walk(path.join(pluginDirectory, 'skills'), 0);
  return [...new Set(names)].sort();
}

async function recordKeys(fs: FileSystem, file: string, key: string): Promise<string[]> {
  const text = await fs.readTextFile(file, io);
  if (!text.ok) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.value);
  } catch (error) {
    // Invalid optional metadata hides only this section. Parser messages can contain secrets.
    if (error instanceof SyntaxError) return [];
    throw error;
  }
  if (typeof parsed !== 'object' || parsed === null) return [];
  const value = (parsed as Record<string, unknown>)[key];
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.keys(value) : [];
}

/** Server names from the plugin's MCP config, where the session would read it. */
async function mcpServerNames(
  path: Path.Path,
  fs: FileSystem,
  pluginDirectory: string,
  agentPlugin: boolean,
): Promise<string[]> {
  const file = path.join(pluginDirectory, agentPlugin ? 'mcp.json' : '.mcp.json');
  return (await recordKeys(fs, file, 'mcpServers')).sort();
}

async function hookCount(path: Path.Path, fs: FileSystem, pluginDirectory: string): Promise<number> {
  return (await recordKeys(fs, path.join(pluginDirectory, 'hooks', 'hooks.json'), 'hooks')).length;
}

function originOf(path: Path.Path, entry: PluginCatalogEntry, uploads: string): DomainPluginOrigin {
  const { source } = entry;
  if (entry.marketplace) return { kind: 'marketplace', marketplace: entry.marketplace };
  if (source.type === 'local')
    return isInside(path, uploads, source.path) ? { kind: 'uploaded' } : { kind: 'folder', path: source.path };
  return { kind: 'remote', source: source.type === 'git' ? source.url : source.package };
}

/** What one plugin's files say it brings. Unreadable contents show as empty rather than failing the page. */
export async function describePlugin(
  { fs, path }: Pick<PluginSettingsHost, 'fs' | 'path'>,
  directory: string,
  agentPlugin: boolean,
): Promise<Pick<DomainPluginSummary, 'skills' | 'mcpServers' | 'hooks'>> {
  return {
    skills: await skillNames(path, fs, directory, agentPlugin),
    mcpServers: await mcpServerNames(path, fs, directory, agentPlugin),
    hooks: await hookCount(path, fs, directory),
  };
}

function pluginNameOf(selection: NonNullable<DomainManifest['domains'][string]['plugins']>[number]): string {
  return typeof selection === 'string' ? selection : selection.name;
}

/**
 * The catalog the page shows: the personal file alone, or with one workspace's file over it when
 * the page is opened for that workspace. Another repository never shows up.
 */
async function loadManifest(host: PluginSettingsHost): Promise<DomainManifest> {
  return await loadDomainsAsync(
    host.fs,
    host.workspaceRoot ?? host.homeDirectory,
    io,
    host.homeDirectory,
    host.environment,
    await host.readOrigin(),
    host.path,
  );
}

/** Settings > Plugins: the personal domains and every plugin the personal catalog knows. */
export async function readPluginSettings(host: PluginSettingsHost): Promise<PluginSettingsView> {
  const manifest = await loadManifest(host);
  // On a workspace's page, a domain the personal file defines unchanged is inherited from the computer.
  const { workspaceRoot, ...computer } = host;
  const personal = workspaceRoot === undefined ? undefined : await loadManifest(computer);
  const inherited = (name: string): boolean =>
    personal?.domains[name] !== undefined &&
    JSON.stringify(personal.domains[name]) === JSON.stringify(manifest.domains[name]);
  const poDirectory = globalPoConfigDirectory(host.homeDirectory, host.environment, host.path);
  const uploads = uploadedPluginsDirectory(host);
  const domains: DomainSummary[] = Object.entries(manifest.domains)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, domain]) => ({
      name,
      ...(domain.description ? { description: domain.description } : {}),
      plugins: (domain.plugins ?? []).map(pluginNameOf),
      ...(inherited(name) ? { inherited: true } : {}),
    }));
  const disabled = new Set(manifest.disabled ?? []);
  const standalone = new Set(manifest.standalone ?? []);
  const plugins = await Promise.all(
    Object.entries(manifest.plugins.entries)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(async ([name, entry]): Promise<DomainPluginSummary> => {
        const directory = pluginDirectoryForSource(entry.source, poDirectory, host.path);
        const present = getOrThrow(await host.fs.exists(directory, io));
        const inDomains = domains.filter((domain) => domain.plugins.includes(name)).map((domain) => domain.name);
        return {
          name,
          ...(entry.source.type === 'npm' && entry.source.version
            ? { version: entry.source.version }
            : entry.manifest?.version
              ? { version: entry.manifest.version }
              : {}),
          ...(entry.installed ? { installed: entry.installed } : {}),
          ...(entry.installed &&
          entry.available &&
          (entry.installed.version !== entry.available.version ||
            entry.installed.integrity !== entry.available.integrity)
            ? { update: entry.available }
            : {}),
          ...(entry.description ? { description: entry.description } : {}),
          origin: originOf(host.path, entry, uploads),
          ...(present
            ? await describePlugin(host, directory, entry.manifest?.agentPluginSchema !== undefined)
            : { skills: [], mcpServers: [], hooks: 0, missing: true }),
          domains: inDomains,
          enabled: !disabled.has(name) && (inDomains.length > 0 || standalone.has(name)),
          // Uploads belong to the computer, so a workspace page never offers to delete one.
          deletable:
            !host.workspaceRoot && entry.source.type === 'local' && isInside(host.path, uploads, entry.source.path),
        };
      }),
  );
  return { domains, plugins };
}

function scalarNames(node: unknown): string[] {
  return isSeq(node) ? node.items.flatMap((item) => (isScalar(item) ? [String(item.value)] : [])) : [];
}

function setNames(document: Document, keys: readonly YamlKey[], names: readonly string[]): void {
  if (names.length === 0) {
    // A fresh workspace file may have no such list, or no `plugins` at all, to take a name out of.
    if (document.hasIn(keys)) document.deleteIn(keys);
    return;
  }
  document.setIn(keys, document.createNode([...names], { flow: true }));
}

function editNames(document: Document, keys: readonly YamlKey[], edit: (names: string[]) => string[]): void {
  setNames(document, keys, [...new Set(edit(scalarNames(document.getIn(keys))))]);
}

function selectionName(item: unknown): string | undefined {
  if (isScalar(item)) return String(item.value);
  if (isMap(item)) return String(item.get('name'));
  return undefined;
}

function domainPlugins(document: Document, domain: string): YAMLSeq | undefined {
  const node = document.getIn(['domains', domain, 'plugins']);
  return isSeq(node) ? node : undefined;
}

function requireOwnDomain(document: Document, domain: string): void {
  if (!document.hasIn(['domains', domain])) {
    throw new PluginSettingsError({ message: `There is no domain named ${domain} in your domains.yaml.`, status: 404 });
  }
}

/**
 * Makes sure the edited file defines `domain`. A workspace that edits a domain it inherits from the
 * computer first takes its own copy, since a later file replaces a domain whole.
 */
async function adoptDomain(host: PluginSettingsHost, document: Document, domain: string): Promise<void> {
  if (host.workspaceRoot && !document.hasIn(['domains', domain])) {
    const inherited = (await loadManifest(host)).domains[domain];
    if (inherited) {
      const { baseDirectory: _base, ...definition } = inherited;
      document.setIn(['domains', domain], document.createNode(definition));
    }
  }
  requireOwnDomain(document, domain);
}

function removeFromDomain(document: Document, domain: string, plugin: string): void {
  const plugins = domainPlugins(document, domain);
  if (plugins) plugins.items = plugins.items.filter((item) => selectionName(item) !== plugin);
}

function addToDomain(document: Document, domain: string, names: readonly string[]): void {
  const plugins = domainPlugins(document, domain);
  if (!plugins) {
    document.setIn(['domains', domain, 'plugins'], document.createNode([...names]));
    return;
  }
  const present = new Set(plugins.items.map(selectionName));
  for (const name of names) if (!present.has(name)) plugins.add(document.createNode(name));
}

function globalDomainNames(document: Document): string[] {
  const domains = document.get('domains');
  return isMap(domains) ? domains.items.map((pair) => String(isScalar(pair.key) ? pair.key.value : pair.key)) : [];
}

/**
 * Applies one edit to the page's `domains.yaml`, keeping its comments, then reloads the catalog.
 * A result the loader refuses is rolled back, so the page can never leave every session failing.
 */
async function editDomains(
  host: PluginSettingsHost,
  edit: (document: Document) => void | Promise<void>,
  complete?: () => Promise<PluginSettingsView>,
): Promise<PluginSettingsView> {
  const file = domainsFile(host);
  const before = await readTextIfPresent(host.fs, file);
  const parsed = parseDocument(before ?? '');
  if (parsed.errors.length > 0) {
    throw new PluginSettingsError({
      message: `Your domains.yaml is not valid YAML: ${parsed.errors[0]!.message}`,
      status: 422,
    });
  }
  // An empty or comment-only file starts a fresh mapping; anything else must already be one.
  const document: Document = parsed.contents === null ? new Document({}) : parsed;
  if (!isMap(document.contents))
    throw new PluginSettingsError({ message: 'Your domains.yaml must be a mapping at the top.', status: 422 });
  await edit(document);
  await writeFileAtomic(host.fs, file, document.toString(), io, host.path);
  try {
    return await (complete ? complete() : readPluginSettings(host));
  } catch (error) {
    if (before === undefined) getOrThrow(await host.fs.remove(file, { force: true }, io));
    else await writeFileAtomic(host.fs, file, before, io, host.path);
    throw new PluginSettingsError({
      message: `Po left your domains.yaml as it was, because the change would not load: ${error instanceof Error ? error.message : String(error)}`,
      status: 422,
    });
  }
}

function requirePlugin(view: PluginSettingsView, name: string): DomainPluginSummary {
  const plugin = view.plugins.find((candidate) => candidate.name === name);
  if (!plugin) throw new PluginSettingsError({ message: `Po has no plugin named ${name}.`, status: 404 });
  return plugin;
}

function selectedPluginNames(manifest: DomainManifest, names: readonly string[]): Set<string> {
  const disabled = new Set(manifest.disabled ?? []);
  return new Set([
    ...[
      ...(manifest.standalone ?? []),
      ...Object.values(manifest.domains).flatMap((domain) => (domain.plugins ?? []).map(pluginNameOf)),
    ].filter((name) => !disabled.has(name)),
    ...names,
  ]);
}

/** Materialize pinned sources before committing selection. Listing never downloads plugin code. */
async function withPinnedPlugins(
  host: PluginSettingsHost,
  names: readonly string[],
  action: () => Promise<PluginSettingsView>,
): Promise<PluginSettingsView> {
  const manifest = await loadManifest(host);
  const selected = selectedPluginNames(manifest, names);
  const entries = [...selected].flatMap((name) => {
    const plugin = manifest.plugins.entries[name];
    if (plugin?.authorityMismatch)
      throw new PluginSettingsError({
        message: `Marketplace authority changed for ${name}. Restore its approved origin, or disable it before freshly enabling it from the new origin.`,
        status: 409,
      });
    if (!plugin || plugin.source.type !== 'npm' || !plugin.source.integrity) return [];
    return [
      {
        name,
        source: plugin.source,
        directory: pluginDirectoryForSource(
          plugin.source,
          globalPoConfigDirectory(host.homeDirectory, host.environment, host.path),
          host.path,
        ),
      },
    ];
  });
  try {
    await materializePluginEntries(entries, {
      fs: host.fs,
      path: host.path,
      homeDirectory: host.homeDirectory,
      environment: host.environment,
      readOrigin: host.readOrigin,
    });
  } catch (error) {
    throw new PluginSettingsError({
      message: `Po could not verify this plugin: ${error instanceof Error ? error.message : String(error)}`,
      status: 422,
    });
  }
  const newlyAccepted = [...selected].flatMap((name) => {
    const entry = manifest.plugins.entries[name];
    // Only the host-admitted snapshot carries available. Repository or local marketplace metadata cannot grant a receipt.
    return entry?.available &&
      entry.marketplace &&
      !entry.installed &&
      entry.source.type === 'npm' &&
      entry.source.package === entry.available.package &&
      entry.source.version === entry.available.version &&
      entry.source.integrity === entry.available.integrity
      ? [{ name, entry, pin: entry.available }]
      : [];
  });
  return await writeAcceptedPlugins(host, newlyAccepted, action);
}

async function writeAcceptedPlugins(
  host: PluginSettingsHost,
  accepted: readonly { name: string; entry: PluginCatalogEntry; pin: MarketplacePluginPin }[],
  action: () => Promise<PluginSettingsView>,
  removed: readonly string[] = [],
): Promise<PluginSettingsView> {
  if (accepted.length === 0 && removed.length === 0) return action();
  const origin = await host.readOrigin();
  const file = marketplaceInstalledPath(
    host.homeDirectory,
    host.environment ?? {},
    origin,
    host.workspaceRoot,
    host.path,
  );
  const before = await readTextIfPresent(host.fs, file);
  if (before !== undefined) marketplaceInstalledEntries(before, origin, host.path);
  const records = before === undefined ? {} : (JSON.parse(before) as { entries: Record<string, unknown> }).entries;
  for (const name of removed) records[name] = null;
  for (const { name, entry, pin } of accepted) {
    if (pin.origin !== origin || !entry.marketplace)
      throw new PluginSettingsError({
        message: 'Marketplace authority changed. Reload before confirming this plugin.',
        status: 409,
      });
    records[name] = {
      ...pin,
      marketplace: entry.marketplace,
      ...(entry.description ? { description: entry.description } : {}),
    };
  }
  const text = JSON.stringify({ version: 1, origin, entries: records });
  marketplaceInstalledEntries(text, origin, host.path);
  await writeFileAtomic(host.fs, file, text, io, host.path);
  try {
    return await action();
  } catch (error) {
    if (before === undefined) getOrThrow(await host.fs.remove(file, { force: true }, io));
    else await writeFileAtomic(host.fs, file, before, io, host.path);
    throw error;
  }
}

/** Explicitly confirm the displayed candidate. Re-enabling never calls this operation. */
export async function updateMarketplacePlugin(
  host: PluginSettingsHost,
  plugin: string,
  expected: MarketplacePluginPin,
): Promise<PluginSettingsView> {
  const manifest = await loadManifest(host);
  const entry = manifest.plugins.entries[plugin];
  if (!entry?.installed || entry.authorityMismatch || !entry.marketplace || entry.source.type !== 'npm')
    throw new PluginSettingsError({ message: 'This plugin has no accepted marketplace installation.', status: 409 });
  const next = entry.available;
  if (
    !next ||
    next.origin !== expected.origin ||
    next.package !== expected.package ||
    next.version !== expected.version ||
    next.integrity !== expected.integrity
  )
    throw new PluginSettingsError({
      message: 'The marketplace update changed. Reload and confirm its exact version and integrity again.',
      status: 409,
    });
  try {
    const source = {
      type: 'npm' as const,
      package: next.package,
      version: next.version,
      integrity: next.integrity,
      registry: `${next.origin}/registry`,
    };
    await materializePluginEntries(
      [...selectedPluginNames(manifest, [plugin])].flatMap((name) => {
        const selected = name === plugin ? source : manifest.plugins.entries[name]?.source;
        return selected?.type === 'npm' && selected.integrity
          ? [
              {
                name,
                source: selected,
                directory: pluginDirectoryForSource(
                  selected,
                  globalPoConfigDirectory(host.homeDirectory, host.environment, host.path),
                  host.path,
                ),
              },
            ]
          : [];
      }),
      {
        fs: host.fs,
        path: host.path,
        homeDirectory: host.homeDirectory,
        environment: host.environment,
        readOrigin: host.readOrigin,
      },
    );
  } catch (error) {
    throw new PluginSettingsError({
      message: `Po could not verify this update. The installed version is unchanged: ${error instanceof Error ? error.message : String(error)}`,
      status: 422,
    });
  }
  return writeAcceptedPlugins(host, [{ name: plugin, entry, pin: next }], () => readPluginSettings(host));
}

/**
 * Turns a plugin on or off. In a domain, off adds it to `plugins.disabled`; standalone, on adds
 * it to `plugins.standalone` so it loads in every session, and off takes it out again.
 */
export async function setPluginEnabled(
  host: PluginSettingsHost,
  plugin: string,
  enabled: boolean,
): Promise<PluginSettingsView> {
  const current = requirePlugin(await readPluginSettings(host), plugin);
  const forget = !enabled && (await loadManifest(host)).plugins.entries[plugin]?.authorityMismatch;
  const edit = () =>
    editDomains(
      host,
      (document) => {
        const inDomain = current.domains.length > 0;
        // ponytail: both lists add up across files, so a workspace cannot take a plugin out of the
        // computer's own; off there is always a `disabled` entry, and a plugin the computer disabled stays off.
        const offByList = inDomain || host.workspaceRoot !== undefined;
        editNames(document, ['plugins', 'disabled'], (names) =>
          enabled || !offByList ? names.filter((name) => name !== plugin) : [...names, plugin],
        );
        editNames(document, ['plugins', 'standalone'], (names) =>
          enabled && !inDomain ? [...names, plugin] : names.filter((name) => name !== plugin),
        );
      },
      forget ? () => writeAcceptedPlugins(host, [], () => readPluginSettings(host), [plugin]) : undefined,
    );
  return enabled ? withPinnedPlugins(host, [plugin], edit) : edit();
}

/** Adds plugins to a personal domain. A standalone plugin added here stops loading everywhere. */
export async function addPluginsToDomain(
  host: PluginSettingsHost,
  domain: string,
  plugins: readonly string[],
): Promise<PluginSettingsView> {
  const view = await readPluginSettings(host);
  for (const plugin of plugins) requirePlugin(view, plugin);
  return await withPinnedPlugins(host, plugins, () =>
    editDomains(host, async (document) => {
      await adoptDomain(host, document, domain);
      addToDomain(document, domain, plugins);
      editNames(document, ['plugins', 'standalone'], (names) => names.filter((name) => !plugins.includes(name)));
    }),
  );
}

/** Takes a plugin out of one domain. Out of its last domain, it is standalone and off. */
export async function removePluginFromDomain(
  host: PluginSettingsHost,
  domain: string,
  plugin: string,
): Promise<PluginSettingsView> {
  return await editDomains(host, async (document) => {
    await adoptDomain(host, document, domain);
    removeFromDomain(document, domain, plugin);
  });
}

export async function createDomain(
  host: PluginSettingsHost,
  name: string,
  description: string | undefined,
): Promise<PluginSettingsView> {
  if (!SAFE_DOMAIN_NAME.test(name)) {
    throw new PluginSettingsError({
      message: 'A domain name starts with a letter or number and has no spaces.',
      status: 400,
    });
  }
  const manifest = await loadManifest(host);
  if (Object.hasOwn(manifest.domains, name) || Object.hasOwn(manifest.aliases, name)) {
    throw new PluginSettingsError({ message: `A domain named ${name} already exists.`, status: 409 });
  }
  return await editDomains(host, (document) => {
    document.setIn(['domains', name], document.createNode({ ...(description ? { description } : {}), plugins: [] }));
  });
}

/** Deletes a personal domain and every default or alias naming it; its plugins stay installed. */
export async function deleteDomain(host: PluginSettingsHost, name: string): Promise<PluginSettingsView> {
  return await editDomains(host, (document) => {
    if (host.workspaceRoot && !document.hasIn(['domains', name])) {
      throw new PluginSettingsError({
        message: `${name} belongs to this computer, not this workspace. Delete it in Settings > Extensions, under Codex and Claude plugins.`,
        status: 409,
      });
    }
    requireOwnDomain(document, name);
    document.deleteIn(['domains', name]);
    if (document.has('defaultDomains')) {
      document.set(
        'defaultDomains',
        document.createNode(
          scalarNames(document.get('defaultDomains')).filter((entry) => entry !== name),
          { flow: true },
        ),
      );
    }
    const aliases = document.get('aliases');
    if (!isMap(aliases)) return;
    // Names first: editing an alias that ends up empty removes it from the map being read.
    const names = aliases.items.map((pair) => String(isScalar(pair.key) ? pair.key.value : pair.key));
    for (const alias of names) {
      editNames(document, ['aliases', alias], (targets) => targets.filter((target) => target !== name));
    }
  });
}

function forgetPlugin(document: Document, plugin: string): void {
  for (const domain of globalDomainNames(document)) removeFromDomain(document, domain, plugin);
  editNames(document, ['plugins', 'standalone'], (names) => names.filter((name) => name !== plugin));
  editNames(document, ['plugins', 'disabled'], (names) => names.filter((name) => name !== plugin));
}

/**
 * Deletes an uploaded plugin: its folder and every mention of it in your domains.yaml, and in the
 * domains.yaml of each workspace Po knows, since a domain naming a plugin that is gone fails to load.
 */
export async function deletePlugin(host: PluginSettingsHost, plugin: string): Promise<PluginSettingsView> {
  const source = (await loadManifest(host)).plugins.entries[plugin]?.source;
  if (!source) throw new PluginSettingsError({ message: `Po has no plugin named ${plugin}.`, status: 404 });
  if (source.type !== 'local' || !isInside(host.path, uploadedPluginsDirectory(host), source.path)) {
    throw new PluginSettingsError({
      message: `Po can only delete plugins uploaded here. Turn ${plugin} off instead.`,
      status: 409,
    });
  }
  const directory = source.path;
  const next = await editDomains(host, (document) => forgetPlugin(document, plugin));
  for (const workspaceRoot of host.workspaceRoots ?? []) {
    const workspace = { ...host, workspaceRoot };
    const text = await readTextIfPresent(host.fs, domainsFile(workspace));
    if (!text?.includes(plugin)) continue;
    try {
      await editDomains(workspace, (document) => forgetPlugin(document, plugin));
    } catch (error) {
      // A workspace file Po cannot edit was already not loading; it must not keep the plugin undeletable.
      if (!(error instanceof PluginSettingsError)) throw error;
    }
  }
  getOrThrow(await host.fs.remove(directory, { recursive: true, force: true }, io));
  return { ...next, plugins: next.plugins.filter((candidate) => candidate.name !== plugin) };
}

/**
 * Records a freshly unpacked upload: makes sure `~/.po/plugins` is a discovery root, creates the
 * named new domain, and puts the plugin in the chosen domains, or standalone and on when none.
 */
export async function registerUploadedPlugin(
  host: PluginSettingsHost,
  plugin: string,
  domains: readonly string[],
  newDomain: string | undefined,
): Promise<PluginSettingsView> {
  if (newDomain !== undefined && !SAFE_DOMAIN_NAME.test(newDomain)) {
    throw new PluginSettingsError({
      message: 'A domain name starts with a letter or number and has no spaces.',
      status: 400,
    });
  }
  const manifest = await loadManifest(host);
  if (
    newDomain !== undefined &&
    (Object.hasOwn(manifest.domains, newDomain) || Object.hasOwn(manifest.aliases, newDomain))
  ) {
    throw new PluginSettingsError({ message: `A domain named ${newDomain} already exists.`, status: 409 });
  }
  const uploads = uploadedPluginsDirectory(host);
  return await editDomains(host, (document) => {
    const roots = scalarNames(document.getIn(['plugins', 'roots']));
    const poDirectory = globalPoConfigDirectory(host.homeDirectory, host.environment, host.path);
    if (!roots.some((root) => host.path.resolve(poDirectory, root) === uploads)) {
      setNames(document, ['plugins', 'roots'], [...roots, UPLOADED_PLUGINS_DIRECTORY]);
    }
    if (newDomain !== undefined) document.setIn(['domains', newDomain], document.createNode({ plugins: [] }));
    const targets = [...domains, ...(newDomain === undefined ? [] : [newDomain])];
    for (const domain of targets) {
      requireOwnDomain(document, domain);
      addToDomain(document, domain, [plugin]);
    }
    if (targets.length === 0) editNames(document, ['plugins', 'standalone'], (names) => [...names, plugin]);
  });
}
