import type { PoMcpProjection } from '@agimon-ai/po-core/mcpProjection';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { Path } from 'effect';

import type { McpSessionConfig } from '../../types/mcpConfig';
import { type McpConfigFiles, requireConfigFiles } from '../nodeHost';

type ProjectionSource = PoMcpProjection['sources'][number];

/** One native config file as it is on disk now, or nothing when it does not exist. */
async function readNativeSource(
  fs: McpConfigFiles,
  configPath: string,
  owner: 'user' | 'repository',
  sourceId = owner === 'user' ? 'user:mcp.json' : 'repository:.mcp.json',
): Promise<ProjectionSource | undefined> {
  try {
    const content = await fs.readFile(configPath);
    return {
      sourceId,
      owner,
      format: 'native',
      configPath,
      contentDigest: sha256(content),
    };
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Uses the selected plugin sources from the projection and the exact session
 * directory for repository MCP. A disabled projection never discovers sources.
 *
 * `live` re-reads the repository and user files as they are now instead of as
 * they were staged, for a settings view that has to show a server added since
 * the last sync. The user layer comes first so every other layer overrides it.
 */
export async function mcpSessionConfigFromProjection(
  projection: PoMcpProjection,
  cwd = projection.repoRoot,
  live: { userConfigPath?: string } | undefined,
  path: Path.Path,
  fileSystem?: FileSystem | McpConfigFiles,
): Promise<McpSessionConfig> {
  let sources = projection.sources;
  if (projection.enabled && (cwd !== projection.repoRoot || live)) {
    const fs = requireConfigFiles(fileSystem);
    // In the synced checkout the recorded file is authoritative; another directory has only its own .mcp.json.
    const recorded =
      cwd === projection.repoRoot ? projection.sources.find((source) => source.owner === 'repository') : undefined;
    const repositorySource = recorded
      ? await readNativeSource(fs, recorded.configPath, 'repository', recorded.sourceId)
      : await readNativeSource(fs, path.join(cwd, '.mcp.json'), 'repository');
    const userSource = live
      ? live.userConfigPath
        ? await readNativeSource(fs, live.userConfigPath, 'user')
        : undefined
      : projection.sources.find((source) => source.owner === 'user');
    sources = [
      ...(userSource ? [userSource] : []),
      ...projection.sources.filter((source) => source.owner !== 'repository' && source.owner !== 'user'),
      ...(repositorySource ? [repositorySource] : []),
    ];
  }
  return {
    enabled: projection.enabled,
    repoRoot: cwd,
    stagingDirectory: projection.stagingDirectory,
    ...(cwd === projection.repoRoot && projection.generatedConfigPath
      ? { generatedConfigPath: projection.generatedConfigPath }
      : {}),
    sources,
    ...(projection.allowlist
      ? {
          allowlist: {
            ...(projection.allowlist.servers ? { servers: [...projection.allowlist.servers] } : {}),
            ...(projection.allowlist.proxy ? { proxy: [...projection.allowlist.proxy] } : {}),
          },
        }
      : {}),
  };
}
