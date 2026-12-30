import { Command } from 'commander';

import { type ProxyHostService, requireProxyHost } from '../host';
import type { McpPromptInfo } from '../types';
import { collectConfigPath } from '../utils';
import { withConnectedCommandContext } from './bootstrap';

interface ListPromptsOptions {
  config?: string | string[];
  server?: string;
  json: boolean;
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createListPromptsCommand(host?: ProxyHostService): Command {
  return new Command('list-prompts')
    .description('List all available prompts from connected MCP servers')
    .option(
      '-c, --config <path>',
      'Path to MCP server configuration file (repeatable; later files override earlier ones)',
      collectConfigPath,
    )
    .option('-s, --server <name>', 'Filter by server name')
    .option('-j, --json', 'Output as JSON', false)
    .action(async (options: ListPromptsOptions): Promise<void> => {
      try {
        await withConnectedCommandContext({ ...options, host }, async ({ clientManager }) => {
          const clients = options.server
            ? [clientManager.getClient(options.server)].filter(
                (client): client is NonNullable<typeof client> => client !== undefined,
              )
            : clientManager.getAllClients();

          if (options.server && clients.length === 0) {
            throw new Error(`Server "${options.server}" not found`);
          }

          const promptsByServer: Record<string, McpPromptInfo[]> = {};
          await Promise.all(
            clients.map(async (client) => {
              try {
                promptsByServer[client.serverName] = await client.listPrompts();
              } catch {
                promptsByServer[client.serverName] = [];
              }
            }),
          );

          if (options.json) {
            console.log(JSON.stringify(promptsByServer, null, 2));
          } else {
            for (const [serverName, prompts] of Object.entries(promptsByServer)) {
              console.log(`\n${serverName}:`);
              if (prompts.length === 0) {
                console.log('  No prompts available');
                continue;
              }

              for (const prompt of prompts) {
                console.log(`  - ${prompt.name}: ${prompt.description || 'No description'}`);
                if (prompt.arguments && prompt.arguments.length > 0) {
                  const args = prompt.arguments
                    .map((arg) => `${arg.name}${arg.required ? ' (required)' : ''}`)
                    .join(', ');
                  console.log(`    args: ${args}`);
                }
              }
            }
          }
        });
      } catch (error) {
        console.error(`Error executing list-prompts: ${toErrorMessage(error)}`);
        requireProxyHost(host).process.exit(1);
      }
    });
}

export const listPromptsCommand = createListPromptsCommand();
