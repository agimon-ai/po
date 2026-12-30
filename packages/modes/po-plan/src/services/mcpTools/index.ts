import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import type { PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import { remoteWritePlanParameters } from '../../schemas/mcpTools';

export const PLAN_MCP_TOOLS_SERVICE = 'po/plan-mcp-tools';

const MODE_ID = 'plan';
const MODE_LABEL = 'Plan';

export interface McpToolCatalog {
  get(name: string): PoHeadlessTool | undefined;
  names(): readonly string[];
}

/** The session's plan tools, bound by the session root so the MCP facet can wrap them for remote callers. */
export const PLAN_MCP_TOOLS_CONTRACT = defineServiceContract<McpToolCatalog>()(PLAN_MCP_TOOLS_SERVICE, {
  scope: 'session',
  description: 'The plan tools of this session, read by the MCP facet to expose gated remote versions.',
});

export function createMcpToolCatalog(tools: readonly PoHeadlessTool[]): McpToolCatalog {
  return {
    get: (name) => tools.find((tool) => tool.name === name),
    names: () => tools.map((tool) => tool.name),
  };
}

export function bindMcpTool(context: PoMcpPluginContext, name: string): PoHeadlessTool {
  const catalog = context.services.get<McpToolCatalog>(PLAN_MCP_TOOLS_SERVICE);
  const tool = catalog?.get(name);
  if (!tool || !catalog) throw new Error(`Plan tool is unavailable: ${name}`);
  if (name === 'complete_plan') {
    return {
      // web-plugin-tool-renderers: ignore name -- MCP-facet proxy of an already rendered plan tool; never shown in Po.
      name,
      description:
        'Hand off implementation review to the bound session in Po. This tool cannot request or grant approval remotely.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      mainAgentOnly: true,
      async execute() {
        return {
          content: [
            {
              type: 'text',
              text: 'Open this session in Po and ask Po to review the saved plan. Nothing was approved or started.',
            },
          ],
        };
      },
    };
  }
  const writesPlan = name === 'write_plan';
  return {
    ...tool,
    ...(writesPlan
      ? {
          description:
            'Save the supplied Markdown plan in the bound session. Requires active Plan mode. Saving does not approve implementation.',
          parameters: remoteWritePlanParameters,
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        }
      : {}),
    execute(toolCallId, parameters, signal, onUpdate) {
      const activeModes = context.selection.read().state?.['mode'] ?? [];
      if (!activeModes.includes(MODE_ID)) {
        const inactiveTools = [...catalog.names()].sort().join(', ');
        throw new Error(`${MODE_LABEL} mode is inactive. Inactive ${MODE_LABEL} tools: ${inactiveTools}.`);
      }
      if (
        writesPlan &&
        (typeof parameters !== 'object' ||
          parameters === null ||
          !('markdown' in parameters) ||
          typeof parameters.markdown !== 'string' ||
          !parameters.markdown.trim())
      ) {
        throw new Error(
          'Supply the complete visible plan in the markdown argument. Remote calls cannot read the ChatGPT transcript.',
        );
      }
      const executionSignal = AbortSignal.any([context.signal, signal ?? context.signal]);
      return tool.execute(toolCallId, parameters, executionSignal, onUpdate, context.execution);
    },
  };
}
