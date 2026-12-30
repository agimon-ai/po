import type { PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import type { PoMcpConnection, PoMcpConnectionsService } from '@agimon-ai/po-session/mcpOutbound';
import type { McpVault } from '@agimon-ai/po-vault';
import type { CallToolResult, Tool } from '@modelcontextprotocol/server';

import type { McpRunner } from '../mcpRunner';
import type { PoMcpRemoteServersService } from '../remoteMcp/type';

export interface PrivateMcpInvocation {
  id: string;
  connection: PoMcpConnection;
  owner: string;
  toolCallId: string;
  toolName: string;
  source: Tool;
  args: Record<string, unknown>;
  appTools: readonly string[];
}

export interface McpConnectionsOptions {
  logger?: { warn(message: string): void };
  selection?: Pick<import('../mcpSession/selection').McpSelection, 'capture' | 'subscribe'>;
  vault(): McpVault | undefined;
  /** Undefined refuses connections, including when the edge gate is withdrawn. Never calls load. */
  policy(): Pick<PoMcpRemoteServersService, 'blockedHosts' | 'fetch'> | undefined;
  invocation?: McpRunner;
}

export interface McpConnectionsService extends PoMcpConnectionsService {
  appResult(result: PoHeadlessToolResult): CallToolResult | undefined;
  invocation(id: string): PrivateMcpInvocation | undefined;
  isLive(connection: PoMcpConnection): boolean;
  onChange(listener: () => void): () => void;
  dispose(): Promise<void>;
}
