import {
  AGENT_PLUGIN_MCP_SCHEMA_URL,
  type PoMcpAgentPluginProjectionSource,
  type PoMcpProjectionSource,
} from '@agimon-ai/po-core/mcpProjection';
import { type FileSystem, getOrThrow, writeFileAtomic } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { Path } from 'effect';

import type { PluginEntry } from '../../types/domains';
import {
  type JsonObject,
  type NormalizeAgentPluginMcpOptions,
  type NormalizedAgentPluginMcpSource,
  type NormalizedServer,
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  assertProjectionSource,
  assertRootConfigPath,
  disabledResult,
  emptyServerDiagnostic,
  expandPluginPlaceholders,
  isInside,
  isPluginRelativeCommand,
  nonEmptyString,
  normalizeEnvironment,
  optionalStringArray,
  parseMcpDocument,
  remoteServer,
  serverDisposition,
  serverType,
  skippedServerDiagnostic,
  sourceLabel,
  stagedCacheKey,
  stagedContents,
  stagedInternalPath,
  stdioServer,
  workingDirectoryCandidate,
} from './normalize';

export type {
  AgentPluginMcpConfigSource,
  NormalizeAgentPluginMcpOptions,
  NormalizedAgentPluginMcpSource,
} from './normalize';

type Context = Parameters<FileSystem['readTextFile']>[1];

export interface AgentPluginMcpHostProcess {
  readonly fileMode?: (filePath: string) => Promise<number | undefined>;
  readonly setFileMode?: (filePath: string, mode: number) => Promise<void>;
}

const AGENT_PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function setPrivateMode(
  fs: FileSystem,
  filePath: string,
  mode: number,
  context: Context,
  hostProcess?: AgentPluginMcpHostProcess,
): Promise<void> {
  if (fs.setMode) {
    getOrThrow(await fs.setMode(filePath, mode, context));
    return;
  }
  if (hostProcess?.setFileMode) {
    await hostProcess.setFileMode(filePath, mode);
    return;
  }
}

async function realContainedPath(
  path: Path.Path,
  fs: FileSystem,
  root: string,
  candidate: string,
  label: string,
  context: Context,
): Promise<string> {
  const real = await fs.canonicalPath(candidate, context);
  if (!real.ok) throw new Error(`${label} does not exist`);
  if (!isInside(path, root, real.value)) throw new Error(`${label} escapes its allowed plugin directory`);
  return real.value;
}

async function normalizeCommand(
  path: Path.Path,
  fs: FileSystem,
  command: string,
  pluginRoot: string,
  context: Context,
  hostProcess?: AgentPluginMcpHostProcess,
): Promise<string> {
  if (!isPluginRelativeCommand(command)) return command;
  const resolved = await realContainedPath(path, fs, pluginRoot, path.resolve(pluginRoot, command), 'command', context);
  if (getOrThrow(await fs.fileInfo(resolved, context)).kind !== 'file') {
    throw new Error('command must resolve to a regular file');
  }
  // Execute bits stand in for access(X_OK); hosts without file modes omit hostProcess.fileMode and skip this check.
  const mode = hostProcess?.fileMode ? await hostProcess.fileMode(resolved) : undefined;
  if (mode !== undefined && (mode & 0o111) === 0) throw new Error('command must resolve to an executable file');
  return resolved;
}

async function normalizeWorkingDirectory(
  path: Path.Path,
  fs: FileSystem,
  declared: unknown,
  pluginRoot: string,
  pluginDataDirectory: string,
  context: Context,
): Promise<string> {
  const declaredCwd = workingDirectoryCandidate(path, declared, pluginRoot, pluginDataDirectory);
  if (!declaredCwd) return pluginRoot;
  const resolved = await realContainedPath(path, fs, declaredCwd.base, declaredCwd.candidate, 'cwd', context);
  if (getOrThrow(await fs.fileInfo(resolved, context)).kind !== 'directory') {
    throw new Error('cwd must resolve to a directory');
  }
  return resolved;
}

async function normalizeServer(
  path: Path.Path,
  fs: FileSystem,
  raw: unknown,
  pluginRoot: string,
  pluginDataDirectory: string,
  name: string,
  context: Context,
  hostProcess?: AgentPluginMcpHostProcess,
): Promise<NormalizedServer> {
  const type = serverType(raw, name);
  const declaration = raw as JsonObject;
  if (type !== 'stdio') return remoteServer(declaration, name, type);
  const command = await normalizeCommand(
    path,
    fs,
    nonEmptyString(declaration.command, 'command'),
    pluginRoot,
    context,
    hostProcess,
  );
  const args = optionalStringArray(declaration.args, 'args')?.map((item) =>
    expandPluginPlaceholders(item, pluginRoot, pluginDataDirectory),
  );
  const env = normalizeEnvironment(path, declaration.env, pluginRoot, pluginDataDirectory);
  const cwd = await normalizeWorkingDirectory(path, fs, declaration.cwd, pluginRoot, pluginDataDirectory, context);
  return stdioServer(name, { command, ...(args ? { args } : {}), env, cwd });
}

/** Owner-only plugin data directory; a symbolic link or non-directory rejects the source. */
async function preparePluginDataDirectory(
  fs: FileSystem,
  directory: string,
  context: Context,
  hostProcess?: AgentPluginMcpHostProcess,
): Promise<string> {
  const info = await fs.fileInfo(directory, context);
  if (info.ok) {
    if (info.value.kind !== 'directory') throw new Error('pluginDataDirectory must be a real directory');
  } else if (info.error.code === 'not_found') {
    getOrThrow(await fs.createDir(directory, { recursive: true }, context));
  } else {
    throw info.error;
  }
  await setPrivateMode(fs, directory, PRIVATE_DIRECTORY_MODE, context, hostProcess);
  return getOrThrow(await fs.canonicalPath(directory, context));
}

/**
 * Content-addressed and owner-only. The name hashes the contents, so replacing an
 * existing staged file through a uniquely named temporary file never changes what it holds.
 */
async function writeStagedInternalConfig(
  path: Path.Path,
  fs: FileSystem,
  target: string,
  contents: string,
  stagingDirectory: string,
  context: Context,
  hostProcess?: AgentPluginMcpHostProcess,
): Promise<void> {
  getOrThrow(await fs.createDir(stagingDirectory, { recursive: true }, context));
  await setPrivateMode(fs, stagingDirectory, PRIVATE_DIRECTORY_MODE, context, hostProcess);
  await writeFileAtomic(fs, target, contents, context, path);
  await setPrivateMode(fs, target, PRIVATE_FILE_MODE, context, hostProcess);
}

/**
 * Validates one Agent Plugins v1 `mcp.json` and stages a native mcp-proxy layer,
 * reading and writing through the injected file system.
 *
 * Server validation is isolated: one malformed server is diagnosed and skipped.
 * Document/schema, source identity, or plugin-boundary failures reject the whole
 * source. Only the two portable plugin placeholders are expanded; the staged
 * layer is tagged `internal`, so legacy `${ENV}` interpolation cannot run again.
 */
export async function normalizeAgentPluginMcpSourceAsync(
  fs: FileSystem,
  source: PoMcpAgentPluginProjectionSource,
  options: NormalizeAgentPluginMcpOptions & { path: Path.Path; hostProcess?: AgentPluginMcpHostProcess },
  context: Context,
): Promise<NormalizedAgentPluginMcpSource> {
  const { path, hostProcess } = options;
  const label = sourceLabel(source);
  try {
    assertProjectionSource(path, source);
    const pluginRoot = getOrThrow(await fs.canonicalPath(source.pluginRoot, context));
    const pluginDataDirectory = await preparePluginDataDirectory(fs, source.pluginDataDirectory, context, hostProcess);
    const configPath = await realContainedPath(path, fs, pluginRoot, source.configPath, 'mcp.json', context);
    assertRootConfigPath(path, configPath, pluginRoot);

    const bytes = getOrThrow(await fs.readBinaryFile(configPath, context));
    const servers = parseMcpDocument(source, bytes, label);
    const internalServers = Object.create(null) as Record<string, JsonObject>;
    const claudeServers = Object.create(null) as Record<string, JsonObject>;
    const droppedServers: string[] = [];
    const diagnostics: string[] = [];

    for (const [name, rawServer] of Object.entries(servers)) {
      const disposition = serverDisposition(name, options);
      if (disposition === 'empty') {
        diagnostics.push(emptyServerDiagnostic(label));
        continue;
      }
      if (disposition === 'dropped') {
        droppedServers.push(name);
        continue;
      }
      try {
        const normalized = await normalizeServer(
          path,
          fs,
          rawServer,
          pluginRoot,
          pluginDataDirectory,
          name,
          context,
          hostProcess,
        );
        internalServers[name] = normalized.internal;
        claudeServers[name] = normalized.claude;
      } catch (error) {
        droppedServers.push(name);
        diagnostics.push(skippedServerDiagnostic(label, name, error));
      }
    }

    const contents = stagedContents(internalServers);
    const target = stagedInternalPath(path, source, contents, options.stagingDirectory);
    await writeStagedInternalConfig(path, fs, target, contents, options.stagingDirectory, context, hostProcess);
    return {
      configSource: { path: target, format: 'internal', cacheKey: stagedCacheKey(source, configPath, contents) },
      claudeConfig: { mcpServers: claudeServers },
      serverNames: Object.keys(internalServers),
      droppedServers,
      diagnostics,
    };
  } catch (error) {
    return disabledResult(label, error);
  }
}

async function stablePluginIdentityAsync(fs: FileSystem, entry: PluginEntry, context: Context): Promise<string> {
  const source = entry.source;
  const identity =
    source?.type === 'git'
      ? ['git', source.url, source.path ?? '']
      : source?.type === 'npm'
        ? ['npm', source.registry ?? '', source.package]
        : ['local', getOrThrow(await fs.canonicalPath(entry.directory, context))];
  return sha256(JSON.stringify(identity));
}

async function rootAgentPluginSchemaAsync(
  fs: FileSystem,
  entry: PluginEntry,
  context: Context,
  path: Path.Path,
): Promise<string | undefined> {
  const manifestPath = path.join(entry.directory, 'plugin.json');
  if (entry.manifest?.path === manifestPath && entry.manifest.agentPluginSchema === AGENT_PLUGIN_SCHEMA) {
    return AGENT_PLUGIN_SCHEMA;
  }
  try {
    const info = await fs.fileInfo(manifestPath, context);
    if (!info.ok || info.value.kind !== 'file') return undefined;
    const parsed = JSON.parse(getOrThrow(await fs.readTextFile(manifestPath, context))) as unknown;
    return isPlainObject(parsed) && parsed.$schema === AGENT_PLUGIN_SCHEMA ? AGENT_PLUGIN_SCHEMA : undefined;
  } catch {
    return undefined;
  }
}

/** One plugin's MCP config as a projection source over an injected FileSystem, or nothing when it ships none. */
export async function pluginMcpSourceAsync(
  fs: FileSystem,
  entry: PluginEntry,
  pluginDataRoot: string,
  context: Context,
  path: Path.Path,
): Promise<PoMcpProjectionSource | undefined> {
  if (entry.mcp === false) return undefined;
  const pluginRoot = getOrThrow(await fs.canonicalPath(entry.directory, context));
  const agentPlugin = (await rootAgentPluginSchemaAsync(fs, entry, context, path)) === AGENT_PLUGIN_SCHEMA;
  const configPath = path.join(pluginRoot, agentPlugin ? 'mcp.json' : '.mcp.json');
  const info = await fs.fileInfo(configPath, context);
  if (!info.ok) {
    if (info.error.code === 'not_found') return undefined;
    throw info.error;
  }
  if (info.value.kind !== 'file') return undefined;
  const content = getOrThrow(await fs.readBinaryFile(configPath, context));
  const contentDigest = sha256(content);
  const pluginId = await stablePluginIdentityAsync(fs, entry, context);
  const sourceId = `plugin:${pluginId}`;
  if (!agentPlugin) return { sourceId, owner: 'plugin', format: 'native', configPath, contentDigest };
  return {
    sourceId,
    owner: 'plugin',
    format: 'agent-plugin-v1',
    configPath,
    contentDigest,
    pluginId,
    pluginRoot,
    pluginDataDirectory: path.join(pluginDataRoot, pluginId),
    mcpSchemaUrl: AGENT_PLUGIN_MCP_SCHEMA_URL,
  };
}
