/**
 * DescribeToolsTool - Progressive disclosure tool for describing multiple MCP tools and skills
 *
 * DESIGN PATTERNS:
 * - Tool pattern with getDefinition() and execute() methods
 * - Dependency injection for client manager and skill service
 * - Progressive disclosure pattern
 * - Batch processing pattern for multiple tool queries
 *
 * CODING STANDARDS:
 * - Implement Tool interface from ../types
 * - Use TOOL_NAME constant with snake_case
 * - Return CallToolResult with content array
 * - Handle errors with isError flag
 * - Handle partial failures gracefully
 *
 * AVOID:
 * - Complex business logic in execute method
 * - Unhandled promise rejections
 * - Missing error handling
 *
 * NAMING CONVENTIONS:
 * - Tools from MCP servers use serverName__toolName format when clashing
 * - Skills use skill__skillName format (skill__ prefix)
 * - Plain tool names resolve to unique tools or return all matches if clashing
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { Liquid } from 'liquidjs';
import { z } from 'zod';

import { DEFAULT_SERVER_ID, PROMPT_LOCATION_PREFIX, SKILL_PREFIX } from '../constants';
import { DefinitionsCacheService } from '../services/DefinitionsCacheService';
import { createStdioSafeLogger, type LoggerLike } from '../services/logger';
import type { McpClientManagerService } from '../services/McpClientManagerService';
import type { SkillService } from '../services/SkillService';
import toolkitDescriptionTemplate from '../templates/toolkit-description.liquid?raw';
import type { Tool, ToolDefinition } from '../types';
import { parseToolName } from '../utils';

/**
 * Formats skill instructions with the loading command message prefix.
 * This message is used by Claude Code to indicate that a skill is being loaded.
 *
 * @param name - The skill name
 * @param instructions - The raw skill instructions/content
 * @returns Formatted instructions with command message prefix
 */
function formatSkillInstructions(name: string, instructions: string): string {
  return `<command-message>The "${name}" skill is loading</command-message>\n${instructions}`;
}

/**
 * Input schema for the DescribeToolsTool
 * @property toolNames - Array of tool names to get detailed information about
 */
export const DescribeToolsToolInputSchema = z.object({
  toolNames: z.array(z.string().min(1)).min(1).describe('List of tool names to get detailed information about'),
});

type DescribeToolsToolInput = z.infer<typeof DescribeToolsToolInputSchema>;

/**
 * JSON Schema type for tool input definitions
 * Represents the structure of a JSON Schema object
 */
interface JsonSchemaDefinition {
  type?: string;
  properties?: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
  [key: string]: unknown;
}

/**
 * Tool info from MCP server with proper typing
 * @property name - The tool name
 * @property description - Human-readable description
 * @property inputSchema - JSON Schema for tool inputs
 */
interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema: JsonSchemaDefinition;
}

/**
 * Description of a tool returned by describe_tools
 * @property server - The server name that provides this tool
 * @property tool - The tool metadata including name, description, and input schema
 */
interface ToolDescription {
  server: string;
  tool: {
    name: string;
    description?: string;
    inputSchema: JsonSchemaDefinition;
  };
}

/**
 * Description of a skill returned by describe_tools
 * @property name - The skill name (without skill__ prefix)
 * @property location - The file system path where the skill is located
 * @property instructions - The skill content/instructions from SKILL.md
 */
interface SkillDescription {
  name: string;
  location: string;
  instructions: string;
}

/**
 * Result structure for describe_tools execution
 * @property tools - Array of found tool descriptions
 * @property skills - Array of found skill descriptions (when skill__ prefix used)
 * @property notFound - Array of tool/skill names that were not found
 * @property warnings - Array of warning messages
 * @property nextSteps - Guidance on what to do next based on results
 */
interface DescribeToolsResult {
  tools?: ToolDescription[];
  skills?: SkillDescription[];
  notFound?: string[];
  warnings?: string[];
  nextSteps?: string[];
}

/**
 * Server data structure for Liquid template rendering
 * @property name - Server name identifier
 * @property instruction - Optional server instruction text
 * @property omitToolDescription - Whether to show only tool names without descriptions
 * @property tools - Array of tools with displayName and description
 * @property toolNames - Array of tool display names (used when omitToolDescription is true)
 */
interface ServerTemplateData {
  name: string;
  instruction?: string;
  omitToolDescription: boolean;
  tools: Array<{ displayName: string; description?: string }>;
  toolNames: string[];
}

/**
 * Skill data structure for Liquid template rendering
 * @property name - Original skill name
 * @property displayName - Display name (prefixed with skill__ only if clashing)
 * @property description - Skill description
 */
interface SkillTemplateData {
  name: string;
  displayName: string;
  description: string;
}

/**
 * Result of finding a prompt-based skill configuration
 * @property serverName - The MCP server that owns this prompt
 * @property promptName - The prompt name used to fetch content
 * @property skill - The skill configuration from the prompt
 * @property autoDetected - Whether the skill was auto-detected from front-matter
 */
interface PromptSkillMatch {
  serverName: string;
  promptName: string;
  skill: {
    name: string;
    description: string;
    folder?: string;
  };
  autoDetected?: boolean;
}

/**
 * Result from building servers section, includes rendered content and tool names for clash detection
 * @property content - Rendered servers section string
 * @property toolNames - Set of all tool display names for clash detection with skills
 */
interface ServersSectionResult {
  content: string;
  toolNames: Set<string>;
}

/**
 * Result from a single tool/skill lookup operation
 * Used for parallel processing of tool name lookups
 * @property tools - Array of found tool descriptions
 * @property skills - Array of found skill descriptions
 * @property notFound - The requested name if not found, null otherwise
 */
interface LookupResult {
  tools: ToolDescription[];
  skills: SkillDescription[];
  notFound: string | null;
}

interface LookupAggregate {
  foundTools: ToolDescription[];
  foundSkills: SkillDescription[];
  notFoundItems: string[];
}

/**
 * DescribeToolsTool provides progressive disclosure of MCP tools and skills.
 *
 * This tool lists available tools from all connected MCP servers and skills
 * from the configured skills directories. Users can query for specific tools
 * or skills to get detailed input schemas and descriptions.
 *
 * Tool naming conventions:
 * - Unique tools: use plain name (e.g., "browser_click")
 * - Clashing tools: use serverName__toolName format (e.g., "playwright__click")
 * - Skills: use skill__skillName format (e.g., "skill__pdf")
 *
 * @example
 * const tool = new DescribeToolsTool(clientManager, skillService);
 * const definition = await tool.getDefinition();
 * const result = await tool.execute({ toolNames: ['browser_click', 'skill__pdf'] });
 */
export class DescribeToolsTool implements Tool<DescribeToolsToolInput> {
  static readonly TOOL_NAME = 'describe_tools';
  private clientManager: McpClientManagerService;
  private skillService: SkillService | undefined;
  private definitionsCacheService: DefinitionsCacheService;
  private readonly liquid = new Liquid();
  /** Unique server identifier for this mcp-proxy instance */
  private serverId: string;
  private readonly logger: LoggerLike;
  /**
   * Creates a new DescribeToolsTool instance
   * @param clientManager - The MCP client manager for accessing remote servers
   * @param skillService - Optional skill service for loading skills
   * @param serverId - Unique server identifier for this mcp-proxy instance
   */
  constructor(
    clientManager: McpClientManagerService,
    skillService?: SkillService,
    serverId?: string,
    definitionsCacheService?: DefinitionsCacheService,
    logger?: LoggerLike,
  ) {
    this.clientManager = clientManager;
    this.skillService = skillService;
    this.serverId = serverId || DEFAULT_SERVER_ID;
    this.definitionsCacheService = definitionsCacheService || new DefinitionsCacheService(clientManager, skillService);
    this.logger = logger ?? createStdioSafeLogger();
  }

  /**
   * Clears the cached auto-detected skills from prompt front-matter.
   * Use this when prompt configurations may have changed or when
   * the skill service cache is invalidated.
   */
  clearAutoDetectedSkillsCache(): void {
    this.definitionsCacheService.clearLiveCache();
  }

  /**
   * Collects skills derived from prompt configurations across all connected MCP servers.
   * Includes both explicitly configured prompts and auto-detected skills from front-matter.
   *
   * @returns Array of skill template data derived from prompts
   */
  private async collectPromptSkills(): Promise<SkillTemplateData[]> {
    const promptSkills: SkillTemplateData[] = [];
    const serverDefinitions = await this.definitionsCacheService.getServerDefinitions();

    for (const serverDefinition of serverDefinitions) {
      for (const promptSkill of serverDefinition.promptSkills) {
        promptSkills.push({
          name: promptSkill.skill.name,
          displayName: promptSkill.skill.name,
          description: promptSkill.skill.description,
        });
      }
    }

    return promptSkills;
  }

  /**
   * Finds a prompt-based skill by name from all connected MCP servers.
   * Searches both explicitly configured prompts and auto-detected skills from front-matter.
   *
   * @param skillName - The skill name to search for
   * @returns Object with serverName, promptName, and skill config, or undefined if not found
   */
  private async findPromptSkill(skillName: string): Promise<PromptSkillMatch | undefined> {
    if (!skillName) return undefined;
    return await this.definitionsCacheService.getPromptSkillByName(skillName);
  }

  /**
   * Retrieves skill content from a prompt-based skill configuration.
   * Fetches the prompt from the MCP server and extracts text content.
   * Handles both explicitly configured prompts and auto-detected skills from front-matter.
   *
   * @param skillName - The skill name being requested
   * @returns SkillDescription if found and successfully fetched, undefined otherwise
   */
  private async getPromptSkillContent(skillName: string): Promise<SkillDescription | undefined> {
    const promptSkill = await this.findPromptSkill(skillName);
    if (!promptSkill) return undefined;

    try {
      const client = await this.clientManager.ensureConnected(promptSkill.serverName);
      const promptResult = await client.getPrompt(promptSkill.promptName);
      // Prompt messages can contain either string content or TextContent objects with text field
      const rawInstructions =
        promptResult.messages
          ?.map((m) => {
            const content = m.content;
            if (typeof content === 'string') return content;
            if (content && typeof content === 'object' && 'text' in content) {
              return String(content.text);
            }
            return '';
          })
          .join('\n') || '';

      return {
        name: promptSkill.skill.name,
        // Location is either the configured folder or a prompt reference
        location:
          promptSkill.skill.folder || `${PROMPT_LOCATION_PREFIX}${promptSkill.serverName}/${promptSkill.promptName}`,
        instructions: formatSkillInstructions(promptSkill.skill.name, rawInstructions),
      };
    } catch (error) {
      this.logger.error(
        `Failed to get prompt-based skill '${skillName}': ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      return undefined;
    }
  }

  /**
   * Builds the combined toolkit description using a single Liquid template.
   *
   * Collects all tools from connected MCP servers and all skills, then renders
   * them together using the toolkit-description.liquid template.
   *
   * Tool names are prefixed with serverName__ when the same tool exists
   * on multiple servers. Skill names are prefixed with skill__ when they
   * clash with MCP tools or other skills.
   *
   * @returns Object with rendered description and set of all tool names
   */
  private async buildToolkitDescription(): Promise<ServersSectionResult> {
    const serverDefinitions = await this.definitionsCacheService.getServerDefinitions();

    // First pass: collect all tools from all servers to detect name clashes
    const toolToServers = new Map<string, string[]>();

    for (const serverDefinition of serverDefinitions) {
      for (const tool of serverDefinition.tools) {
        if (!toolToServers.has(tool.name)) {
          toolToServers.set(tool.name, []);
        }
        toolToServers.get(tool.name)?.push(serverDefinition.serverName);
      }
    }

    /**
     * Formats tool name with server prefix if the tool exists on multiple servers
     */
    const formatToolName = (toolName: string, serverName: string): string => {
      const servers = toolToServers.get(toolName) || [];
      return servers.length > 1 ? `${serverName}__${toolName}` : toolName;
    };

    // Build server data for template and collect all tool names
    const allToolNames = new Set<string>();
    const servers: ServerTemplateData[] = serverDefinitions.map((serverDefinition) => {
      const tools = serverDefinition.tools;
      const formattedTools = tools.map((t) => ({
        displayName: formatToolName(t.name, serverDefinition.serverName),
        description: t.description,
      }));

      // Collect tool names for skill clash detection
      for (const tool of formattedTools) {
        allToolNames.add(tool.displayName);
      }

      return {
        name: serverDefinition.serverName,
        instruction: serverDefinition.serverInstruction,
        omitToolDescription: serverDefinition.omitToolDescription || false,
        tools: formattedTools,
        toolNames: formattedTools.map((t) => t.displayName),
      };
    });

    // Collect skills
    const [rawSkills, cachedSkills, promptSkills] = await Promise.all([
      this.skillService ? this.skillService.getSkills() : Promise.resolve([]),
      this.definitionsCacheService.getCachedFileSkills(),
      this.collectPromptSkills(),
    ]);

    // Combine and deduplicate skills (file-based skills take precedence)
    const seenSkillNames = new Set<string>();
    const allSkillsData: SkillTemplateData[] = [];

    // Add file-based skills first (they take precedence)
    for (const skill of rawSkills) {
      if (!seenSkillNames.has(skill.name)) {
        seenSkillNames.add(skill.name);
        allSkillsData.push({
          name: skill.name,
          displayName: skill.name,
          description: skill.description,
        });
      }
    }

    for (const skill of cachedSkills) {
      if (!seenSkillNames.has(skill.name)) {
        seenSkillNames.add(skill.name);
        allSkillsData.push({
          name: skill.name,
          displayName: skill.name,
          description: skill.description,
        });
      }
    }

    // Add prompt-based skills (skip duplicates)
    for (const skill of promptSkills) {
      if (!seenSkillNames.has(skill.name)) {
        seenSkillNames.add(skill.name);
        allSkillsData.push(skill);
      }
    }

    // Format skills with prefix only when clashing with MCP tools
    const skills: SkillTemplateData[] = allSkillsData.map((skill) => {
      const clashesWithMcpTool = allToolNames.has(skill.name);

      return {
        name: skill.name,
        displayName: clashesWithMcpTool ? `${SKILL_PREFIX}${skill.name}` : skill.name,
        description: skill.description,
      };
    });

    const content = await this.liquid.parseAndRender(toolkitDescriptionTemplate, {
      servers,
      skills,
      serverId: this.serverId,
    });
    return { content, toolNames: allToolNames };
  }

  /**
   * Gets the tool definition including available tools and skills in a unified format.
   *
   * The definition includes:
   * - All MCP tools from connected servers
   * - All available skills (file-based and prompt-based)
   * - Unified instructions for querying capability details
   *
   * Tool names are prefixed with serverName__ when clashing.
   * Skill names are prefixed with skill__ when clashing.
   *
   * @returns Tool definition with description and input schema
   */
  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return DescribeToolsToolInputSchema;
  }

  async getDefinition(): Promise<ToolDefinition> {
    const { content } = await this.buildToolkitDescription();

    return {
      name: DescribeToolsTool.TOOL_NAME,
      description: content,
      inputSchema: z.toJSONSchema(DescribeToolsToolInputSchema, { reused: 'inline' }),
    };
  }

  private async runLookups(
    toolNames: string[],
    serverDefinitions: Awaited<ReturnType<DefinitionsCacheService['getServerDefinitions']>>,
  ): Promise<LookupAggregate> {
    const serverToolsMap = new Map<string, McpToolInfo[]>();
    const toolToServers = new Map<string, string[]>();

    for (const serverDefinition of serverDefinitions) {
      const typedTools: McpToolInfo[] = serverDefinition.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema as JsonSchemaDefinition,
      }));

      serverToolsMap.set(serverDefinition.serverName, typedTools);

      for (const tool of typedTools) {
        if (!toolToServers.has(tool.name)) {
          toolToServers.set(tool.name, []);
        }
        toolToServers.get(tool.name)?.push(serverDefinition.serverName);
      }
    }

    const lookupResults = await Promise.all(
      toolNames.map(async (requestedName): Promise<LookupResult> => {
        const result: LookupResult = { tools: [], skills: [], notFound: null };

        if (requestedName.startsWith(SKILL_PREFIX)) {
          const skillName = requestedName.slice(SKILL_PREFIX.length);

          if (this.skillService) {
            const skill = await this.skillService.getSkill(skillName);
            if (skill) {
              result.skills.push({
                name: skill.name,
                location: skill.basePath,
                instructions: formatSkillInstructions(skill.name, skill.content),
              });
              return result;
            }
          }

          const promptSkillContent = await this.getPromptSkillContent(skillName);
          if (promptSkillContent) {
            result.skills.push(promptSkillContent);
            return result;
          }

          result.notFound = requestedName;
          return result;
        }

        const { serverName, actualToolName } = parseToolName(requestedName);

        if (serverName) {
          const serverTools = serverToolsMap.get(serverName);
          if (!serverTools) {
            // Server not in current definitions (e.g. failed at startup) — lazy-connect and
            // query live, mirroring UseToolTool behaviour for serverName__toolName calls.
            try {
              const client = await this.clientManager.ensureConnected(serverName);
              const liveTools = await client.listTools();
              const tool = liveTools.find((t) => t.name === actualToolName);
              if (tool) {
                result.tools.push({
                  server: serverName,
                  tool: {
                    name: tool.name,
                    description: tool.description,
                    inputSchema: tool.inputSchema as JsonSchemaDefinition,
                  },
                });
              } else {
                result.notFound = requestedName;
              }
            } catch {
              this.logger.warn('Live MCP tool lookup failed; treating the tool as unavailable.');
              result.notFound = requestedName;
            }
            return result;
          }

          const tool = serverTools.find((t) => t.name === actualToolName);
          if (tool) {
            result.tools.push({
              server: serverName,
              tool: {
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
              },
            });
          } else {
            result.notFound = requestedName;
          }
          return result;
        }

        const servers = toolToServers.get(actualToolName);

        if (!servers || servers.length === 0) {
          if (this.skillService) {
            const skill = await this.skillService.getSkill(actualToolName);
            if (skill) {
              result.skills.push({
                name: skill.name,
                location: skill.basePath,
                instructions: formatSkillInstructions(skill.name, skill.content),
              });
              return result;
            }
          }

          const promptSkillContent = await this.getPromptSkillContent(actualToolName);
          if (promptSkillContent) {
            result.skills.push(promptSkillContent);
            return result;
          }

          result.notFound = requestedName;
          return result;
        }

        for (const server of servers) {
          const svrTools = serverToolsMap.get(server)!;
          const tool = svrTools.find((t) => t.name === actualToolName)!;
          result.tools.push({
            server,
            tool: {
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
            },
          });
        }

        return result;
      }),
    );

    const foundTools: ToolDescription[] = [];
    const foundSkills: SkillDescription[] = [];
    const notFoundItems: string[] = [];

    for (const result of lookupResults) {
      foundTools.push(...result.tools);
      foundSkills.push(...result.skills);
      if (result.notFound) {
        notFoundItems.push(result.notFound);
      }
    }

    return { foundTools, foundSkills, notFoundItems };
  }

  /**
   * Executes tool description lookup for the requested tool and skill names.
   *
   * Handles three types of lookups:
   * 1. skill__name - Returns skill information from SkillService
   * 2. serverName__toolName - Returns tool from specific server
   * 3. plainToolName - Returns tool(s) from all servers (multiple if clashing)
   *
   * @param input - Object containing toolNames array
   * @returns CallToolResult with tool/skill descriptions or error
   */
  async execute(rawInput: Record<string, unknown>): Promise<CallToolResult> {
    try {
      const input = DescribeToolsToolInputSchema.parse(rawInput);
      const { toolNames } = input;

      if (!toolNames || toolNames.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: 'No tool names provided. Please specify at least one tool name.',
            },
          ],
          isError: true,
        };
      }

      let lookup = await this.runLookups(toolNames, await this.definitionsCacheService.getServerDefinitions());

      if (lookup.notFoundItems.length > 0) {
        this.definitionsCacheService.clearLiveCache();
        await this.definitionsCacheService.collectForCache();
        lookup = await this.runLookups(toolNames, await this.definitionsCacheService.getServerDefinitions());
      }

      const { foundTools, foundSkills, notFoundItems } = lookup;

      // Build response with proper typing
      if (foundTools.length === 0 && foundSkills.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: `None of the requested tools/skills found.\nRequested: ${toolNames.join(', ')}\nUse describe_tools to see available tools and skills.`,
            },
          ],
          isError: true,
        };
      }

      const result: DescribeToolsResult = {};
      const nextSteps: string[] = [];

      if (foundTools.length > 0) {
        result.tools = foundTools;
        nextSteps.push(
          'For MCP tools: Use the use_tool function with toolName and toolArgs based on the inputSchema above.',
        );
      }

      if (foundSkills.length > 0) {
        result.skills = foundSkills;
        nextSteps.push(`For skill, just follow skill's description to continue.`);
      }

      if (nextSteps.length > 0) {
        result.nextSteps = nextSteps;
      }

      if (notFoundItems.length > 0) {
        result.notFound = notFoundItems;
        result.warnings = [`Items not found: ${notFoundItems.join(', ')}`];
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: 'text',
            text: `Error describing tools: ${error instanceof Error ? error.message : 'Unknown error'}`,
          },
        ],
        isError: true,
      };
    }
  }
}
