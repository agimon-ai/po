import type { PluginEntry, PluginSkillDiscovery } from '@agimon-ai/po-config/domains';
import { PO_MCP_PROJECTION_VERSION, type PoMcpProjectionSource } from '@agimon-ai/po-core/mcpProjection';
import { BACKGROUND_CONTEXT as io, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import { resolveSkillRelations } from '@agimon-ai/po-core/skills';
import type { Path } from 'effect';

import type {
  HarnessResourceOptions,
  HarnessResources,
  JsonObject,
  McpResourceOptions,
  NamedResource,
  StagedMcpResources,
} from '../../types/resources';
import { applyMcpAllowlist } from '../mcpFilter/index.edge';
import { adaptAgentDefinition, assertSafeAgentName, DISPATCHER_AGENT_NAME } from './agentDefinition';
import { canonicalJson, dispatcherAgentSource, isJsonObject, keepsName, skillMetadata } from './shared';
export { adaptAgentDefinition, DISPATCHER_AGENT_NAME } from './agentDefinition';

interface TenantResources {
  /** Tenant-confined filesystem. A revision covers the complete admitted resource tree. */
  fs: FileSystem;
  path: Path.Path;
  revision?: string;
}
function tenant(host?: Partial<TenantResources>) {
  if (!host?.fs || !host.path) throw new Error('Tenant filesystem required');
  return { fs: host.fs, path: host.path };
}
async function digest(text: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function resourceText(fs: FileSystem, file: string) {
  const reader = getOrThrow(await fs.openBinaryReader(file, { noFollow: true }, io));
  try {
    const limit = 256 * 1024;
    const bytes = getOrThrow(await reader.read(0, limit + 1, io));
    if (bytes.byteLength > limit) throw new Error('Domain resource exceeds 256 KiB');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } finally {
    await reader.close(io);
  }
}

async function markdown(path: Path.Path, fs: FileSystem, root: string, discovery?: PluginSkillDiscovery) {
  const files: string[] = [];
  let remaining = 4096;
  async function walk(directory: string, depth: number) {
    if (depth > 32) throw new Error('Resource depth limit exceeded');
    for (const entry of getOrThrow(await fs.listDir(directory, io))) {
      if (--remaining < 0) throw new Error('Resource count limit exceeded');
      const file = path.join(directory, entry.name);
      if (entry.kind === 'directory' && (discovery !== 'direct-children' || depth === 0)) await walk(file, depth + 1);
      if (
        entry.kind === 'file' &&
        (discovery
          ? entry.name === 'SKILL.md' && (discovery !== 'direct-children' || depth === 1)
          : entry.name.endsWith('.md'))
      )
        files.push(file);
    }
  }
  if (getOrThrow(await fs.exists(root, io))) await walk(root, 0);
  return files.sort();
}
const manifests = new WeakMap<FileSystem, Map<string, NamedResource[]>>();
export async function discoverSkillsAsync(
  repoRoot: string,
  root: string,
  discovery: PluginSkillDiscovery = 'recursive',
  cacheDirectory?: string,
  _environment?: Readonly<Record<string, string | undefined>>,
  host?: TenantResources,
): Promise<NamedResource[]> {
  const { fs, path } = tenant(host);
  const cache = manifests.get(fs) ?? new Map<string, NamedResource[]>();
  const key = JSON.stringify([cacheDirectory, repoRoot, root, discovery, host?.revision]);
  const cached = cache.get(key);
  if (cached) return structuredClone(cached);
  const resources: NamedResource[] = [];
  for (const file of await markdown(path, fs, root, discovery)) {
    const text = await resourceText(fs, file);
    resources.push({ path: file, ...skillMetadata(text, file), digest: await digest(text) });
  }
  const result = resolveSkillRelations(resources);
  if (host?.revision && result.length <= 256 && JSON.stringify(result).length <= 128 * 1024) {
    if (cache.size >= 16) cache.delete(cache.keys().next().value!);
    cache.set(key, structuredClone(result));
    manifests.set(fs, cache);
  }
  return result;
}

async function merge(
  fs: FileSystem,
  inputs: { configPath: string; owner: PoMcpProjectionSource['owner']; sourceId: string }[],
) {
  const servers = new Map<string, unknown>();
  const sources: PoMcpProjectionSource[] = [];
  const owned = new Set<string>();
  for (const input of inputs) {
    if (!getOrThrow(await fs.exists(input.configPath, io))) continue;
    const text = await resourceText(fs, input.configPath);
    const config: unknown = JSON.parse(text);
    if (!isJsonObject(config) || !isJsonObject(config.mcpServers ?? {})) throw new Error('Invalid MCP configuration');
    for (const [name, value] of Object.entries(config.mcpServers ?? {})) {
      if (owned.has(name) && canonicalJson(servers.get(name)) !== canonicalJson(value))
        throw new Error('Conflicting MCP server ' + name);
      servers.set(name, value);
      if (input.owner !== 'user') owned.add(name);
    }
    sources.push({ ...input, format: 'native', contentDigest: await digest(text) });
  }
  return { sources, config: { mcpServers: Object.fromEntries(servers) } };
}
export async function mergeMcpConfigsAsync(paths: string[], fs?: FileSystem): Promise<JsonObject> {
  if (!fs) throw new Error('Tenant filesystem required');
  return (
    await merge(
      fs,
      paths.map((configPath) => ({ configPath, sourceId: configPath, owner: 'plugin' })),
    )
  ).config;
}
function pluginEntry(plugin: string | PluginEntry): PluginEntry {
  return typeof plugin === 'string' ? { directory: plugin } : plugin;
}
export async function stageMcpResources(
  repoRoot: string,
  plugins: Array<string | PluginEntry>,
  options: McpResourceOptions & Partial<TenantResources>,
): Promise<StagedMcpResources> {
  const { fs, path } = tenant(options);
  const { temporaryDirectory, enabled, userMcpConfigPath, mcpAllowlist } = options;
  const { sources, config } = await merge(
    fs,
    enabled
      ? [
          ...(userMcpConfigPath
            ? [{ owner: 'user' as const, configPath: userMcpConfigPath, sourceId: 'user:mcp.json' }]
            : []),
          { owner: 'repository', configPath: path.join(repoRoot, '.mcp.json'), sourceId: 'repository:.mcp.json' },
          ...plugins
            .map(pluginEntry)
            .filter((entry) => entry.mcp !== false)
            .map((entry) => ({
              owner: 'plugin' as const,
              configPath: path.join(entry.directory, '.mcp.json'),
              sourceId: 'plugin:' + entry.directory,
            })),
        ]
      : [],
  );
  let mcpConfigPath: string | undefined;
  if (enabled) {
    getOrThrow(await fs.createDir(temporaryDirectory, { recursive: true }, io));
    const filtered = await applyMcpAllowlist(config, mcpAllowlist, repoRoot, temporaryDirectory, fs, path);
    mcpConfigPath = path.join(temporaryDirectory, 'mcp.json');
    getOrThrow(await fs.writeFile(mcpConfigPath, JSON.stringify(filtered), io));
  }
  const projection = {
    version: PO_MCP_PROJECTION_VERSION,
    enabled,
    repoRoot,
    sources,
    ...(mcpConfigPath ? { generatedConfigPath: mcpConfigPath } : {}),
    ...(mcpAllowlist ? { allowlist: structuredClone(mcpAllowlist) } : {}),
  } as const;
  const pluginMcpSources = sources.filter((source) => source.owner === 'plugin');
  return {
    mcpConfigPath,
    mcpProjection: {
      ...projection,
      stagingDirectory: temporaryDirectory,
      fingerprint: await digest(canonicalJson(projection)),
    },
    pluginMcpSources,
    pluginMcpConfigPaths: pluginMcpSources.map((s) => s.configPath),
  };
}

export async function collectResources(
  repoRoot: string,
  plugins: Array<string | PluginEntry>,
  options: HarnessResourceOptions & Partial<TenantResources>,
): Promise<HarnessResources & { skillSources: NamedResource[] }> {
  const { fs, path } = tenant(options);
  const temporaryDirectory = options.temporaryDirectory ?? path.join(repoRoot, '.po', 'tmp', crypto.randomUUID());
  const cleanup = async () => {
    if (!options.temporaryDirectory)
      getOrThrow(await fs.remove(temporaryDirectory, { recursive: true, force: true }, io));
  };
  const skills = new Map<string, NamedResource>();
  const agents = new Map<string, string>();
  const discover = (directory: string, discovery?: PluginSkillDiscovery) =>
    discoverSkillsAsync(
      repoRoot,
      path.join(directory, 'skills'),
      discovery,
      options.skillCacheDirectory,
      options.environment,
      { fs, path, revision: options.revision },
    );
  for (const entry of plugins.map(pluginEntry)) {
    for (const skill of await discover(entry.directory, entry.skillDiscovery)) {
      if (!keepsName(entry.skills, skill.name)) continue;
      if (skills.has(skill.name) && skills.get(skill.name)?.digest !== skill.digest)
        throw new Error('Conflicting skill ' + skill.name);
      skills.set(skill.name, skill);
    }
    if (options.agents || options.discoverAgents !== false) {
      for (const file of await markdown(path, fs, path.join(entry.directory, 'agents'))) {
        const { name, content } = adaptAgentDefinition(await resourceText(fs, file));
        if (!keepsName(entry.agents, name)) continue;
        if (name === DISPATCHER_AGENT_NAME || (agents.has(name) && agents.get(name) !== content))
          throw new Error('Conflicting agent ' + name);
        agents.set(assertSafeAgentName(name), content);
      }
    }
  }
  if (options.sharedSkills !== false)
    for (const skill of await discover(path.join(repoRoot, '.claude')))
      if (!skills.has(skill.name)) skills.set(skill.name, skill);
  const skillSources = resolveSkillRelations([...skills.values()]);
  const agentDirectories: string[] = [];
  try {
    getOrThrow(await fs.createDir(temporaryDirectory, { recursive: true }, io));
    if (options.agents) {
      // A reused run directory must never expose agents from a previous selection.
      const directory = path.join(temporaryDirectory, 'agents-' + crypto.randomUUID());
      getOrThrow(await fs.createDir(directory, { recursive: true }, io));
      for (const [name, content] of [...agents, [DISPATCHER_AGENT_NAME, dispatcherAgentSource()] as const])
        getOrThrow(await fs.writeFile(path.join(directory, name + '.md'), content, io));
      agentDirectories.push(directory);
    }
    const staged = await stageMcpResources(repoRoot, plugins, { ...options, enabled: options.mcp, temporaryDirectory });
    return {
      ...staged,
      temporaryDirectory,
      cleanup,
      agentDirectories,
      agentCount: agents.size,
      skillDirectories: skillSources.map((s) => s.path),
      skillCount: skillSources.length,
      skillSources,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
