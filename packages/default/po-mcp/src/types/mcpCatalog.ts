import type { McpServerSnapshot, McpStatusSnapshot } from '@agimon-ai/po-core/mcpStatus';
import type { Tool } from '@modelcontextprotocol/server';

export interface McpCatalogToolInput {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Tool['annotations'];
  outputSchema?: Tool['outputSchema'];
  _meta?: Record<string, unknown>;
}

export interface McpCatalogStateChange {
  oauthEligible?: boolean;
  oauthAuthorized?: boolean;
  serverName: string;
  state: McpServerSnapshot['state'];
  error?: string;
}

export type McpCatalogState = McpServerSnapshot['state'];
export type McpCatalogSnapshot = McpStatusSnapshot;
