import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import type { PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

export const TEAM_MCP_TOOLS_SERVICE = 'po/team-mcp-tools';

export interface McpToolCatalog {
  get(name: string): PoHeadlessTool | undefined;
}

/** The Team tools a remote MCP surface rebinds by name, read through `services.get(TEAM_MCP_TOOLS_SERVICE)`. */
export const TEAM_MCP_TOOLS_CONTRACT = defineServiceContract<McpToolCatalog>()('po/team-mcp-tools', {
  scope: 'session',
  description: 'The session Team tools (intercom, subagent) a remote MCP surface rebinds by name.',
});

export function createMcpToolCatalog(tools: readonly PoHeadlessTool[]): McpToolCatalog {
  return { get: (name) => tools.find((tool) => tool.name === name) };
}

export function bindMcpTool(context: PoMcpPluginContext, name: string): PoHeadlessTool {
  const tool = context.services.get<McpToolCatalog>(TEAM_MCP_TOOLS_SERVICE)?.get(name);
  if (!tool) throw new Error(`Team tool is unavailable: ${name}`);
  return {
    ...tool,
    execute(toolCallId, parameters, signal, onUpdate) {
      const executionSignal = AbortSignal.any([context.signal, signal ?? context.signal]);
      return tool.execute(toolCallId, parameters, executionSignal, onUpdate, context.execution);
    },
  };
}
