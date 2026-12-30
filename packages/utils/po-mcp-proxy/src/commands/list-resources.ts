/**
 * ListResources Command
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
import type { McpResourceInfo } from '../types';
import { collectConfigPath } from '../utils';
import { withConnectedCommandContext } from './bootstrap';

interface ListResourcesOptions {
  config?: string | string[];
  server?: string;
  json: boolean;
}

interface ServerResourceResult {
  serverName: string;
  resources: McpResourceInfo[];
  error: unknown;
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * List all available resources from connected MCP servers
 */
export function createListResourcesCommand(host?: ProxyHostService): Command {
  return new Command('list-resources')
    .description('List all available resources from connected MCP servers')
    .option(
      '-c, --config <path>',
      'Path to MCP server configuration file (repeatable; later files override earlier ones)',
      collectConfigPath,
    )
    .option('-s, --server <name>', 'Filter by server name')
    .option('-j, --json', 'Output as JSON', false)
    .action(async (options: ListResourcesOptions): Promise<void> => {
      try {
        await withConnectedCommandContext({ ...options, host }, async ({ clientManager }) => {
          const clients = options.server
            ? [clientManager.getClient(options.server)].filter((c): c is NonNullable<typeof c> => c !== undefined)
            : clientManager.getAllClients();

          if (options.server && clients.length === 0) {
            throw new Error(`Server "${options.server}" not found`);
          }

          // Collect resources from all servers in parallel
          const resourcesByServer: Record<string, McpResourceInfo[]> = {};

          const resourceResults: ServerResourceResult[] = await Promise.all(
            clients.map(async (client): Promise<ServerResourceResult> => {
              try {
                const resources = await client.listResources();
                return { serverName: client.serverName, resources, error: null };
              } catch (error) {
                const resources: McpResourceInfo[] = [];
                return { serverName: client.serverName, resources, error };
              }
            }),
          );

          for (const { serverName, resources, error } of resourceResults) {
            if (error && !options.json) {
              console.error(`Failed to list resources from ${serverName}: ${toErrorMessage(error)}`);
            }
            resourcesByServer[serverName] = resources;
          }

          // Output results
          if (options.json) {
            console.log(JSON.stringify(resourcesByServer, null, 2));
          } else {
            for (const [serverName, resources] of Object.entries(resourcesByServer)) {
              console.log(`\n${serverName}:`);
              if (resources.length === 0) {
                console.log('  No resources available');
              } else {
                for (const resource of resources) {
                  const label = resource.name ? `${resource.name} (${resource.uri})` : resource.uri;
                  console.log(`  - ${label}${resource.description ? `: ${resource.description}` : ''}`);
                }
              }
            }
          }
        });
      } catch (error) {
        console.error(`Error executing list-resources: ${toErrorMessage(error)}`);
        requireProxyHost(host).process.exit(1);
      }
    });
}

export const listResourcesCommand = createListResourcesCommand();
