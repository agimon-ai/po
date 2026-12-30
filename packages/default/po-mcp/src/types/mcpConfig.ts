import type { PoMcpProjectionSource } from '@agimon-ai/po-core/mcpProjection';
import type { PoMcpSessionAllowlist, PoMcpSessionConfig } from '@agimon-ai/po-core/mcpSession';
import type { ConfigMergeStrategy, ConfigSourceFormat } from '@agimon-ai/po-mcp-proxy';

/** Domain policy. An absent or empty list means "keep everything". */
export type McpAllowlist = PoMcpSessionAllowlist;

export interface McpConfigGroupsInput {
  /** Explicit false is the fail-closed Po projection. */
  enabled?: boolean;
  repoRoot: string;
  /** Merged config emitted for external clients; retained in the complete session projection. */
  generatedConfigPath?: string;
  /** Absolute paths to the `.mcp.json` of each plugin selected for this session. */
  pluginConfigPaths?: string[];
  /** Authoritative, content-addressed layers supplied by the Po session projection. */
  sources?: readonly PoMcpProjectionSource[];
  allowlist?: McpAllowlist;
  /** Where filtered copies land. Written whenever policy or wrapper removal changes a layer. */
  stagingDirectory: string;
  /**
   * The session's admitted environment. When set, a plugin server's `${VAR}` header or env value
   * that it leaves unset is read from Vault instead. Absent keeps every value as written.
   */
  environment?: Readonly<Record<string, string | undefined>>;
}

/** A typed mcp-proxy layer. Po always supplies the format explicitly. */
export interface McpConfigSource {
  path: string;
  format: ConfigSourceFormat;
  optional?: boolean;
  mergeStrategy?: ConfigMergeStrategy;
  /** Stable semantic identity used for the definitions cache; never derived from a per-run staging path. */
  cacheKey: string;
}

/** Worktree-level upstreams that Po connects directly in process. */
export interface SharedConfigGroup {
  configSources: McpConfigSource[];
  /** Enabled servers declared by these layers, after filtering. */
  serverNames: string[];
}

/** Plugin and repository servers that Po connects directly in process. */
export interface SessionConfigGroup {
  configSources: McpConfigSource[];
  /** Enabled servers declared by these layers, after filtering. */
  serverNames: string[];
}

/** Which layer won a server name. Internal only: paths never reach the browser. */
export interface McpServerOrigin {
  oauthEligible?: boolean;
  owner: 'user' | 'repository' | 'plugin' | 'upstream';
  path: string;
  revision: string;
  /** The projected source that supplied it, when it came from one. */
  sourceId?: string;
}

export interface McpConfigGroups {
  shared: SharedConfigGroup;
  sessionLocal: SessionConfigGroup;
  /** Servers removed before the embedded MCP client saw them, for diagnostics. */
  droppedServers: string[];
  /** Invalid portable sources and isolated invalid server entries. */
  diagnostics: string[];
  /** The credential scope of each configured server, from the layer that wins its name. */
  serverScopes: Record<string, string>;
}

export type McpSessionConfig = PoMcpSessionConfig;
