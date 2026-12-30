import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import type { PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import { COMPUTER_USE_MODE_ID } from '../../types/computerUseApi';

export const COMPUTER_USE_MCP_TOOLS_SERVICE = 'po/computer-use-mcp-tools';

const MODE_LABEL = 'Computer Use';

export interface McpToolCatalog {
  get(name: string): PoHeadlessTool | undefined;
  names(): readonly string[];
}

/** The session's computer-use tools a remote MCP client binds through `bindMcpTool`. */
export const COMPUTER_USE_MCP_TOOLS_CONTRACT = defineServiceContract<McpToolCatalog>()(COMPUTER_USE_MCP_TOOLS_SERVICE, {
  scope: 'session',
  description: 'List the session computer-use tools (state, action, exec) for remote MCP clients.',
});

export function createMcpToolCatalog(tools: readonly PoHeadlessTool[]): McpToolCatalog {
  return {
    get: (name) => tools.find((tool) => tool.name === name),
    names: () => tools.map((tool) => tool.name),
  };
}

export function bindMcpTool(context: PoMcpPluginContext, name: string): PoHeadlessTool | undefined {
  const catalog = context.services.get<McpToolCatalog>(COMPUTER_USE_MCP_TOOLS_SERVICE);
  const tool = catalog?.get(name);
  if (!tool || !catalog) return undefined;
  return {
    ...tool,
    execute(toolCallId, parameters, signal, onUpdate) {
      const activeModes = context.selection.read().state?.['mode'] ?? [];
      if (!activeModes.includes(COMPUTER_USE_MODE_ID)) {
        const inactiveTools = [...catalog.names()].sort().join(', ');
        throw new Error(`${MODE_LABEL} mode is inactive. Inactive ${MODE_LABEL} tools: ${inactiveTools}.`);
      }
      const executionSignal = AbortSignal.any([context.signal, signal ?? context.signal]);
      return tool.execute(toolCallId, parameters, executionSignal, onUpdate, context.execution);
    },
  };
}
