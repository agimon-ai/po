import type { PoSkillRelation } from '@agimon-ai/po-core/headless';
import type { PoMcpProjection, PoMcpProjectionSource } from '@agimon-ai/po-core/mcpProjection';
import type { Path } from 'effect';

/** A JSON document the harness owns on disk, before it is given a shape. */
export type JsonObject = Record<string, unknown>;

/** A skill or agent that has been located and named, but not yet staged. */
export interface NamedResource {
  name: string;
  path: string;
  description?: string;
  digest?: string;
  relations?: readonly PoSkillRelation[];
  /** Literal targets, resolved only against descriptors from admitted roots. */
  skillLinks?: readonly string[];
  diagnostics?: readonly string[];
}

export interface HarnessResourceOptions {
  path: Path.Path;
  agents: boolean;
  /** Skip agent discovery/counting when not staging agents. Defaults to true. */
  discoverAgents?: boolean;
  mcp: boolean;
  temporaryDirectory?: string;
  /** Admitted home for plugin MCP staging when pluginDataRoot is absent. */
  homeDirectory?: string;
  /** Persistent metadata cache; defaults to the home-scoped worktree cache. */
  skillCacheDirectory?: string;
  /** Host-admitted environment, read for PO_HOME when skillCacheDirectory is absent. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Domain MCP allowlist. Omit to keep every configured server. */
  mcpAllowlist?: { servers?: string[]; proxy?: string[] };
  /** Include .claude/skills as fallbacks after selected plugin skills. Defaults to true. */
  sharedSkills?: boolean;
  /** Persistent root for Agent Plugin data; defaults to the user's Po config directory. */
  pluginDataRoot?: string;
  /** The person's own MCP config (`<po home>/mcp.json`). Omit to load no user layer. */
  userMcpConfigPath?: string;
}

export interface McpResourceOptions {
  path: Path.Path;
  enabled: boolean;
  temporaryDirectory: string;
  /** Domain MCP allowlist. Omit to keep every configured server. */
  mcpAllowlist?: { servers?: string[]; proxy?: string[] };
  /** Persistent root for Agent Plugin data; defaults to the user's Po config directory. */
  pluginDataRoot?: string;
  /** Home directory used when `pluginDataRoot` is omitted. */
  homeDirectory?: string;
  /** The person's own MCP config (`<po home>/mcp.json`). Omit to load no user layer. */
  userMcpConfigPath?: string;
}

export interface StagedMcpResources {
  mcpConfigPath?: string;
  mcpProjection: PoMcpProjection;
  pluginMcpSources: PoMcpProjectionSource[];
  pluginMcpConfigPaths: string[];
}

export interface HarnessResources {
  temporaryDirectory: string;
  /** Exact SKILL.md paths compiled from the selected discovery roots. */
  skillDirectories: string[];
  /** Number of discovered SKILL.md files, which is what reaches the model. */
  skillCount: number;
  agentCount: number;
  agentDirectories: string[];
  mcpConfigPath?: string;
  /** Immutable source snapshot published through the replacement session's Effect registry. */
  mcpProjection: PoMcpProjection;
  /** Ordered plugin descriptors retained for focused resource diagnostics. */
  pluginMcpSources: PoMcpProjectionSource[];
  /** Legacy path-only view of the selected plugin MCP sources, in precedence order. */
  pluginMcpConfigPaths: string[];
  cleanup(): Promise<void>;
}
