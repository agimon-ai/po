import {
  type PoMcpSessionAllowlist,
  type PoMcpSessionConfig,
  poMcpSessionEnvironment,
} from '@agimon-ai/po-core/mcpSession';

export interface McpSessionEnvironmentInput {
  readonly repoRoot: string;
  readonly stagingDirectory: string;
  readonly generatedConfigPath?: string;
  readonly pluginConfigPaths?: readonly string[];
  readonly allowlist?: PoMcpSessionAllowlist;
}

/** Projects the complete domain-selected MCP picture into the Pi session environment. */
export function mcpSessionEnvironment(input: McpSessionEnvironmentInput): Record<string, string> {
  const configuration: PoMcpSessionConfig = {
    repoRoot: input.repoRoot,
    stagingDirectory: input.stagingDirectory,
    ...(input.generatedConfigPath ? { generatedConfigPath: input.generatedConfigPath } : {}),
    ...(input.pluginConfigPaths?.length ? { pluginConfigPaths: [...input.pluginConfigPaths] } : {}),
    ...(input.allowlist ? { allowlist: structuredClone(input.allowlist) } : {}),
  };
  return poMcpSessionEnvironment(configuration);
}
