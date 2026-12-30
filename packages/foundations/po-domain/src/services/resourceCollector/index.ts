import { normalizeAgentPluginMcpSourceAsync, pluginMcpSourceAsync } from '@agimon-ai/po-config/agentPluginMcp';
import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import type { PluginEntry, PluginSkillDiscovery } from '@agimon-ai/po-config/domains';
import {
  PO_MCP_PROJECTION_VERSION,
  type PoMcpProjection,
  type PoMcpProjectionSource,
} from '@agimon-ai/po-core/mcpProjection';
import { BACKGROUND_CONTEXT as io, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';

type FileInfo = Extract<Awaited<ReturnType<FileSystem['fileInfo']>>, { ok: true }>['value'];
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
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
import { applyMcpAllowlist } from '../mcpFilter';
import { resolveSkillCacheDirectory } from '../skillCacheLocation';
import { adaptAgentDefinition, assertSafeAgentName, DISPATCHER_AGENT_NAME } from './agentDefinition';
import { canonicalJson, skillMetadata, dispatcherAgentSource, keepsName } from './shared';
import { splitFrontmatter } from './skillParse';

export { adaptAgentDefinition, DISPATCHER_AGENT_NAME } from './agentDefinition';

const SKILL_MANIFEST_VERSION = 6;
const SKILL_MANIFEST_HASH_LENGTH = 16;
const PLUGIN_DATA_DIRECTORY = 'plugin-data';

function projectionFingerprint(input: Omit<PoMcpProjection, 'fingerprint' | 'stagingDirectory'>): string {
  return sha256(canonicalJson(input));
}

interface SkillManifestFile extends NamedResource {
  path: string;
  name: string;
  description?: string;
  digest: string;
  size: number;
  mtimeMs: number;
  ctimeMs?: number;
}

interface SkillManifestDirectory {
  path: string;
  mtimeMs: number;
  ctimeMs?: number;
}

interface SkillManifest {
  version: number;
  root: string;
  discovery: PluginSkillDiscovery;
  files: SkillManifestFile[];
  directories: SkillManifestDirectory[];
}

function requireFileSystem(fileSystem: FileSystem | undefined, caller: string): FileSystem {
  if (!fileSystem) throw new Error(`${caller} requires an injected filesystem.`);
  return fileSystem;
}

async function skillManifestPath(
  path: Path.Path,
  fileSystem: FileSystem,
  repoRoot: string,
  skillRoot: string,
  discovery: PluginSkillDiscovery,
  cacheDirectory?: string,
  environment: Readonly<Record<string, string | undefined>> = {},
): Promise<string> {
  const key = sha256(`${path.resolve(skillRoot)}\0${discovery}`).slice(0, SKILL_MANIFEST_HASH_LENGTH);
  const directory =
    cacheDirectory ?? (await resolveSkillCacheDirectory(repoRoot, environment.HOME, environment, path, fileSystem));
  return path.join(directory, `${key}.json`);
}

async function ensurePrivateDirectory(fileSystem: FileSystem, target: string, recursive: boolean): Promise<void> {
  getOrThrow(await fileSystem.createDir(target, recursive ? { recursive: true, mode: 0o700 } : { mode: 0o700 }, io));
  if (fileSystem.setMode) {
    getOrThrow(await fileSystem.setMode(target, 0o700, io));
  }
}

async function writePrivateText(fileSystem: FileSystem, target: string, content: string): Promise<void> {
  if (fileSystem.writeFileWithOptions) {
    getOrThrow(await fileSystem.writeFileWithOptions(target, content, { mode: 0o600 }, io));
    return;
  }
  getOrThrow(await fileSystem.writeFile(target, content, io));
  if (fileSystem.setMode) {
    getOrThrow(await fileSystem.setMode(target, 0o600, io));
  }
}

async function statEntry(fileSystem: FileSystem, target: string): Promise<FileInfo> {
  return getOrThrow(await (fileSystem.statInfo ? fileSystem.statInfo(target, io) : fileSystem.fileInfo(target, io)));
}

async function readTextIfPresent(fileSystem: FileSystem, target: string): Promise<string | undefined> {
  const result = await fileSystem.readTextFile(target, io);
  if (result.ok) return result.value;
  if (result.error.code === 'not_found') return undefined;
  throw result.error;
}

async function listDirIfPresent(fileSystem: FileSystem, directory: string): Promise<FileInfo[] | undefined> {
  const result = await fileSystem.listDir(directory, io);
  if (result.ok) return result.value;
  if (result.error.code === 'not_found') return undefined;
  throw result.error;
}

async function pathExists(target: string, fileSystem: FileSystem): Promise<boolean> {
  const result = await fileSystem.exists(target, io);
  return result.ok ? result.value : false;
}

async function readSkillManifestAsync(
  path: Path.Path,
  manifestPath: string,
  root: string,
  discovery: PluginSkillDiscovery,
  fileSystem: FileSystem,
): Promise<SkillManifest | undefined> {
  try {
    const raw = getOrThrow(await fileSystem.readTextFile(manifestPath, io));
    const manifest = JSON.parse(raw) as SkillManifest;
    if (
      manifest.version !== SKILL_MANIFEST_VERSION ||
      manifest.root !== path.resolve(root) ||
      manifest.discovery !== discovery ||
      !Array.isArray(manifest.files) ||
      !Array.isArray(manifest.directories)
    ) {
      return undefined;
    }
    for (const previous of manifest.files) {
      const stat = await statEntry(fileSystem, previous.path);
      if (stat.kind !== 'file' || stat.size !== previous.size || stat.mtimeMs !== previous.mtimeMs) {
        return undefined;
      }
    }
    for (const previous of manifest.directories) {
      const stat = await statEntry(fileSystem, previous.path);
      if (stat.kind !== 'directory' || stat.mtimeMs !== previous.mtimeMs) {
        return undefined;
      }
    }
    return manifest;
  } catch {
    return undefined;
  }
}

async function writeSkillManifestAsync(
  path: Path.Path,
  manifestPath: string,
  manifest: SkillManifest,
  fileSystem: FileSystem,
): Promise<void> {
  const payload = `${JSON.stringify(manifest, null, 2)}\n`;
  const temporary = `${manifestPath}.${crypto.randomUUID()}.tmp`;
  await ensurePrivateDirectory(fileSystem, path.dirname(manifestPath), true);
  await writePrivateText(fileSystem, temporary, payload);
  try {
    getOrThrow(await fileSystem.renameFile(temporary, manifestPath, io));
  } catch (error) {
    await fileSystem.remove(temporary, { force: true }, io);
    // Keep the existing cache entry; discovery still returns the freshly scanned manifest.
    if (await pathExists(manifestPath, fileSystem)) return;
    throw error;
  }
}

/**
 * A directory entry resolved through any symlink, or undefined for a broken one.
 *
 * `readdir` reports symlinks with lstat semantics, so a symlinked skill
 * directory answers false to both `isDirectory()` and `isFile()` and would be
 * skipped by a naive branch. Pi stats through the link instead
 * (dist/core/skills.js:171-183) and treats a failing stat as a broken link to
 * skip, which is what keeps a shared skill published as a symlink visible.
 */
async function resolveFileInfoKindAsync(
  entry: FileInfo,
  fileSystem: FileSystem,
): Promise<{ directory: boolean; file: boolean } | undefined> {
  if (entry.kind !== 'symlink') return { directory: entry.kind === 'directory', file: entry.kind === 'file' };
  try {
    const stat = await statEntry(fileSystem, entry.path);
    return { directory: stat.kind === 'directory', file: stat.kind === 'file' };
  } catch {
    return undefined;
  }
}

async function scanSkillManifestAsync(
  path: Path.Path,
  root: string,
  discovery: PluginSkillDiscovery,
  fileSystem: FileSystem,
): Promise<SkillManifest> {
  const directories: SkillManifestDirectory[] = [];
  const files: SkillManifestFile[] = [];
  // Following symlinks makes a cycle reachable, and this walk records every
  // directory it visits, so an unguarded cycle would exhaust the stack and the
  // manifest together. Real paths are what a cycle repeats.
  const visited = new Set<string>();
  const walk = async (directory: string, depth: number): Promise<void> => {
    const canonical = await fileSystem.canonicalPath(directory, io);
    if (!canonical.ok) {
      if (canonical.error.code === 'not_found') return;
      throw canonical.error;
    }
    if (visited.has(canonical.value)) return;
    visited.add(canonical.value);
    const directoryStat = await statEntry(fileSystem, directory);
    directories.push({ path: directory, mtimeMs: directoryStat.mtimeMs });
    const entries = await listDirIfPresent(fileSystem, directory);
    if (!entries) return;
    for (const entry of entries) {
      const candidate = path.join(directory, entry.name);
      const kind = await resolveFileInfoKindAsync(entry, fileSystem);
      if (!kind) continue;
      if (kind.directory) {
        if (discovery === 'recursive' || depth === 0) await walk(candidate, depth + 1);
        continue;
      }
      if (!kind.file || entry.name !== 'SKILL.md' || (discovery === 'direct-children' && depth !== 1)) {
        continue;
      }
      const content = getOrThrow(await fileSystem.readTextFile(candidate, io));
      const stat = await statEntry(fileSystem, candidate);
      files.push({
        path: candidate,
        ...skillMetadata(content, candidate),
        digest: sha256(content),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      });
    }
  };
  const resolvedRoot = path.resolve(root);
  await walk(resolvedRoot, 0);
  files.sort((left, right) => left.path.localeCompare(right.path));
  directories.sort((left, right) => left.path.localeCompare(right.path));
  return {
    version: SKILL_MANIFEST_VERSION,
    root: resolvedRoot,
    discovery,
    files: resolveSkillRelations(files),
    directories,
  };
}

export async function discoverSkillsAsync(
  repoRoot: string,
  root: string,
  discovery: PluginSkillDiscovery = 'recursive',
  cacheDirectory: string | undefined,
  environment: Readonly<Record<string, string | undefined>> = {},
  path: Path.Path,
  fileSystem?: FileSystem,
): Promise<NamedResource[]> {
  const fs = requireFileSystem(fileSystem, 'discoverSkillsAsync');
  if (!(await pathExists(root, fs))) return [];
  const manifestPath = await skillManifestPath(path, fs, repoRoot, root, discovery, cacheDirectory, environment);
  const cached = await readSkillManifestAsync(path, manifestPath, root, discovery, fs);
  const manifest = cached ?? (await scanSkillManifestAsync(path, root, discovery, fs));
  if (!cached) await writeSkillManifestAsync(path, manifestPath, manifest, fs);
  return resolveSkillRelations(
    manifest.files.map(({ name, path: filePath, description, digest, relations, skillLinks, diagnostics }) => ({
      name,
      path: filePath,
      digest,
      relations,
      skillLinks,
      diagnostics,
      ...(description === undefined ? {} : { description }),
    })),
  );
}

async function markdownFilesAsync(path: Path.Path, directory: string, fileSystem: FileSystem): Promise<string[]> {
  const entries = await listDirIfPresent(fileSystem, directory);
  if (!entries) return [];
  const results: string[] = [];
  for (const entry of entries) {
    const candidate = path.join(directory, entry.name);
    if (entry.kind === 'directory') results.push(...(await markdownFilesAsync(path, candidate, fileSystem)));
    if (entry.kind === 'file' && entry.name.endsWith('.md')) results.push(candidate);
  }
  return results;
}

async function frontmatterNameAsync(filePath: string, fileSystem: FileSystem): Promise<string> {
  const content = getOrThrow(await fileSystem.readTextFile(filePath, io));
  const { attributes } = splitFrontmatter(content);
  if (typeof attributes.name !== 'string') throw new Error(`Resource requires a name: ${filePath}`);
  return attributes.name;
}

async function assertUniqueAsync(resources: NamedResource[], kind: string, fileSystem: FileSystem): Promise<void> {
  const seen = new Map<string, string>();
  const digestByName = new Map<string, string>();
  for (const resource of resources) {
    const previous = seen.get(resource.name);
    const digest = resource.digest ?? sha256(getOrThrow(await fileSystem.readBinaryFile(resource.path, io)));
    if (previous && digestByName.get(resource.name) !== digest) {
      throw new Error(`Conflicting ${kind} "${resource.name}": ${previous} and ${resource.path}`);
    }
    seen.set(resource.name, resource.path);
    digestByName.set(resource.name, digest);
  }
}

export async function mergeMcpConfigsAsync(configPaths: string[], fileSystem?: FileSystem): Promise<JsonObject> {
  const fs = requireFileSystem(fileSystem, 'mergeMcpConfigsAsync');
  const merged: JsonObject = { mcpServers: {} };
  const servers = merged.mcpServers as Record<string, unknown>;
  const sources = new Map<string, string>();
  for (const configPath of configPaths) {
    const content = await readTextIfPresent(fs, configPath);
    if (content === undefined) continue;
    const config = JSON.parse(content) as JsonObject;
    const incoming = (config.mcpServers ?? {}) as Record<string, unknown>;
    for (const [name, definition] of Object.entries(incoming)) {
      const previous = servers[name];
      if (previous && JSON.stringify(previous) !== JSON.stringify(definition)) {
        throw new Error(`Conflicting MCP server "${name}": ${sources.get(name)} and ${configPath}`);
      }
      servers[name] = definition;
      sources.set(name, configPath);
    }
  }
  return merged;
}

async function mergeProjectedMcpConfigs(
  sources: readonly PoMcpProjectionSource[],
  stagingDirectory: string,
  path: Path.Path,
  fileSystem: FileSystem,
): Promise<JsonObject> {
  const merged: JsonObject = { mcpServers: {} };
  const servers = merged.mcpServers as Record<string, unknown>;
  const origins = new Map<string, string>();
  // The person's own entries are defaults: a repository or plugin entry with the same name replaces them.
  const userOwned = new Set<string>();

  for (const source of sources) {
    let config: JsonObject;
    if (source.format === 'agent-plugin-v1') {
      config = (
        await normalizeAgentPluginMcpSourceAsync(
          fileSystem,
          source,
          {
            stagingDirectory,
            // The generated file is consumed by external MCP clients. Keep wrapper
            // names there; Po strips its own in-process wrapper at runtime.
            stripProxyWrappers: false,
            path,
          },
          io,
        )
      ).claudeConfig;
    } else {
      const content = await readTextIfPresent(fileSystem, source.configPath);
      if (content === undefined) continue;
      config = JSON.parse(content) as JsonObject;
    }
    const incoming = (config.mcpServers ?? {}) as Record<string, unknown>;
    for (const [name, definition] of Object.entries(incoming)) {
      const previous = servers[name];
      if (previous && !userOwned.has(name) && JSON.stringify(previous) !== JSON.stringify(definition)) {
        throw new Error(`Conflicting MCP server "${name}": ${origins.get(name)} and ${source.configPath}`);
      }
      servers[name] = definition;
      origins.set(name, source.configPath);
      if (source.owner === 'user') userOwned.add(name);
      else userOwned.delete(name);
    }
  }

  return merged;
}

/** Stages only the MCP slice shared by Po and compatibility frontends. */
export async function stageMcpResources(
  repoRoot: string,
  plugins: Array<string | PluginEntry>,
  options: McpResourceOptions & {
    fs?: import('@agimon-ai/po-core/platform').FileSystem;
  },
): Promise<StagedMcpResources> {
  const { path } = options;
  const fileSystem = requireFileSystem(options.fs, 'stageMcpResources');
  const pluginEntries: PluginEntry[] = plugins.map((plugin) =>
    typeof plugin === 'string' ? { directory: plugin } : plugin,
  );
  const pluginMcpConfigPaths: string[] = [];
  const pluginMcpSources: PoMcpProjectionSource[] = [];
  const mcpSources: PoMcpProjectionSource[] = [];
  const pluginDataRoot =
    options.pluginDataRoot ??
    (options.homeDirectory === undefined
      ? undefined
      : path.join(globalPoConfigDirectory(options.homeDirectory, undefined, path), PLUGIN_DATA_DIRECTORY));
  const repositoryMcpPath = path.join(repoRoot, '.mcp.json');

  await ensurePrivateDirectory(fileSystem, options.temporaryDirectory, true);
  // First, so every later layer overrides it.
  if (options.enabled && options.userMcpConfigPath && (await pathExists(options.userMcpConfigPath, fileSystem))) {
    const content = getOrThrow(await fileSystem.readBinaryFile(options.userMcpConfigPath, io));
    mcpSources.push({
      sourceId: 'user:mcp.json',
      owner: 'user',
      format: 'native',
      configPath: options.userMcpConfigPath,
      contentDigest: sha256(content),
    });
  }
  if (options.enabled && (await pathExists(repositoryMcpPath, fileSystem))) {
    const content = getOrThrow(await fileSystem.readBinaryFile(repositoryMcpPath, io));
    mcpSources.push({
      sourceId: 'repository:.mcp.json',
      owner: 'repository',
      format: 'native',
      configPath: repositoryMcpPath,
      contentDigest: sha256(content),
    });
  }

  if (options.enabled) {
    for (const entry of pluginEntries) {
      if (pluginDataRoot === undefined) {
        throw new Error(
          'stageMcpResources requires options.pluginDataRoot or options.homeDirectory for plugin MCP sources.',
        );
      }
      const source = await pluginMcpSourceAsync(fileSystem, entry, pluginDataRoot, io, path);
      if (!source) continue;
      mcpSources.push(source);
      pluginMcpSources.push(source);
      pluginMcpConfigPaths.push(source.configPath);
    }
  }

  let mcpConfigPath: string | undefined;
  if (options.enabled) {
    mcpConfigPath = path.join(options.temporaryDirectory, 'mcp.json');
    const mergedSources = await mergeProjectedMcpConfigs(mcpSources, options.temporaryDirectory, path, fileSystem);
    const merged = options.mcpAllowlist
      ? await applyMcpAllowlist(
          mergedSources,
          options.mcpAllowlist,
          repoRoot,
          options.temporaryDirectory,
          path,
          fileSystem,
        )
      : mergedSources;
    const payload = `${JSON.stringify(merged, null, 2)}\n`;
    await writePrivateText(fileSystem, mcpConfigPath, payload);
  }

  const projectionWithoutRuntimePath = {
    version: PO_MCP_PROJECTION_VERSION,
    enabled: options.enabled,
    repoRoot,
    ...(mcpConfigPath ? { generatedConfigPath: mcpConfigPath } : {}),
    sources: options.enabled ? mcpSources : [],
    ...(options.mcpAllowlist ? { allowlist: structuredClone(options.mcpAllowlist) } : {}),
  } satisfies Omit<PoMcpProjection, 'fingerprint' | 'stagingDirectory'>;

  return {
    mcpConfigPath,
    mcpProjection: {
      ...projectionWithoutRuntimePath,
      stagingDirectory: options.temporaryDirectory,
      fingerprint: projectionFingerprint(projectionWithoutRuntimePath),
    },
    pluginMcpSources,
    pluginMcpConfigPaths,
  };
}

/**
 * Stages every resource the selected domains contribute, ready for one Pi session.
 *
 * The caller owns the returned cleanup(): the temporary directory holding agents
 * and the generated MCP config has to outlive this function and be removed once
 * the session that reads it is done.
 */
export async function collectResources(
  repoRoot: string,
  plugins: Array<string | PluginEntry>,
  options: HarnessResourceOptions & { fs?: import('@agimon-ai/po-core/platform').FileSystem },
): Promise<HarnessResources & { skillSources: NamedResource[] }> {
  const { path } = options;
  const fileSystem = requireFileSystem(options.fs, 'collectResources');
  const pluginEntries: PluginEntry[] = plugins.map((plugin) =>
    typeof plugin === 'string' ? { directory: plugin } : plugin,
  );
  // A caller-supplied directory is owned by the caller: it is either a live
  // session's directory or the synced one, and removing it here would delete
  // resources that outlive this collection.
  const ownsDirectory = options.temporaryDirectory === undefined;
  const temporaryDirectory =
    options.temporaryDirectory !== undefined
      ? options.temporaryDirectory
      : getOrThrow(await fileSystem.createTempDir('po-', io));
  await ensurePrivateDirectory(fileSystem, temporaryDirectory, true);
  const sharedSkills = path.join(repoRoot, '.claude', 'skills');
  // A domain can opt out of the always-on shared skills to keep its context small.
  const sharedSkillSources =
    options.sharedSkills === false
      ? []
      : await discoverSkillsAsync(
          repoRoot,
          sharedSkills,
          'recursive',
          options.skillCacheDirectory,
          options.environment,
          path,
          fileSystem,
        );
  const skillDirectories: string[] = [];
  const skillSources: NamedResource[] = [];
  const agentSources: Array<{ name: string; path: string }> = [];

  for (const entry of pluginEntries) {
    const pluginDirectory = entry.directory;
    const skills = path.join(pluginDirectory, 'skills');
    if (await pathExists(skills, fileSystem)) {
      const found = (
        await discoverSkillsAsync(
          repoRoot,
          skills,
          entry.skillDiscovery ?? 'recursive',
          options.skillCacheDirectory,
          options.environment,
          path,
          fileSystem,
        )
      ).filter((skill) => keepsName(entry.skills, skill.name));
      // Exact files let Pi skip another recursive traversal and make a plugin
      // subset unambiguous without staging copies of the skill bodies.
      skillDirectories.push(...found.map((skill) => skill.path));
      skillSources.push(...found);
    }
    if (options.agents || options.discoverAgents !== false) {
      const agents = path.join(pluginDirectory, 'agents');
      const agentFiles = await markdownFilesAsync(path, agents, fileSystem);
      const agentNames = await Promise.all(agentFiles.map((filePath) => frontmatterNameAsync(filePath, fileSystem)));
      agentSources.push(
        ...agentFiles
          .map((filePath, index) => ({ name: agentNames[index] ?? '', path: filePath }))
          .filter((agent) => keepsName(entry.agents, agent.name)),
      );
    }
  }

  await assertUniqueAsync(skillSources, 'skill', fileSystem);
  await assertUniqueAsync(sharedSkillSources, 'skill', fileSystem);
  // Pi keeps the first skill for a duplicated name. Selected domain plugins are
  // authoritative; shared Claude skills remain fallbacks for names no plugin owns.
  const pluginSkillNames = new Set(skillSources.map((skill) => skill.name));
  const fallbackSharedSkills = sharedSkillSources.filter((skill) => !pluginSkillNames.has(skill.name));
  skillDirectories.push(...fallbackSharedSkills.map((skill) => skill.path));
  skillSources.push(...fallbackSharedSkills);

  await assertUniqueAsync(agentSources, 'agent', fileSystem);
  if (agentSources.some((source) => source.name === DISPATCHER_AGENT_NAME)) {
    throw new Error(`Conflicting agent "${DISPATCHER_AGENT_NAME}": reserved by the agent harness`);
  }

  const agentDirectories: string[] = [];
  const outputDirectory = path.join(temporaryDirectory, 'agents');
  getOrThrow(await fileSystem.remove(outputDirectory, { recursive: true, force: true }, io));
  if (options.agents) {
    await ensurePrivateDirectory(fileSystem, outputDirectory, false);
    for (const source of agentSources) {
      const adapted = adaptAgentDefinition(getOrThrow(await fileSystem.readTextFile(source.path, io)));
      await writePrivateText(
        fileSystem,
        path.join(outputDirectory, `${assertSafeAgentName(adapted.name)}.md`),
        adapted.content,
      );
    }
    await writePrivateText(
      fileSystem,
      path.join(outputDirectory, `${DISPATCHER_AGENT_NAME}.md`),
      dispatcherAgentSource(),
    );
    agentDirectories.push(outputDirectory);
  }

  const { mcpConfigPath, mcpProjection, pluginMcpSources, pluginMcpConfigPaths } = await stageMcpResources(
    repoRoot,
    pluginEntries,
    {
      path,
      fs: fileSystem,
      enabled: options.mcp,
      temporaryDirectory,
      ...(options.homeDirectory ? { homeDirectory: options.homeDirectory } : {}),
      ...(options.mcpAllowlist ? { mcpAllowlist: options.mcpAllowlist } : {}),
      ...(options.pluginDataRoot ? { pluginDataRoot: options.pluginDataRoot } : {}),
      ...(options.userMcpConfigPath ? { userMcpConfigPath: options.userMcpConfigPath } : {}),
    },
  );

  return {
    temporaryDirectory,
    skillDirectories,
    skillSources: resolveSkillRelations(skillSources),
    skillCount: skillSources.length,
    agentCount: agentSources.length,
    agentDirectories,
    mcpConfigPath,
    mcpProjection,
    pluginMcpSources,
    pluginMcpConfigPaths,
    cleanup: () =>
      ownsDirectory
        ? fileSystem.remove(temporaryDirectory, { recursive: true, force: true }, io).then((result) => {
            getOrThrow(result);
          })
        : Promise.resolve(),
  };
}
