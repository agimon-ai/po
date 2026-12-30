/**
 * MCP Server Setup
 *
 * DESIGN PATTERNS:
 * - Factory pattern for server creation
 * - Tool registration pattern
 * - Dependency injection for services
 * - Shared services pattern for multi-session HTTP transport
 *
 * CODING STANDARDS:
 * - Register all tools, resources, and prompts here
 * - Keep server setup modular and extensible
 * - Import tools from ../tools/ and register them in the handlers
 */

import { coerceArgs, formatZodError } from '@agimon-ai/foundation-validator';
import { type CallToolResult, Server } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { createProxyContainer, type ServerOptions, type SharedServices } from '../container';
import { DescribeToolsTool, DescribeToolsToolInputSchema } from '../tools/DescribeToolsTool';
import { SearchListToolsTool } from '../tools/SearchListToolsTool';
import { UseToolTool, UseToolToolInputSchema } from '../tools/UseToolTool';
import type { CachedServerDefinition, ProxyMode, ToolDefinition } from '../types';
import { parseToolName } from '../utils';
import { getToolCapabilities, getUniqueSortedCapabilities } from '../utils/toolCapabilities';

export type { ServerOptions, SharedServices } from '../container';
export { initializeSharedServices } from '../container';

export function summarizeServerTools(serverDefinition: CachedServerDefinition): string {
  const toolNames = serverDefinition.tools.map((tool) => tool.name);
  const capabilities = getUniqueSortedCapabilities(serverDefinition.tools);
  const capabilitySummary = capabilities.length > 0 ? `; capabilities: ${capabilities.join(', ')}` : '';
  if (toolNames.length === 0) {
    return `${serverDefinition.serverName} (no tools cached${capabilitySummary})`;
  }
  return `${serverDefinition.serverName} (${toolNames.join(', ')})${capabilitySummary}`;
}

export function buildFlatToolDescription(
  serverDefinition: CachedServerDefinition,
  tool: CachedServerDefinition['tools'][number],
): string {
  const parts = [`Proxied from server "${serverDefinition.serverName}" as tool "${tool.name}".`];

  if (serverDefinition.serverInstruction) {
    parts.push(`Server summary: ${serverDefinition.serverInstruction}`);
  }

  if (tool.description && !serverDefinition.omitToolDescription) {
    parts.push(tool.description);
  }

  const capabilities = getToolCapabilities(tool);
  if (capabilities.length > 0) {
    parts.push(`Capabilities: ${capabilities.join(', ')}`);
  }

  return parts.join('\n\n');
}

export function buildFlatToolDefinitions(serverDefinitions: CachedServerDefinition[]): ToolDefinition[] {
  const toolToServers = new Map<string, string[]>();

  for (const serverDefinition of serverDefinitions) {
    for (const tool of serverDefinition.tools) {
      if (!toolToServers.has(tool.name)) {
        toolToServers.set(tool.name, []);
      }
      toolToServers.get(tool.name)?.push(serverDefinition.serverName);
    }
  }

  const definitions: ToolDefinition[] = [];
  for (const serverDefinition of serverDefinitions) {
    for (const tool of serverDefinition.tools) {
      const hasClash = (toolToServers.get(tool.name) || []).length > 1;
      definitions.push({
        name: hasClash ? `${serverDefinition.serverName}__${tool.name}` : tool.name,
        description: buildFlatToolDescription(serverDefinition, tool),
        inputSchema: tool.inputSchema as ToolDefinition['inputSchema'],
        _meta: tool._meta,
      });
    }
  }

  return definitions;
}

function formatGroupToolName(serverName: string, toolName: string): string {
  return `${serverName}__${toolName}`;
}

function parseGroupMetaToolName(
  name: string,
): { serverName: string; metaToolName: typeof DescribeToolsTool.TOOL_NAME | typeof UseToolTool.TOOL_NAME } | null {
  const describeSuffix = `__${DescribeToolsTool.TOOL_NAME}`;
  if (name.endsWith(describeSuffix) && name.length > describeSuffix.length) {
    return {
      serverName: name.slice(0, -describeSuffix.length),
      metaToolName: DescribeToolsTool.TOOL_NAME,
    };
  }

  const useSuffix = `__${UseToolTool.TOOL_NAME}`;
  if (name.endsWith(useSuffix) && name.length > useSuffix.length) {
    return {
      serverName: name.slice(0, -useSuffix.length),
      metaToolName: UseToolTool.TOOL_NAME,
    };
  }

  return null;
}

export function buildGroupDescribeDescription(serverDefinition: CachedServerDefinition): string {
  const parts = [
    `Get detailed schemas for tools proxied by server "${serverDefinition.serverName}".`,
    'Call this before using the paired use_tool for this server.',
  ];

  if (serverDefinition.serverInstruction) {
    parts.push(`Server summary: ${serverDefinition.serverInstruction}`);
  }

  if (serverDefinition.tools.length === 0) {
    parts.push('Available tools: none cached.');
    return parts.join('\n\n');
  }

  const toolLines = serverDefinition.tools.map((tool) => {
    if (serverDefinition.omitToolDescription) {
      return `- ${tool.name}`;
    }
    return `- ${tool.name}: ${tool.description || 'No description'}`;
  });

  parts.push(`Available tools:\n${toolLines.join('\n')}`);
  return parts.join('\n\n');
}

export function buildGroupToolDefinitions(serverDefinitions: CachedServerDefinition[]): ToolDefinition[] {
  const definitions: ToolDefinition[] = [];

  for (const serverDefinition of serverDefinitions) {
    definitions.push({
      name: formatGroupToolName(serverDefinition.serverName, DescribeToolsTool.TOOL_NAME),
      description: buildGroupDescribeDescription(serverDefinition),
      inputSchema: z.toJSONSchema(DescribeToolsToolInputSchema, { reused: 'inline' }),
    });
    definitions.push({
      name: formatGroupToolName(serverDefinition.serverName, UseToolTool.TOOL_NAME),
      description: [
        `Execute an MCP tool proxied by server "${serverDefinition.serverName}".`,
        `Call ${formatGroupToolName(serverDefinition.serverName, DescribeToolsTool.TOOL_NAME)} first to discover tool schemas.`,
        'Pass the downstream tool name without a server prefix in toolName.',
      ].join('\n\n'),
      inputSchema: z.toJSONSchema(UseToolToolInputSchema, { reused: 'inline' }),
    });
  }

  return definitions;
}

function describeToolsForServer(
  serverDefinition: CachedServerDefinition | undefined,
  toolNames: string[],
): {
  foundTools: Array<{ name: string; description?: string; inputSchema: Record<string, unknown> }>;
  notFoundItems: string[];
} {
  if (!serverDefinition) {
    return { foundTools: [], notFoundItems: toolNames };
  }

  const foundTools: Array<{ name: string; description?: string; inputSchema: Record<string, unknown> }> = [];
  const notFoundItems: string[] = [];

  for (const requestedName of toolNames) {
    const tool = serverDefinition.tools.find((candidate) => candidate.name === requestedName);
    if (!tool) {
      notFoundItems.push(requestedName);
      continue;
    }

    foundTools.push({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    });
  }

  return { foundTools, notFoundItems };
}

async function hasAnySkills(
  definitionsCacheService: SharedServices['definitionsCacheService'],
  skillService?: SharedServices['skillService'],
): Promise<boolean> {
  const [fileSkills, serverDefinitions] = await Promise.all([
    skillService ? skillService.getSkills() : definitionsCacheService.getCachedFileSkills(),
    definitionsCacheService.getServerDefinitions(),
  ]);

  return fileSkills.length > 0 || serverDefinitions.some((server) => server.promptSkills.length > 0);
}

export function buildSkillsDescribeDefinition(
  serverDefinitions: CachedServerDefinition[],
  serverId: string,
): ToolDefinition {
  const proxySummary =
    serverDefinitions.length > 0
      ? serverDefinitions.map(summarizeServerTools).join('; ')
      : 'No proxied servers available.';

  return {
    name: DescribeToolsTool.TOOL_NAME,
    description: `Get detailed skill instructions for file-based skills and prompt-based skills proxied by mcp-proxy.\n\nProxy summary: ${proxySummary}\n\nUse this when you need the full instructions for a skill. For MCP tools, call the flat tool names directly. Only use skills discovered from describe_tools with id="${serverId}".`,
    inputSchema: {
      type: 'object',
      properties: {
        toolNames: {
          type: 'array',
          items: {
            type: 'string',
            minLength: 1,
          },
          description: 'List of skill names to get detailed information about',
          minItems: 1,
        },
      },
      required: ['toolNames'],
      additionalProperties: false,
    },
  };
}

export function buildSearchDescribeDefinition(
  serverDefinitions: CachedServerDefinition[],
  serverId: string,
): ToolDefinition {
  const summary =
    serverDefinitions.length > 0
      ? serverDefinitions.map(summarizeServerTools).join('; ')
      : 'No proxied servers available.';

  return {
    name: DescribeToolsTool.TOOL_NAME,
    description: `Get detailed schemas and skill instructions for proxied MCP capabilities.\n\nProxy summary: ${summary}\n\nUse list_tools first to search capability summaries and discover tool names. Then use describe_tools to fetch full schemas or skill instructions. Only use capabilities discovered from mcp-proxy id="${serverId}".`,
    inputSchema: {
      type: 'object',
      properties: {
        toolNames: {
          type: 'array',
          items: {
            type: 'string',
            minLength: 1,
          },
          description: 'List of tool or skill names to get detailed information about',
          minItems: 1,
        },
      },
      required: ['toolNames'],
      additionalProperties: false,
    },
  };
}

export function buildProxyInstructions(
  serverDefinitions: CachedServerDefinition[],
  mode: ProxyMode,
  includeSkillsTool: boolean,
): string {
  const summary =
    serverDefinitions.length > 0
      ? serverDefinitions.map(summarizeServerTools).join('; ')
      : 'No proxied servers available.';

  if (mode === 'flat') {
    return [
      'mcp-proxy proxies downstream MCP servers and exposes their tools and resources directly.',
      `Proxied servers and tools: ${summary}`,
      includeSkillsTool
        ? 'Skills are still exposed through describe_tools when file-based skills or prompt-backed skills are configured.'
        : 'No skills are currently exposed through describe_tools.',
    ].join('\n\n');
  }

  if (mode === 'search') {
    return [
      'mcp-proxy proxies downstream MCP servers in search mode.',
      `Proxied servers and tools: ${summary}`,
      'Use list_tools to search capability summaries and discover tool names, describe_tools to fetch schemas or skill instructions, and use_tool to execute tools.',
    ].join('\n\n');
  }

  if (mode === 'group') {
    return [
      'mcp-proxy proxies downstream MCP servers in group mode.',
      `Proxied servers and tools: ${summary}`,
      'Use each server-specific describe_tools tool to inspect schemas, then the matching server-specific use_tool tool to execute plain downstream tool names.',
    ].join('\n\n');
  }

  return [
    'mcp-proxy proxies downstream MCP servers in meta mode.',
    `Proxied servers and tools: ${summary}`,
    'Use describe_tools to inspect capabilities and use_tool to execute them.',
  ].join('\n\n');
}

/**
 * Initialize shared services and tools once for use across multiple sessions.
 * Use with createSessionServer() for HTTP transport where multiple agents
 * connect concurrently. This avoids duplicating downstream connections,
 * file watchers, caches, and tool instances per session.
 */
/**
 * Create a lightweight per-session MCP Server instance that delegates
 * to shared services and tools. Use with createProxyContainer()
 * for multi-session HTTP transport.
 */
export async function createSessionServer(shared: SharedServices): Promise<Server> {
  const {
    clientManager,
    definitionsCacheService,
    skillService,
    logger,
    describeTools,
    useTool: useToolWithCache,
    searchListTools,
    serverId,
    proxyMode,
  } = shared;

  const serverDefinitions = await definitionsCacheService.getServerDefinitions();
  const includeSkillsTool = await hasAnySkills(definitionsCacheService, skillService);
  const runWithTelemetry = async <T>(
    spanName: string,
    attributes: Record<string, string | number | boolean>,
    callback: () => Promise<T> | T,
  ): Promise<T> =>
    logger.runInSpan ? logger.runInSpan(spanName, { attributes }, async () => callback()) : await callback();

  const server = new Server(
    {
      name: '@agimon-ai/po-mcp-proxy',
      version: '0.1.0',
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
      instructions: buildProxyInstructions(serverDefinitions, proxyMode, includeSkillsTool),
    },
  );

  server.setRequestHandler('tools/list', async () =>
    runWithTelemetry('mcp.server.list_tools', { 'mcp.service': '@agimon-ai/po-mcp-proxy' }, async () => ({
      tools: (proxyMode === 'flat'
        ? await (async () => {
            const currentServerDefinitions = await definitionsCacheService.getServerDefinitions();
            const shouldIncludeSkillsTool = await hasAnySkills(definitionsCacheService, skillService);

            return [
              ...buildFlatToolDefinitions(currentServerDefinitions),
              ...(shouldIncludeSkillsTool ? [buildSkillsDescribeDefinition(currentServerDefinitions, serverId)] : []),
            ];
          })()
        : proxyMode === 'search'
          ? await (async () => {
              const currentServerDefinitions = await definitionsCacheService.getServerDefinitions();
              return [
                buildSearchDescribeDefinition(currentServerDefinitions, serverId),
                await searchListTools.getDefinition(),
                useToolWithCache.getDefinition(),
              ];
            })()
          : proxyMode === 'group'
            ? buildGroupToolDefinitions(await definitionsCacheService.getServerDefinitions())
            : [await describeTools.getDefinition(), useToolWithCache.getDefinition()]
      ).map((tool) => {
        if (tool.inputSchema.type !== 'object') {
          throw new Error(`Tool ${tool.name} must declare an object input schema`);
        }
        return { ...tool, inputSchema: { ...tool.inputSchema, type: 'object' as const } };
      }),
    })),
  );

  server.setRequestHandler('tools/call', async (request) => {
    const { name, arguments: args } = request.params;

    return await runWithTelemetry(
      'mcp.server.call_tool',
      { 'mcp.service': '@agimon-ai/po-mcp-proxy', 'mcp.tool.name': name },
      async () => {
        const executeWithCoercion = async (
          tool: {
            getInputSchema(): z.ZodObject<z.ZodRawShape>;
            execute(input: Record<string, unknown>): Promise<CallToolResult>;
          },
          toolName: string,
        ): Promise<CallToolResult> => {
          const coerced = coerceArgs(args ?? {}, tool.getInputSchema());
          try {
            return await tool.execute(coerced);
          } catch (error) {
            if (error instanceof z.ZodError) {
              return {
                content: [
                  {
                    type: 'text' as const,
                    text: formatZodError(error, { schemaName: toolName, schema: tool.getInputSchema() }),
                  },
                ],
                isError: true,
              };
            }
            throw new Error(`Failed to execute ${toolName}: ${error instanceof Error ? error.message : String(error)}`);
          }
        };

        if (name === DescribeToolsTool.TOOL_NAME && proxyMode !== 'group') {
          return await executeWithCoercion(describeTools, name);
        }

        if (name === UseToolTool.TOOL_NAME && proxyMode !== 'group') {
          return await executeWithCoercion(useToolWithCache, name);
        }

        if (name === SearchListToolsTool.TOOL_NAME && proxyMode === 'search') {
          return await executeWithCoercion(searchListTools, name);
        }

        const groupMetaTool = proxyMode === 'group' ? parseGroupMetaToolName(name) : null;
        if (groupMetaTool?.metaToolName === DescribeToolsTool.TOOL_NAME) {
          const parsedInput = DescribeToolsToolInputSchema.safeParse(
            coerceArgs(args ?? {}, DescribeToolsToolInputSchema),
          );
          if (!parsedInput.success) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: formatZodError(parsedInput.error, { schemaName: name, schema: DescribeToolsToolInputSchema }),
                },
              ],
              isError: true,
            };
          }
          const input = parsedInput.data;
          let currentServerDefinitions = await definitionsCacheService.getServerDefinitions();
          let serverDefinition = currentServerDefinitions.find(
            (serverDef) => serverDef.serverName === groupMetaTool.serverName,
          );
          let lookup = describeToolsForServer(serverDefinition, input.toolNames);

          if (lookup.notFoundItems.length > 0 || !serverDefinition) {
            definitionsCacheService.clearLiveCache();
            await definitionsCacheService.collectForCache();
            currentServerDefinitions = await definitionsCacheService.getServerDefinitions();
            serverDefinition = currentServerDefinitions.find(
              (serverDef) => serverDef.serverName === groupMetaTool.serverName,
            );
            lookup = describeToolsForServer(serverDefinition, input.toolNames);
          }

          if (!serverDefinition) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `Server "${groupMetaTool.serverName}" not found. Available servers: ${currentServerDefinitions.map((serverDef) => serverDef.serverName).join(', ')}`,
                },
              ],
              isError: true,
            };
          }

          if (lookup.foundTools.length === 0) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `None of the requested tools found on server "${groupMetaTool.serverName}". Requested: ${input.toolNames.join(', ')}`,
                },
              ],
              isError: true,
            };
          }

          const result: {
            server: string;
            tools: Array<{ name: string; description?: string; inputSchema: Record<string, unknown> }>;
            notFound?: string[];
            nextSteps: string[];
          } = {
            server: groupMetaTool.serverName,
            tools: lookup.foundTools,
            nextSteps: [
              `Use ${formatGroupToolName(groupMetaTool.serverName, UseToolTool.TOOL_NAME)} with a plain toolName and toolArgs based on the inputSchema above.`,
            ],
          };

          if (lookup.notFoundItems.length > 0) {
            result.notFound = lookup.notFoundItems;
          }

          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(result, null, 2),
              },
            ],
          };
        }

        if (groupMetaTool?.metaToolName === UseToolTool.TOOL_NAME) {
          const parsedInput = UseToolToolInputSchema.safeParse(coerceArgs(args ?? {}, UseToolToolInputSchema));
          if (!parsedInput.success) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: formatZodError(parsedInput.error, { schemaName: name, schema: UseToolToolInputSchema }),
                },
              ],
              isError: true,
            };
          }
          const input = parsedInput.data;
          const parsedToolName = parseToolName(input.toolName);

          if (parsedToolName.serverName) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `Tool "${name}" is already scoped to server "${groupMetaTool.serverName}". Pass the downstream tool name without a server prefix.`,
                },
              ],
              isError: true,
            };
          }

          return await useToolWithCache.execute({
            toolName: formatGroupToolName(groupMetaTool.serverName, input.toolName),
            toolArgs: input.toolArgs || {},
          });
        }

        if (proxyMode === 'flat') {
          return await useToolWithCache.execute({
            toolName: name,
            toolArgs: (args as Record<string, unknown> | undefined) || {},
          });
        }

        throw new Error(`Unknown tool: ${name}`);
      },
    );
  });

  server.setRequestHandler('resources/list', async () => {
    const currentServerDefinitions = await definitionsCacheService.getServerDefinitions();
    const resourceToServers = new Map<string, string[]>();

    for (const serverDefinition of currentServerDefinitions) {
      for (const resource of serverDefinition.resources) {
        if (!resourceToServers.has(resource.uri)) {
          resourceToServers.set(resource.uri, []);
        }
        resourceToServers.get(resource.uri)?.push(serverDefinition.serverName);
      }
    }

    const resources = [];
    for (const serverDefinition of currentServerDefinitions) {
      for (const resource of serverDefinition.resources) {
        const hasClash = (resourceToServers.get(resource.uri) || []).length > 1;
        resources.push({
          ...resource,
          name: resource.name ?? resource.uri,
          uri: hasClash ? `${serverDefinition.serverName}__${resource.uri}` : resource.uri,
        });
      }
    }

    return { resources };
  });

  server.setRequestHandler('resources/read', async (request) => {
    const { uri } = request.params;
    const { serverName, actualToolName: actualUri } = parseToolName(uri);

    if (serverName) {
      const client = await clientManager.ensureConnected(serverName);
      return await client.readResource(actualUri);
    }

    const matchingServers = await definitionsCacheService.getServersForResource(actualUri);

    if (matchingServers.length === 0) {
      throw new Error(`Resource not found: ${uri}`);
    }

    if (matchingServers.length > 1) {
      throw new Error(
        `Resource "${actualUri}" exists on multiple servers: ${matchingServers.join(', ')}. ` +
          `Use the prefixed format (e.g., "${matchingServers[0]}__${actualUri}") to specify which server to use.`,
      );
    }

    const client = await clientManager.ensureConnected(matchingServers[0]);
    return await client.readResource(actualUri);
  });

  server.setRequestHandler('prompts/list', async () => {
    const currentServerDefinitions = await definitionsCacheService.getServerDefinitions();

    const promptToServers = new Map<string, string[]>();
    const serverPromptsMap = new Map<
      string,
      Array<{
        name: string;
        description?: string;
        arguments?: Array<{ name: string; description?: string; required?: boolean }>;
      }>
    >();

    for (const serverDefinition of currentServerDefinitions) {
      serverPromptsMap.set(serverDefinition.serverName, serverDefinition.prompts);
      for (const prompt of serverDefinition.prompts) {
        if (!promptToServers.has(prompt.name)) {
          promptToServers.set(prompt.name, []);
        }
        promptToServers.get(prompt.name)!.push(serverDefinition.serverName);
      }
    }

    const aggregatedPrompts: Array<{
      name: string;
      description?: string;
      arguments?: Array<{ name: string; description?: string; required?: boolean }>;
    }> = [];

    for (const serverDefinition of currentServerDefinitions) {
      const prompts = serverPromptsMap.get(serverDefinition.serverName) || [];
      for (const prompt of prompts) {
        const servers = promptToServers.get(prompt.name) || [];
        const hasClash = servers.length > 1;

        aggregatedPrompts.push({
          name: hasClash ? `${serverDefinition.serverName}__${prompt.name}` : prompt.name,
          description: prompt.description,
          arguments: prompt.arguments,
        });
      }
    }

    return { prompts: aggregatedPrompts };
  });

  server.setRequestHandler('prompts/get', async (request) => {
    const { name, arguments: args } = request.params;
    const currentServerDefinitions = await definitionsCacheService.getServerDefinitions();

    const { serverName, actualToolName: actualPromptName } = parseToolName(name);

    if (serverName) {
      const client = await clientManager.ensureConnected(serverName);
      return await client.getPrompt(actualPromptName, args);
    }

    const serversWithPrompt: string[] = [];
    for (const serverDefinition of currentServerDefinitions) {
      if (serverDefinition.prompts.some((prompt) => prompt.name === name)) {
        serversWithPrompt.push(serverDefinition.serverName);
      }
    }

    if (serversWithPrompt.length === 0) {
      throw new Error(`Prompt not found: ${name}`);
    }

    if (serversWithPrompt.length > 1) {
      throw new Error(
        `Prompt "${name}" exists on multiple servers: ${serversWithPrompt.join(', ')}. ` +
          `Use the prefixed format (e.g., "${serversWithPrompt[0]}__${name}") to specify which server to use.`,
      );
    }

    const client = clientManager.getClient(serversWithPrompt[0]);
    if (!client) {
      return await (await clientManager.ensureConnected(serversWithPrompt[0])).getPrompt(name, args);
    }
    return await client.getPrompt(name, args);
  });

  return server;
}

/**
 * Create a single MCP server instance (backward-compatible wrapper).
 * For multi-session HTTP transport, use createProxyContainer() + createSessionServer() instead.
 */
export async function createServer(
  options?: ServerOptions,
): Promise<Server & Pick<SharedServices, 'logger' | 'dispose'>> {
  const shared = await createProxyContainer(options);
  try {
    const server = await createSessionServer(shared);
    return Object.assign(server, { dispose: shared.dispose, logger: shared.logger });
  } catch (error) {
    try {
      await shared.dispose();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'MCP server startup and cleanup failed');
    }
    throw error;
  }
}
