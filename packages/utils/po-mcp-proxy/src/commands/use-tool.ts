/**
 * Use Tool Command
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
 * - Use Commander'"'"'s .option() and .argument() for inputs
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

interface UseToolOptions {
  config?: string | string[];
  server?: string;
  args: string;
  timeout?: number;
  json: boolean;
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Execute an MCP tool with arguments
 */
export function createUseToolCommand(host?: ProxyHostService): Command {
  return new Command('use-tool')
    .description('Execute an MCP tool with arguments')
    .argument('<toolName>', 'Tool name to execute')
    .option(
      '-c, --config <path>',
      'Path to MCP server configuration file (repeatable; later files override earlier ones)',
      collectConfigPath,
    )
    .option('-s, --server <name>', 'Server name (required if tool exists on multiple servers)')
    .option('-a, --args <json>', 'Tool arguments as JSON string', '{}')
    .option(
      '-t, --timeout <ms>',
      'Request timeout in milliseconds for tool execution (default: 60000)',
      Number.parseInt,
    )
    .option('-j, --json', 'Output as JSON', false)
    .action(async (toolName: string, options: UseToolOptions): Promise<void> => {
      try {
        let toolArgs: Record<string, unknown>;
        try {
          toolArgs = JSON.parse(options.args);
        } catch {
          console.error('Error: Invalid JSON in --args');
          return requireProxyHost(host).process.exit(1);
        }

        await withConnectedCommandContext({ ...options, host }, async ({ container, config, clientManager }) => {
          const clients = clientManager.getAllClients();

          if (options.server) {
            const client = clientManager.getClient(options.server);
            if (!client) {
              throw new Error(`Server "${options.server}" not found`);
            }

            if (!options.json) {
              console.error(`Executing ${toolName} on ${options.server}...`);
            }

            const requestOptions = options.timeout ? { timeout: options.timeout } : undefined;
            const result = await client.callTool(toolName, toolArgs, requestOptions);

            if (options.json) {
              console.log(JSON.stringify(result, null, 2));
            } else {
              console.log('\nResult:');
              if (result.content) {
                for (const content of result.content) {
                  if (content.type === 'text') {
                    console.log(content.text);
                  } else {
                    console.log(JSON.stringify(content, null, 2));
                  }
                }
              }
              if (result.isError) {
                console.error('\n⚠️  Tool execution returned an error');
                requireProxyHost(host).process.exit(1);
              }
            }

            return;
          }

          const searchResults = await Promise.all(
            clients.map(async (client) => {
              try {
                const tools = await client.listTools();
                const hasTool = tools.some((t: { name: string }) => t.name === toolName);
                return { serverName: client.serverName, hasTool, error: null as unknown };
              } catch (error) {
                return { serverName: client.serverName, hasTool: false, error };
              }
            }),
          );

          const matchingServers: string[] = [];
          for (const { serverName, hasTool, error } of searchResults) {
            if (error) {
              if (!options.json) {
                console.error(`Failed to list tools from ${serverName}:`, error);
              }
              continue;
            }
            if (hasTool) {
              matchingServers.push(serverName);
            }
          }

          if (matchingServers.length === 0) {
            const skillPaths = config.skills?.paths || [];

            if (skillPaths.length > 0) {
              try {
                const proc = requireProxyHost(host).process;
                const cwd = proc.env.PROJECT_PATH || proc.cwd();
                const skillService = container.createSkillService(cwd, skillPaths);
                const skillName = toolName.startsWith('skill__') ? toolName.slice('skill__'.length) : toolName;

                const skill = await skillService.getSkill(skillName);
                if (skill) {
                  const result = {
                    content: [
                      {
                        type: 'text',
                        text: skill.content,
                      },
                    ],
                  };

                  if (options.json) {
                    console.log(JSON.stringify(result, null, 2));
                  } else {
                    console.log('\nSkill content:');
                    console.log(skill.content);
                  }

                  return;
                }
              } catch (error) {
                if (!options.json) {
                  console.error(`Failed to lookup skill "${toolName}":`, error);
                }
              }
            }

            throw new Error(`Tool or skill "${toolName}" not found on any connected server or configured skill paths`);
          }

          if (matchingServers.length > 1) {
            throw new Error(`Tool "${toolName}" found on multiple servers: ${matchingServers.join(', ')}`);
          }

          const targetServer = matchingServers[0];
          const client = clientManager.getClient(targetServer);
          if (!client) {
            throw new Error(`Internal error: Server "${targetServer}" not connected`);
          }

          if (!options.json) {
            console.error(`Executing ${toolName} on ${targetServer}...`);
          }

          const requestOptions = options.timeout ? { timeout: options.timeout } : undefined;
          const result = await client.callTool(toolName, toolArgs, requestOptions);

          if (options.json) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            console.log('\nResult:');
            if (result.content) {
              for (const content of result.content) {
                if (content.type === 'text') {
                  console.log(content.text);
                } else {
                  console.log(JSON.stringify(content, null, 2));
                }
              }
            }
            if (result.isError) {
              console.error('\n⚠️  Tool execution returned an error');
              requireProxyHost(host).process.exit(1);
            }
          }
        });
      } catch (error) {
        console.error(`Error executing use-tool: ${toErrorMessage(error)}`);
        requireProxyHost(host).process.exit(1);
      }
    });
}

export const useToolCommand = createUseToolCommand();
