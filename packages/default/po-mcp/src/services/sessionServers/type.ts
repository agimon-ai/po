import type { McpApiKeyAuth, McpServerConfig, TokenStore } from '@agimon-ai/po-mcp-proxy';

export interface SessionServerEntry {
  config: McpServerConfig;
  tokenStore: TokenStore;
  localOnly?: true;
  /** Kept out of proxy configuration, caches, and public snapshots. */
  apiKey?: { auth: McpApiKeyAuth; value: string };
}

export interface SessionServerResult {
  name: string;
  status: string;
  tools: string[];
}
