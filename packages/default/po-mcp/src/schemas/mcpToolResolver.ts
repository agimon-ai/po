import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

/** Session-scoped resolver for MCP selectors confirmed by the loaded MCP provider. */
export const PO_MCP_TOOL_RESOLVER_SERVICE = 'po/mcp-tool-resolver';

export interface PoMcpResolvedToolSelection {
  /** Exact tool name registered with Pi. */
  readonly name: string;
  /** Canonical `server/tool` selector represented by this result. */
  readonly selector: string;
}

export interface PoMcpToolResolverService {
  /** Fences consumers against a replaced MCP session. */
  readonly generation: string;
  resolve(selectors: readonly string[]): readonly PoMcpResolvedToolSelection[];
}

export const PO_MCP_TOOL_RESOLVER_CONTRACT = defineServiceContract<PoMcpToolResolverService>()(
  PO_MCP_TOOL_RESOLVER_SERVICE,
  {
    scope: 'session',
    description: 'Resolve MCP tool names to the session tools that call them.',
  },
);
