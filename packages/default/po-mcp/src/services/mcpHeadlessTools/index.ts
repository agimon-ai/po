import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import type { PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import { UnavailableMcpToolParameters } from '../../schemas/mcpHeadlessTool';

export const MCP_HEADLESS_TOOLS_SERVICE = 'po/mcp-headless-tools';

export interface McpHeadlessToolCatalog {
  get(name: string): PoHeadlessTool | undefined;
}

/** The root-owned headless tools the MCP facet binds by name, so the facet never builds a second runtime. */
export const MCP_HEADLESS_TOOLS_CONTRACT = defineServiceContract<McpHeadlessToolCatalog>()('po/mcp-headless-tools', {
  scope: 'session',
  description: 'Root-owned MCP headless tools (mcp_use, share_file, save_file) looked up by name by the MCP facet.',
});

export function createMcpHeadlessToolCatalog(tools: readonly PoHeadlessTool[]): McpHeadlessToolCatalog {
  return { get: (name) => tools.find((tool) => tool.name === name) };
}

/**
 * A tool that explains it is unavailable, so a session whose MCP package failed to load still
 * wakes, without MCP, instead of failing as a whole with an opaque server error.
 */
function unavailableTool(name: string): PoHeadlessTool {
  return {
    name,
    description: 'Unavailable in this session: Po could not load its MCP package.',
    parameters: UnavailableMcpToolParameters,
    execute() {
      return Promise.reject(
        new Error(`MCP tool is unavailable: ${name}. Po could not load its MCP package; restart Po to retry.`),
      );
    },
  };
}

export function bindMcpHeadlessTool(context: PoMcpPluginContext, name: string): PoHeadlessTool {
  const tool = context.services.get<McpHeadlessToolCatalog>(MCP_HEADLESS_TOOLS_SERVICE)?.get(name);
  if (!tool) return unavailableTool(name);
  return {
    ...tool,
    execute(toolCallId, parameters, signal, onUpdate) {
      const executionSignal = AbortSignal.any([context.signal, signal ?? context.signal]);
      return tool.execute(toolCallId, parameters, executionSignal, onUpdate, context.execution);
    },
  };
}
