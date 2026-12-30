import {
  PO_MCP_SESSION_ENV_VAR,
  parsePoMcpSessionConfig,
  poMcpSessionEnvironment,
  type PoMcpSessionConfig,
} from '@agimon-ai/po-core/mcpSession';

import type { McpAllowlist, McpSessionConfig } from '../../types/mcpConfig';

/** The host-supplied session document from the environment, without any fallback policy. */
export function sessionConfigFromEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): PoMcpSessionConfig | undefined {
  const value = environment[PO_MCP_SESSION_ENV_VAR];
  return value === undefined ? undefined : parsePoMcpSessionConfig(value);
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
  return strings.length > 0 ? strings : undefined;
}

function readAllowlist(value: unknown): McpAllowlist | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { servers, proxy } = value as { servers?: unknown; proxy?: unknown };
  const allowlist: McpAllowlist = {};
  const allowedServers = asStringArray(servers);
  const allowedProxy = asStringArray(proxy);
  if (allowedServers) allowlist.servers = allowedServers;
  if (allowedProxy) allowlist.proxy = allowedProxy;
  return allowlist.servers || allowlist.proxy ? allowlist : undefined;
}

/**
 * Resolves what this session should connect to.
 *
 * Every field falls back to a working default so the extension is usable outside
 * po: a bare Pi session in a repository still gets that repository's
 * `.mcp.json` with no allowlist. A malformed value is treated as absent rather
 * than fatal, because losing MCP is better than losing the session.
 */
export function readSessionConfig(
  env: Readonly<Record<string, string | undefined>>,
  defaultRepoRoot: string,
  defaultStagingDirectory: string,
): McpSessionConfig {
  const fallback: McpSessionConfig = {
    repoRoot: defaultRepoRoot,
    stagingDirectory: defaultStagingDirectory,
  };

  const strict = sessionConfigFromEnvironment(env);
  if (strict) {
    const { allowlist, pluginConfigPaths, ...required } = strict;
    const strictAllowlist = readAllowlist(allowlist);
    return {
      ...required,
      ...(pluginConfigPaths?.length ? { pluginConfigPaths: [...pluginConfigPaths] } : {}),
      ...(strictAllowlist ? { allowlist: strictAllowlist } : {}),
    };
  }

  const raw = env[PO_MCP_SESSION_ENV_VAR];
  if (!raw) return fallback;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fallback;
  }
  if (typeof parsed !== 'object' || parsed === null) return fallback;

  const { repoRoot, generatedConfigPath, pluginConfigPaths, allowlist, stagingDirectory } = parsed as Record<
    string,
    unknown
  >;
  const resolvedRoot = typeof repoRoot === 'string' && repoRoot ? repoRoot : fallback.repoRoot;
  const generatedConfig =
    typeof generatedConfigPath === 'string' && generatedConfigPath ? generatedConfigPath : undefined;
  const plugins = asStringArray(pluginConfigPaths);
  const resolvedAllowlist = readAllowlist(allowlist);
  const staging =
    typeof stagingDirectory === 'string' && stagingDirectory ? stagingDirectory : fallback.stagingDirectory;

  return {
    repoRoot: resolvedRoot,
    stagingDirectory: staging,
    ...(generatedConfig ? { generatedConfigPath: generatedConfig } : {}),
    ...(plugins ? { pluginConfigPaths: plugins } : {}),
    ...(resolvedAllowlist ? { allowlist: resolvedAllowlist } : {}),
  };
}

/** Serializes the configuration for the Pi child process po launches. */
export function sessionConfigEnvironment(config: McpSessionConfig): Record<string, string> {
  return poMcpSessionEnvironment(config);
}
