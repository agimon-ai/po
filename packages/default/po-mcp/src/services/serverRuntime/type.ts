import type { PoHostRuntimeService } from '@agimon-ai/po-contract';

import type { McpHostSettings } from '../mcpHostSettings/type';

/** The Po-wide MCP settings a session reads, and where its environment keeps them. */
export interface McpRuntimeHostSettings {
  readonly pool?: import('@agimon-ai/po-mcp-proxy').McpHttpPool;
  readonly proxyHost?: import('@agimon-ai/po-mcp-proxy').ProxyHostService;
  readonly hostRuntime?: () => PoHostRuntimeService | undefined;
  readonly settings: McpHostSettings;
  /** The settings file for this session's environment, or undefined when Po's home cannot be found. */
  filePath(environment: Readonly<Record<string, string | undefined>>): string | undefined;
}
