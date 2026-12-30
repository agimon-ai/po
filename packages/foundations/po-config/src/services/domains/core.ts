import type { ConfigPath } from '../../types/configPath';
import type {
  DomainDefinition,
  DomainManifest,
  DomainMcpAllowlist,
  DomainPlugin,
  PluginCatalog,
  PluginEntry,
  ResolvedDomain,
} from '../../types/domains';
import { globalPoConfigDirectory } from '../config';
import type { PoConfigSource } from '../layeredConfig';
import { parseConfiguredPluginList, pluginDirectoryForSource, type PluginCatalogConfigSource } from '../pluginCatalog';
import { expandDomainNames } from './completion';

export const DOMAINS_FILE = 'domains.yaml';
const UNKNOWN_DOMAIN_ERROR = 'Unknown domain';
const UNKNOWN_PLUGIN_ERROR = 'Unknown plugin';
const MISSING_PLUGIN_DIRECTORY_ERROR = 'Plugin directory does not exist';
const DEFAULT_DOMAINS_PATH = '.po/domains.yaml';
const SUPPORTED_AGENT_PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  return value;
}

function assertOnlyKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unexpected = Object.keys(record).filter((key) => !allowed.includes(key));
  if (unexpected.length > 0) throw new Error(`${label} contains unsupported field "${unexpected[0]}"`);
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  return value.trim();
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value, label);
}

function parseStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of non-empty strings`);
  return [...new Set(value.map((entry, index) => requireString(entry, `${label}[${index}]`)))];
}

function parseOptionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean`);
  return value;
}

function parseDefaultDomains(value: unknown): string[] {
  return parseStringArray(value, `defaultDomains in ${DEFAULT_DOMAINS_PATH}`);
}

function parseDomainPlugin(value: unknown, label: string): DomainPlugin {
  if (typeof value === 'string') return requireString(value, label);
  const plugin = requireRecord(value, label);
  assertOnlyKeys(plugin, ['name', 'skills', 'agents', 'hooks', 'mcp'], label);
  const skills = plugin.skills === undefined ? undefined : parseStringArray(plugin.skills, `${label}.skills`);
  const agents = plugin.agents === undefined ? undefined : parseStringArray(plugin.agents, `${label}.agents`);
  const hooks = parseOptionalBoolean(plugin.hooks, `${label}.hooks`);
  const mcp = parseOptionalBoolean(plugin.mcp, `${label}.mcp`);
  return {
    name: requireString(plugin.name, `${label}.name`),
    ...(skills ? { skills } : {}),
    ...(agents ? { agents } : {}),
    ...(hooks === undefined ? {} : { hooks }),
    ...(mcp === undefined ? {} : { mcp }),
  };
}

function parseMcpAllowlist(value: unknown, label: string): DomainMcpAllowlist {
  const mcp = requireRecord(value, label);
  assertOnlyKeys(mcp, ['servers', 'proxy'], label);
  return {
    ...(mcp.servers === undefined ? {} : { servers: parseStringArray(mcp.servers, `${label}.servers`) }),
    ...(mcp.proxy === undefined ? {} : { proxy: parseStringArray(mcp.proxy, `${label}.proxy`) }),
  };
}

function parseDomain(value: unknown, label: string): DomainDefinition {
  const domain = requireRecord(value, label);
  assertOnlyKeys(domain, ['description', 'plugins', 'mcp', 'sharedSkills'], label);
  const description = optionalString(domain.description, `${label}.description`);
  if (domain.plugins !== undefined && !Array.isArray(domain.plugins)) {
    throw new Error(`${label}.plugins must be an array`);
  }
  const sharedSkills = parseOptionalBoolean(domain.sharedSkills, `${label}.sharedSkills`);
  return {
    ...(description ? { description } : {}),
    ...(Array.isArray(domain.plugins)
      ? { plugins: domain.plugins.map((plugin, index) => parseDomainPlugin(plugin, `${label}.plugins[${index}]`)) }
      : {}),
    ...(domain.mcp === undefined ? {} : { mcp: parseMcpAllowlist(domain.mcp, `${label}.mcp`) }),
    ...(sharedSkills === undefined ? {} : { sharedSkills }),
  };
}

function parseAliases(value: unknown, label: string): Record<string, string[]> {
  if (value === undefined) return {};
  const aliases = requireRecord(value, label);
  return Object.fromEntries(
    Object.entries(aliases).map(([name, domains]) => [name, parseStringArray(domains, `${label}.${name}`)]),
  );
}

/** Domains, aliases, and defaults folded from the sources, plus the catalog inputs. */
export interface DomainSourceSummary {
  readonly aliases: Record<string, string[]>;
  readonly domains: Record<string, ResolvedDomain>;
  readonly defaultDomains: string[] | undefined;
  readonly catalogSources: PluginCatalogConfigSource[];
  /** `plugins.standalone` from every source, in source order. */
  readonly standalone: string[];
  /** `plugins.disabled` from every source, in source order. */
  readonly disabled: string[];
}

/**
 * Folds domain sources in precedence order.
 *
 * Named domains and explicit plugin entries are replaced by later repository
 * definitions. Configured roots accumulate, with exact marketplace manifests
 * deduplicated in discovery order. Explicit entries override discovered IDs.
 */
export function summarizeDomainSources(sources: ReadonlyArray<PoConfigSource<unknown>>): DomainSourceSummary {
  const aliases: Record<string, string[]> = {};
  const domains: Record<string, ResolvedDomain> = {};
  let defaultDomains: string[] | undefined;

  for (const source of sources) {
    const document = requireRecord(source.document, source.filePath);
    assertOnlyKeys(document, ['plugins', 'domains', 'aliases', 'defaultDomains'], source.filePath);
    Object.assign(aliases, parseAliases(document.aliases, `aliases in ${source.filePath}`));
    if (document.domains !== undefined) {
      const sourceDomains = requireRecord(document.domains, `domains in ${source.filePath}`);
      for (const [name, definition] of Object.entries(sourceDomains)) {
        domains[name] = {
          ...parseDomain(definition, `domains.${name} in ${source.filePath}`),
          baseDirectory: source.baseDirectory,
        };
      }
    }
    if (Object.hasOwn(document, 'defaultDomains')) defaultDomains = parseDefaultDomains(document.defaultDomains);
  }

  const catalogSources = sources.map((source) => ({
    filePath: source.filePath,
    baseDirectory: source.baseDirectory,
    value: requireRecord(source.document, source.filePath).plugins,
  }));
  // Both lists accumulate like roots: a repository can add to them but not undo a personal entry.
  const collect = (key: 'standalone' | 'disabled') => [
    ...new Set(catalogSources.flatMap((source) => parseConfiguredPluginList(source, key))),
  ];
  return {
    aliases,
    domains,
    defaultDomains,
    catalogSources,
    standalone: collect('standalone'),
    disabled: collect('disabled'),
  };
}

/** Joins the summary with its plugin catalog and checks the default domains exist. */
export function completeDomainManifest(summary: DomainSourceSummary, plugins: PluginCatalog): DomainManifest {
  const { aliases, domains, defaultDomains, standalone, disabled } = summary;
  if (defaultDomains) {
    for (const name of expandDomainNames({ plugins, domains, aliases }, defaultDomains)) {
      if (!Object.hasOwn(domains, name)) {
        throw new Error(`Unknown default domain "${name}" in ${DEFAULT_DOMAINS_PATH}`);
      }
    }
  }
  return {
    plugins,
    domains,
    aliases,
    ...(defaultDomains ? { defaultDomains } : {}),
    ...(standalone.length > 0 ? { standalone } : {}),
    ...(disabled.length > 0 ? { disabled } : {}),
  };
}

export function domainNamesOf(manifest: DomainManifest): string[] {
  return [...new Set([...Object.keys(manifest.domains), ...Object.keys(manifest.aliases)])].sort();
}

/**
 * Whether to include .claude/skills as shared fallbacks.
 *
 * Shared skills are included unless every selected domain opts out, so mixing a
 * trimmed domain with an untrimmed one cannot strip the untrimmed one's skills.
 */
export function sharedSkillsFor(manifest: DomainManifest, domainNames: string[]): boolean {
  const expanded = expandDomainNames(manifest, domainNames);
  if (expanded.length === 0) return true;
  return expanded.some((name) => manifest.domains[name]?.sharedSkills !== false);
}

/**
 * One step of plugin entry resolution, in order. A driver throws on `error`,
 * throws when `mustBeDirectory` names a path that is not a directory, then keeps
 * the first entry for each directory.
 */
export type PluginEntryStep =
  | { readonly error: string }
  | { readonly entry: PluginEntry; readonly mustBeDirectory: boolean };

export function missingPluginDirectoryMessage(directory: string): string {
  return `${MISSING_PLUGIN_DIRECTORY_ERROR}: ${directory}`;
}

/**
 * Plans named domain plugins, preserving each subset filter, then standalone plugins, then
 * explicit directories. A disabled plugin is left out wherever it is named.
 */
export function pluginEntrySteps(
  path: ConfigPath,
  manifest: DomainManifest,
  domainNames: string[],
  explicitDirectories: string[],
  homeDirectory: string,
): PluginEntryStep[] {
  const steps: PluginEntryStep[] = [];
  const homePoDirectory = globalPoConfigDirectory(homeDirectory, undefined, path);
  const disabled = new Set(manifest.disabled ?? []);
  const entryFor = (pluginName: string, plugin: PluginCatalog['entries'][string]): PluginEntry => {
    if (plugin.authorityMismatch)
      throw new Error(
        `Marketplace authority changed for "${pluginName}". Restore its approved origin, or explicitly disable and freshly enable it from the new origin.`,
      );
    return {
      name: pluginName,
      directory: pluginDirectoryForSource(plugin.source, homePoDirectory, path),
      source: plugin.source,
      ...(plugin.manifest ? { manifest: plugin.manifest } : {}),
      ...(plugin.manifest?.agentPluginSchema === SUPPORTED_AGENT_PLUGIN_SCHEMA
        ? { skillDiscovery: 'direct-children' as const }
        : {}),
    };
  };

  for (const domainName of expandDomainNames(manifest, domainNames)) {
    const domain = manifest.domains[domainName];
    if (!domain) return [...steps, { error: `${UNKNOWN_DOMAIN_ERROR}: ${domainName}` }];
    for (const selection of domain.plugins ?? []) {
      const isSubset = typeof selection !== 'string';
      const pluginName = isSubset ? selection.name : selection;
      if (disabled.has(pluginName)) continue;
      const plugin = manifest.plugins.entries[pluginName];
      if (!plugin) {
        return [...steps, { error: `${UNKNOWN_PLUGIN_ERROR} "${pluginName}" referenced by domain "${domainName}"` }];
      }
      steps.push({
        mustBeDirectory: plugin.source.type === 'local',
        entry: {
          ...entryFor(pluginName, plugin),
          // The domain is only in scope here. `resolvePluginDirectories` keeps
          // just the path, so anything downstream that wants to say which domain
          // brought a plugin has to be told now or not at all.
          domain: domainName,
          ...(isSubset && selection.skills ? { skills: selection.skills } : {}),
          ...(isSubset && selection.agents ? { agents: selection.agents } : {}),
          ...(isSubset && selection.hooks !== undefined ? { hooks: selection.hooks } : {}),
          ...(isSubset && selection.mcp !== undefined ? { mcp: selection.mcp } : {}),
        },
      });
    }
  }

  for (const pluginName of manifest.standalone ?? []) {
    const plugin = manifest.plugins.entries[pluginName];
    // ponytail: a stale standalone name is skipped rather than failing every session; the
    // settings page drops names it removes, so only a hand edit leaves one behind.
    if (!plugin || disabled.has(pluginName)) continue;
    steps.push({ mustBeDirectory: plugin.source.type === 'local', entry: entryFor(pluginName, plugin) });
  }

  for (const configuredDirectory of explicitDirectories) {
    const directory = path.resolve(configuredDirectory);
    steps.push({
      mustBeDirectory: true,
      entry: { name: path.basename(directory), directory, source: { type: 'local', path: directory } },
    });
  }
  return steps;
}

export const PO_DOMAINS_ENV = 'PO_DOMAINS';
export const DEFAULT_DOMAIN = 'default';
const MARKETING_PRESET = 'marketing';

function parseDomainList(value: string): string[] {
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Domains selected when the caller names none.
 *
 * Configuration keeps this axis independent of the preset. The
 * preset-derived choice is retained only as the compatibility fallback for
 * domains files that declare no defaultDomains.
 */
export function defaultDomainsForPreset(
  preset: string,
  environment: Record<string, string | undefined>,
  defaultDomains?: readonly string[],
): string[] {
  const inherited = environment[PO_DOMAINS_ENV];
  // An explicitly empty variable means no domains, so this tests for the key
  // rather than for a truthy value.
  if (inherited !== undefined) return parseDomainList(inherited);
  if (defaultDomains !== undefined) return [...defaultDomains];
  return parseDomainList(preset === MARKETING_PRESET ? MARKETING_PRESET : DEFAULT_DOMAIN);
}
