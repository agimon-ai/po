/**
 * MCP Server Setup
 *
 * DESIGN PATTERNS:
 * - Factory pattern for server creation
 * - Tool registration pattern
 *
 * CODING STANDARDS:
 * - Register all tools, resources, and prompts here
 * - Keep server setup modular and extensible
 * - Import tools from ../tools/ and register them in the handlers
 */

import type { ListToolsResult } from '@modelcontextprotocol/server';
import { Server } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { createContainer, type StyleSystemContainer } from '../container';
import { STYLE_SYSTEM_TYPES } from '../container/types';
import { STYLE_SYSTEM_SERVER_NAME, STYLE_SYSTEM_VERSION } from '../metadata';
// Import Tool classes
import {
  GetComponentVisualTool,
  GetCSSClassesTool,
  ListAppComponentsTool,
  ListSharedComponentsTool,
  ListThemesTool,
} from '../tools';
import type { ToolDefinition } from '../types';

const TOOL_CAPABILITIES_META_KEY = 'agiflowai/capabilities';

function withCapabilities(definition: ToolDefinition, capabilities: string[]): ToolDefinition {
  return {
    ...definition,
    _meta: {
      ...definition._meta,
      [TOOL_CAPABILITIES_META_KEY]: capabilities,
    },
  };
}

export function createServer(containerOrThemePath?: StyleSystemContainer | string): Server {
  // Support backward compatibility: accept Container or legacy themePath string
  let container: StyleSystemContainer;
  if (!containerOrThemePath || typeof containerOrThemePath === 'string') {
    container = createContainer({ defaultThemePath: containerOrThemePath });
  } else {
    container = containerOrThemePath;
  }

  const server = new Server(
    {
      name: STYLE_SYSTEM_SERVER_NAME,
      version: STYLE_SYSTEM_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
      instructions:
        'Use this MCP when you work on the frontend or design. You can use this to list supported themes, get the correct tailwind classes supported by the repo, list design system components, and get visual + detailed implementation of components.',
    },
  );

  // Resolve tools from IoC container
  const listThemesTool = container.get<ListThemesTool>(STYLE_SYSTEM_TYPES.ListThemesTool);
  const getCSSClassesTool = container.get<GetCSSClassesTool>(STYLE_SYSTEM_TYPES.GetCSSClassesTool);
  const getComponentVisualTool = container.get<GetComponentVisualTool>(STYLE_SYSTEM_TYPES.GetComponentVisualTool);
  const listSharedComponentsTool = container.get<ListSharedComponentsTool>(STYLE_SYSTEM_TYPES.ListSharedComponentsTool);
  const listAppComponentsTool = container.get<ListAppComponentsTool>(STYLE_SYSTEM_TYPES.ListAppComponentsTool);

  server.setRequestHandler('tools/list', async () => {
    const tools = [
      withCapabilities(listThemesTool.getDefinition(), ['themes', 'design-system', 'styling']),
      withCapabilities(getCSSClassesTool.getDefinition(), ['css', 'tailwind', 'design-system', 'styling']),
      withCapabilities(getComponentVisualTool.getDefinition(), ['components', 'visual-preview', 'design-review']),
      withCapabilities(listSharedComponentsTool.getDefinition(), [
        'components',
        'design-system',
        'component-discovery',
      ]),
      withCapabilities(listAppComponentsTool.getDefinition(), ['components', 'app-components', 'component-discovery']),
    ];

    return {
      tools: tools.map((tool) => {
        if (tool.inputSchema.type !== 'object') throw new Error(`Invalid schema for ${tool.name}`);
        return { ...tool, inputSchema: tool.inputSchema as unknown as ListToolsResult['tools'][number]['inputSchema'] };
      }),
    };
  });

  server.setRequestHandler('tools/call', async (request) => {
    const { name, arguments: args } = request.params;

    const tools = [
      listThemesTool,
      getCSSClassesTool,
      getComponentVisualTool,
      listSharedComponentsTool,
      listAppComponentsTool,
    ];
    const tool = tools.find((candidate) => candidate.getDefinition().name === name);
    if (!tool) {
      return { content: [{ type: 'text' as const, text: `Unknown tool: ${name}` }], isError: true };
    }
    try {
      const definition = tool.getDefinition();
      // Validate against the same JSON Schema advertised to clients.
      if (definition.inputSchema.type !== 'object') throw new Error(`Invalid schema for ${name}`);
      const schema = z.fromJSONSchema(definition.inputSchema as Parameters<typeof z.fromJSONSchema>[0]);
      const input = schema.parse(args ?? {});
      return await tool.execute(input as never);
    } catch (error) {
      return {
        content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
        isError: true,
      };
    }
  });

  return server;
}
