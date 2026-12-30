import { normalizeAgentPluginMcpSourceAsync } from '@agimon-ai/po-config/agentPluginMcp';
import type { PoMcpNativeProjectionSource } from '@agimon-ai/po-core/mcpProjection';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { Path } from 'effect';
import { parse as parseYaml, stringify as stringifyYaml, YAMLParseError } from 'yaml';

import type { McpConfigGroups, McpConfigGroupsInput, McpConfigSource, McpServerOrigin } from '../../types/mcpConfig';
import { pluginPathMcpScope, projectedSourceMcpScope, repositoryMcpScope } from '../mcpScope';
import { withVaultFallback } from '../mcpSecrets';
import { createConfigFiles, type McpConfigFiles, requireConfigFiles, stageConfig } from '../nodeHost';
import { isProxyWrapper, PROXY_SERVER_ALIASES } from '../proxyWrapper';

// The name check lives in `proxyWrapper` so the edge-safe server config can use it without this file's Node imports.
export { isProxyWrapper, PROXY_SERVER_NAME } from '../proxyWrapper';

const DEFAULT_UPSTREAM_CONFIG = 'mcp-config.yaml';
const CONFIG_ARGUMENT = '--config';

type JsonObject = Record<string, unknown>;

interface FilteredLayer {
  /** Original definitions for provenance and proxy lookup within this build only. */
  original: ReturnType<typeof serverDefinitions>;
  source: McpConfigSource;
  kept: string[];
  dropped: string[];
}

interface ConfigDocument {
  config: JsonObject;
  contents: string;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isYamlPath(path: Path.Path, filePath: string): boolean {
  const extension = path.extname(filePath).toLowerCase();
  return extension === '.yaml' || extension === '.yml';
}

async function readConfigDocument(
  path: Path.Path,
  fs: McpConfigFiles,
  filePath: string,
): Promise<ConfigDocument | undefined> {
  try {
    const contents = await fs.readFile(filePath, 'utf8');
    const parsed: unknown = isYamlPath(path, filePath) ? parseYaml(contents) : JSON.parse(contents);
    return isObject(parsed) ? { config: parsed, contents } : undefined;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof YAMLParseError) return undefined;
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return undefined;
  }
}

async function readConfigObject(
  path: Path.Path,
  fs: McpConfigFiles,
  filePath: string,
): Promise<JsonObject | undefined> {
  return (await readConfigDocument(path, fs, filePath))?.config;
}

function serverDefinitions(config: JsonObject | undefined): Record<string, unknown> {
  return isObject(config?.mcpServers) ? config.mcpServers : {};
}

async function oauthEligible(definition: unknown, environment: McpConfigGroupsInput['environment']): Promise<boolean> {
  if (!isObject(definition) || typeof definition.url !== 'string') return false;
  const { parseMcpConfig, resolveAuthScheme } = await import('@agimon-ai/po-mcp-proxy');
  try {
    const server = parseMcpConfig({ mcpServers: { server: definition } }, { ...environment }).mcpServers.server;
    return !!server && server.transport !== 'stdio' && resolveAuthScheme(server.config) === 'oauth';
  } catch {
    // Invalid entries cannot offer sign-in. Leave reporting to the runtime.
    return false;
  }
}

function isEnabledDefinition(definition: unknown): boolean {
  return !isObject(definition) || definition.disabled !== true;
}

/**
 * Resolves the upstream config referenced by the repository proxy wrapper.
 *
 * The wrapper remains useful to Claude, Codex, and other external clients. Po
 * embeds the same client/runtime code, so it reads this path and connects each
 * declared server itself instead of starting the wrapper as a nested MCP.
 */
async function resolveSharedConfigPathFrom(
  path: Path.Path,
  fs: McpConfigFiles,
  repoRoot: string,
  repositoryConfigPath: string,
  original?: FilteredLayer['original'],
): Promise<string | undefined> {
  const servers = original ?? serverDefinitions(await readConfigObject(path, fs, repositoryConfigPath));
  const proxy = [...PROXY_SERVER_ALIASES]
    .map((name) => servers[name])
    .find((definition): definition is JsonObject => isObject(definition));
  const rawArgs: unknown = proxy?.args;
  const args = Array.isArray(rawArgs) ? (rawArgs as unknown[]) : [];
  const configArgumentIndex = args.indexOf(CONFIG_ARGUMENT);
  const declared = args[configArgumentIndex + 1];
  const candidate =
    configArgumentIndex >= 0 && typeof declared === 'string'
      ? path.resolve(repoRoot, declared)
      : path.join(repoRoot, DEFAULT_UPSTREAM_CONFIG);
  try {
    await fs.access(candidate);
    return candidate;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return undefined;
  }
}

export async function resolveSharedConfigPath(
  repoRoot: string,
  path: Path.Path,
  fileSystem?: FileSystem | McpConfigFiles,
): Promise<string | undefined> {
  return resolveSharedConfigPathFrom(path, requireConfigFiles(fileSystem), repoRoot, path.join(repoRoot, '.mcp.json'));
}

/** Empty and absent allowlists both mean "keep everything". */
function isAllowed(name: string, allowed: string[] | undefined): boolean {
  return !allowed || allowed.length === 0 || allowed.includes(name);
}

function stagedPath(path: Path.Path, filePath: string, contents: string, stagingDirectory: string): string {
  // The filtered bytes are part of the identity because two live sessions can
  // select different domains. Sharing a path would let the later one rewrite the
  // configuration underneath the first one's deferred startup.
  const digest = sha256(`${filePath}\0${contents}`).slice(0, 16);
  const extension = isYamlPath(path, filePath) ? '.yaml' : '.json';
  return path.join(stagingDirectory, `mcp-${digest}${extension}`);
}

function serializeConfig(path: Path.Path, filePath: string, config: JsonObject): string {
  return isYamlPath(path, filePath) ? stringifyYaml(config) : `${JSON.stringify(config, null, 2)}\n`;
}

async function layerCacheKey(
  fs: McpConfigFiles,
  filePath: string,
  format: McpConfigSource['format'],
  originalContents: string,
  effectiveContents: string,
  sourceIdentity?: string,
): Promise<string> {
  return sha256(
    [format, await fs.realpath(filePath), sourceIdentity ?? 'unprojected', originalContents, effectiveContents].join(
      '\0',
    ),
  );
}

/**
 * Rewrites one config layer with disallowed servers removed.
 *
 * Proxy wrapper entries are stripped from `.mcp.json` layers because Po reaches
 * their upstream config directly. Entries are removed rather than marked disabled,
 * so a filtered stdio server is never spawned at all. With `vaultFallback`, a plugin
 * layer's unset `${VAR}` secrets become Vault references in the staged copy.
 */
async function filterLayer(
  path: Path.Path,
  fileSystem: FileSystem,
  fs: McpConfigFiles,
  filePath: string,
  allowed: string[] | undefined,
  stagingDirectory: string,
  options: {
    stripProxyWrappers: boolean;
    sourceIdentity?: string;
    vaultFallback?: Readonly<Record<string, string | undefined>>;
  },
): Promise<FilteredLayer | undefined> {
  const document = await readConfigDocument(path, fs, filePath);
  if (!document) return undefined;
  const { config, contents: originalContents } = document;
  const servers = serverDefinitions(config);
  const kept: Record<string, unknown> = {};
  const dropped: string[] = [];

  let rewritten = false;
  for (const [name, definition] of Object.entries(servers)) {
    const shouldDrop = (options.stripProxyWrappers && isProxyWrapper(name)) || !isAllowed(name, allowed);
    if (shouldDrop) {
      dropped.push(name);
      continue;
    }
    const fallback = options.vaultFallback ? withVaultFallback(definition, options.vaultFallback) : undefined;
    if (fallback?.changed) rewritten = true;
    kept[name] = fallback ? fallback.definition : definition;
  }

  const keptNames = Object.entries(kept)
    .filter(([, definition]) => isEnabledDefinition(definition))
    .map(([name]) => name);
  if (dropped.length === 0 && !rewritten) {
    return {
      source: {
        path: filePath,
        format: 'claude',
        cacheKey: await layerCacheKey(
          fs,
          filePath,
          'claude',
          originalContents,
          originalContents,
          options.sourceIdentity,
        ),
      },
      original: servers,
      kept: keptNames,
      dropped,
    };
  }

  const contents = serializeConfig(path, filePath, { ...config, mcpServers: kept });
  const target = stagedPath(path, filePath, contents, stagingDirectory);
  await stageConfig(fileSystem, stagingDirectory, target, contents);
  return {
    source: {
      path: target,
      format: 'claude',
      cacheKey: await layerCacheKey(fs, filePath, 'claude', originalContents, contents, options.sourceIdentity),
    },
    original: servers,
    kept: keptNames,
    dropped,
  };
}

async function digestMatches(fs: McpConfigFiles, source: PoMcpNativeProjectionSource): Promise<boolean> {
  try {
    const digest = sha256(await fs.readFile(source.configPath));
    return digest === source.contentDigest;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return false;
  }
}

function emptyGroups(diagnostics: string[] = []): McpConfigGroups {
  return {
    shared: { configSources: [], serverNames: [] },
    sessionLocal: { configSources: [], serverNames: [] },
    droppedServers: [],
    diagnostics,
    serverScopes: {},
  };
}

/**
 * Resolves every config layer for this session and applies its domain allowlist.
 *
 * All returned layers go into one embedded `@agimon-ai/po-mcp-proxy` client container.
 * The package is used as a library only: its wrapper MCP never becomes a Po MCP
 * server, so status, enable/disable, resources, and OAuth stay attached to each
 * actual downstream server.
 */
export async function buildMcpConfigGroups(
  input: McpConfigGroupsInput,
  path: Path.Path,
  fileSystem?: FileSystem,
): Promise<
  McpConfigGroups & {
    /** Internal only. Paths and revisions must not be forwarded as browser ownership claims. */
    serverOrigins?: Record<string, McpServerOrigin>;
  }
> {
  if (input.enabled === false) return emptyGroups();
  if (input.sources?.length === 0) return { ...emptyGroups(), serverScopes: {}, serverOrigins: {} };
  if (!fileSystem) throw new Error('MCP configuration access requires the host filesystem.');

  const fs = createConfigFiles(fileSystem);
  const projectedSources = input.sources;
  const repositoryScope = await repositoryMcpScope(input.repoRoot, path, fs);
  const legacyLayers = projectedSources
    ? []
    : [
        { path: path.join(input.repoRoot, '.mcp.json'), scope: repositoryScope },
        ...(input.pluginConfigPaths ?? []).map((candidate) => {
          const resolved = path.resolve(input.repoRoot, candidate);
          return { path: resolved, scope: pluginPathMcpScope(resolved) };
        }),
      ];
  // Walked in container order, sessionLocal then shared, so the layer that wins a name owns its credential.
  const serverScopes: Record<string, string> = {};
  const serverOrigins: Record<string, McpServerOrigin> = {};
  const claim = async (
    names: readonly string[],
    scope: string,
    owner: McpServerOrigin['owner'],
    filePath: string,
    sourceId?: string,
    original?: FilteredLayer['original'],
    authDefinitions = original,
  ) => {
    const definitions = original ?? serverDefinitions(await readConfigObject(path, fs, filePath));
    for (const name of names) {
      serverScopes[name] = scope;
      serverOrigins[name] = {
        oauthEligible: await oauthEligible((authDefinitions ?? definitions)[name], input.environment),
        owner,
        path: filePath,
        revision: sha256(JSON.stringify(definitions[name]) ?? 'undefined'),
        ...(sourceId === undefined ? {} : { sourceId }),
      };
    }
  };

  const configSources: McpConfigSource[] = [];
  const serverNames: string[] = [];
  const droppedServers: string[] = [];
  const diagnostics: string[] = [];
  let repositoryDefinitions: FilteredLayer['original'] | undefined;
  for (const layer of legacyLayers) {
    const isPlugin = layer.path !== path.join(input.repoRoot, '.mcp.json');
    const filtered = await filterLayer(
      path,
      fileSystem,
      fs,
      layer.path,
      input.allowlist?.servers,
      input.stagingDirectory,
      {
        stripProxyWrappers: true,
        ...(isPlugin && input.environment ? { vaultFallback: input.environment } : {}),
      },
    );
    if (!filtered) continue;
    if (!isPlugin) repositoryDefinitions = filtered.original;
    configSources.push(filtered.source);
    serverNames.push(...filtered.kept);
    await claim(
      filtered.kept,
      layer.scope,
      layer.path === path.join(input.repoRoot, '.mcp.json') ? 'repository' : 'plugin',
      layer.path,
      undefined,
      filtered.original,
    );
    droppedServers.push(...filtered.dropped);
  }

  for (const source of projectedSources ?? []) {
    if (source.format === 'agent-plugin-v1') {
      const normalized = await normalizeAgentPluginMcpSourceAsync(
        fileSystem,
        source,
        {
          stagingDirectory: input.stagingDirectory,
          allowedServers: input.allowlist?.servers,
          path,
        },
        BACKGROUND_CONTEXT,
      );
      if (normalized.configSource) configSources.push(normalized.configSource);
      serverNames.push(...normalized.serverNames);
      await claim(
        normalized.serverNames,
        await projectedSourceMcpScope(source, input.repoRoot, path, fs),
        'plugin',
        normalized.configSource?.path ?? source.configPath,
        source.sourceId,
        undefined,
        normalized.claudeConfig.mcpServers,
      );
      droppedServers.push(...normalized.droppedServers);
      diagnostics.push(...normalized.diagnostics);
      continue;
    }

    if (!(await digestMatches(fs, source))) {
      diagnostics.push(
        `Native MCP source "${source.sourceId}" was disabled: the file is missing or its content digest changed.`,
      );
      continue;
    }
    const isPlugin = source.owner !== 'user' && source.owner !== 'repository';
    const filtered = await filterLayer(
      path,
      fileSystem,
      fs,
      source.configPath,
      input.allowlist?.servers,
      input.stagingDirectory,
      {
        stripProxyWrappers: true,
        sourceIdentity: `${source.sourceId}:${source.contentDigest}`,
        ...(isPlugin && input.environment ? { vaultFallback: input.environment } : {}),
      },
    );
    if (!filtered) {
      diagnostics.push(`Native MCP source "${source.sourceId}" was disabled: the config could not be parsed.`);
      continue;
    }
    configSources.push(filtered.source);
    serverNames.push(...filtered.kept);
    await claim(
      filtered.kept,
      await projectedSourceMcpScope(source, input.repoRoot, path, fs),
      source.owner === 'user' ? 'user' : source.owner === 'repository' ? 'repository' : 'plugin',
      source.configPath,
      source.sourceId,
      filtered.original,
    );
    droppedServers.push(...filtered.dropped);
  }

  const repositorySource = projectedSources?.find(
    (source): source is PoMcpNativeProjectionSource => source.format === 'native' && source.owner === 'repository',
  );
  const upstreamPath = projectedSources
    ? repositorySource && (await digestMatches(fs, repositorySource))
      ? await resolveSharedConfigPathFrom(path, fs, input.repoRoot, repositorySource.configPath)
      : undefined
    : await resolveSharedConfigPathFrom(
        path,
        fs,
        input.repoRoot,
        path.join(input.repoRoot, '.mcp.json'),
        repositoryDefinitions,
      );
  const upstream = upstreamPath
    ? await filterLayer(path, fileSystem, fs, upstreamPath, input.allowlist?.proxy, input.stagingDirectory, {
        stripProxyWrappers: true,
      })
    : undefined;
  if (upstream) {
    droppedServers.push(...upstream.dropped);
    // The repository's mcp-config.yaml belongs to the repository layer.
    await claim(upstream.kept, repositoryScope, 'upstream', upstreamPath!, undefined, upstream.original);
  }

  return {
    shared: {
      configSources: upstream ? [upstream.source] : [],
      serverNames: upstream ? upstream.kept : [],
    },
    // A later layer overriding an earlier one contributes the same name twice.
    sessionLocal: {
      configSources,
      serverNames: [...new Set(serverNames)],
    },
    droppedServers: [...new Set(droppedServers)],
    diagnostics,
    serverScopes,
    serverOrigins,
  };
}
