/**
 * Describe Tools Command
 *
 * DESIGN PATTERNS:
 * - Command pattern with Commander for CLI argument parsing
 * - Async/await pattern for asynchronous operations
 * - Error handling pattern with try-catch and proper exit codes
 *
 * CODING STANDARDS:
 * - Use async action handlers for asynchronous operations
 * - Provide clear option descriptions and default values
 * - Handle errors gracefully with process.exit()
 * - Log progress and errors to console
 * - Use Commander's .option() and .argument() for inputs
 *
 * AVOID:
 * - Synchronous blocking operations in action handlers
 * - Missing error handling (always use try-catch)
 * - Hardcoded values (use options or environment variables)
 * - Not exiting with appropriate exit codes on errors
 */

import { Command } from 'commander';

import { type ProxyHostService, requireProxyHost } from '../host';
import { collectConfigPath } from '../utils';
import { withConnectedCommandContext } from './bootstrap';

interface DescribeToolsOptions {
  config?: string | string[];
  server?: string;
  json: boolean;
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Describe specific MCP tools
 */
export function createDescribeToolsCommand(host?: ProxyHostService): Command {
  return new Command('describe-tools')
    .description('Describe specific MCP tools')
    .argument('<toolNames...>', 'Tool names to describe')
    .option(
      '-c, --config <path>',
      'Path to MCP server configuration file (repeatable; later files override earlier ones)',
      collectConfigPath,
    )
    .option('-s, --server <name>', 'Filter by server name')
    .option('-j, --json', 'Output as JSON', false)
    .action(async (toolNames: string[], options: DescribeToolsOptions): Promise<void> => {
      try {
        await withConnectedCommandContext({ ...options, host }, async ({ container, config, clientManager }) => {
          const clients = options.server
            ? [clientManager.getClient(options.server)].filter(
                (client): client is NonNullable<typeof client> => client !== undefined,
              )
            : clientManager.getAllClients();

          if (options.server && clients.length === 0) {
            throw new Error(`Server "${options.server}" not found`);
          }

          // Initialize skill service if skills are configured
          const proc = requireProxyHost(host).process;
          const cwd = proc.env.PROJECT_PATH || proc.cwd();
          const skillPaths = config.skills?.paths || [];
          const skillService = skillPaths.length > 0 ? container.createSkillService(cwd, skillPaths) : undefined;

          // Search for tools and skills
          const foundTools: Array<{
            server: string;
            name: string;
            description?: string;
            inputSchema: unknown;
          }> = [];
          const foundSkills: Array<{
            name: string;
            location: string;
            instructions: string;
          }> = [];
          const notFoundTools: string[] = [...toolNames];

          const toolResults = await Promise.all(
            clients.map(async (client) => {
              try {
                const tools = await client.listTools();
                return { client, tools, error: null as unknown };
              } catch (error) {
                return {
                  client,
                  tools: [] as Array<{ name: string; description?: string; inputSchema: unknown }>,
                  error,
                };
              }
            }),
          );

          for (const { client, tools, error } of toolResults) {
            if (error) {
              if (!options.json) {
                console.error(`Failed to list tools from ${client.serverName}:`, error);
              }
              continue;
            }

            for (const toolName of toolNames) {
              const tool = tools.find((entry) => entry.name === toolName);
              if (tool) {
                foundTools.push({
                  server: client.serverName,
                  name: tool.name,
                  description: tool.description,
                  inputSchema: tool.inputSchema,
                });

                const idx = notFoundTools.indexOf(toolName);
                if (idx > -1) {
                  notFoundTools.splice(idx, 1);
                }
              }
            }
          }

          if (skillService && notFoundTools.length > 0) {
            const skillResults = await Promise.all(
              [...notFoundTools].map(async (toolName) => {
                const skillName = toolName.startsWith('skill__') ? toolName.slice('skill__'.length) : toolName;
                const skill = await skillService.getSkill(skillName);
                return { toolName, skill };
              }),
            );

            for (const { toolName, skill } of skillResults) {
              if (skill) {
                foundSkills.push({
                  name: skill.name,
                  location: skill.basePath,
                  instructions: skill.content,
                });

                const idx = notFoundTools.indexOf(toolName);
                if (idx > -1) {
                  notFoundTools.splice(idx, 1);
                }
              }
            }
          }

          const nextSteps: string[] = [];
          if (foundTools.length > 0) {
            nextSteps.push(
              'For MCP tools: Use the use_tool function with toolName and toolArgs based on the inputSchema above.',
            );
          }
          if (foundSkills.length > 0) {
            nextSteps.push(`For skill, just follow skill's description to continue.`);
          }

          if (options.json) {
            const result: Record<string, unknown> = {};
            if (foundTools.length > 0) {
              result.tools = foundTools;
            }
            if (foundSkills.length > 0) {
              result.skills = foundSkills;
            }
            if (nextSteps.length > 0) {
              result.nextSteps = nextSteps;
            }
            if (notFoundTools.length > 0) {
              result.notFound = notFoundTools;
            }
            console.log(JSON.stringify(result, null, 2));
          } else {
            if (foundTools.length > 0) {
              console.log('\nFound tools:\n');
              for (const tool of foundTools) {
                console.log(`Server: ${tool.server}`);
                console.log(`Tool: ${tool.name}`);
                console.log(`Description: ${tool.description || 'No description'}`);
                console.log('Input Schema:');
                console.log(JSON.stringify(tool.inputSchema, null, 2));
                console.log('');
              }
            }

            if (foundSkills.length > 0) {
              console.log('\nFound skills:\n');
              for (const skill of foundSkills) {
                console.log(`Skill: ${skill.name}`);
                console.log(`Location: ${skill.location}`);
                console.log(`Instructions:\n${skill.instructions}`);
                console.log('');
              }
            }

            if (nextSteps.length > 0) {
              console.log('\nNext steps:');
              for (const step of nextSteps) {
                console.log(`  • ${step}`);
              }
              console.log('');
            }

            if (notFoundTools.length > 0) {
              console.error(`\nTools/skills not found: ${notFoundTools.join(', ')}`);
            }

            if (foundTools.length === 0 && foundSkills.length === 0) {
              console.error('No tools or skills found');
              requireProxyHost(host).process.exit(1);
            }
          }
        });
      } catch (error) {
        console.error(`Error executing describe-tools: ${toErrorMessage(error)}`);
        requireProxyHost(host).process.exit(1);
      }
    });
}

export const describeToolsCommand = createDescribeToolsCommand();
