/**
 * ReadResource Command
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
import { createStdioSafeLogger, type LoggerLike } from '../services/logger';
import { collectConfigPath } from '../utils';
import { withConnectedCommandContext } from './bootstrap';

interface ReadResourceOptions {
  config?: string | string[];
  server?: string;
  json: boolean;
}

interface ResourceSearchResult {
  serverName: string;
  hasResource: boolean;
  error: unknown;
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Read a resource by URI from a connected MCP server
 */
export function createReadResourceCommand(
  host?: ProxyHostService,
  logger: LoggerLike = createStdioSafeLogger(),
): Command {
  return new Command('read-resource')
    .description('Read a resource by URI from a connected MCP server')
    .argument('<uri>', 'Resource URI to read')
    .option(
      '-c, --config <path>',
      'Path to MCP server configuration file (repeatable; later files override earlier ones)',
      collectConfigPath,
    )
    .option('-s, --server <name>', 'Server name (required if resource exists on multiple servers)')
    .option('-j, --json', 'Output as JSON', false)
    .action(async (uri: string, options: ReadResourceOptions): Promise<void> => {
      try {
        await withConnectedCommandContext({ ...options, host }, async ({ clientManager }) => {
          const clients = clientManager.getAllClients();

          // If server is specified, read directly from that server
          if (options.server) {
            const client = clientManager.getClient(options.server);
            if (!client) {
              throw new Error(`Server "${options.server}" not found`);
            }

            if (!options.json) {
              logger.debug(`Reading ${uri} from ${options.server}...`);
            }

            const result = await client.readResource(uri);

            if (options.json) {
              console.log(JSON.stringify(result, null, 2));
            } else {
              for (const content of result.contents) {
                if ('text' in content) {
                  console.log(content.text);
                } else {
                  console.log(JSON.stringify(content, null, 2));
                }
              }
            }

            return;
          }

          // Search for the resource across all servers in parallel
          const searchResults = await Promise.all(
            clients.map(async (client): Promise<ResourceSearchResult> => {
              try {
                const resources = await client.listResources();
                const hasResource = resources.some((r): boolean => r.uri === uri);
                return { serverName: client.serverName, hasResource, error: null };
              } catch (error) {
                return { serverName: client.serverName, hasResource: false, error };
              }
            }),
          );

          const matchingServers: string[] = [];
          for (const { serverName, hasResource, error } of searchResults) {
            if (error) {
              // Always log to stderr — does not corrupt JSON stdout
              logger.error(`Failed to list resources from ${serverName}: ${toErrorMessage(error)}`);
              continue;
            }
            if (hasResource) {
              matchingServers.push(serverName);
            }
          }

          if (matchingServers.length === 0) {
            throw new Error(`Resource "${uri}" not found on any connected server`);
          }

          if (matchingServers.length > 1) {
            throw new Error(
              `Resource "${uri}" found on multiple servers: ${matchingServers.join(', ')}. Use --server to disambiguate`,
            );
          }

          const targetServer = matchingServers[0];
          const client = clientManager.getClient(targetServer);

          if (!client) {
            throw new Error(`Internal error: Server "${targetServer}" not connected`);
          }

          if (!options.json) {
            logger.debug(`Reading ${uri} from ${targetServer}...`);
          }

          const result = await client.readResource(uri);

          if (options.json) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            for (const content of result.contents) {
              if ('text' in content) {
                console.log(content.text);
              } else {
                console.log(JSON.stringify(content, null, 2));
              }
            }
          }
        });
      } catch (error) {
        logger.error(`Error executing read-resource: ${toErrorMessage(error)}`);
        requireProxyHost(host).process.exit(1);
      }
    });
}

export const readResourceCommand = createReadResourceCommand();
