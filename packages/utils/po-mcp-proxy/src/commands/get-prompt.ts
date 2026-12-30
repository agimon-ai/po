import { Command } from 'commander';

import { type ProxyHostService, requireProxyHost } from '../host';
import { collectConfigPath } from '../utils';
import { withConnectedCommandContext } from './bootstrap';

interface GetPromptOptions {
  config?: string | string[];
  server?: string;
  args: string;
  json: boolean;
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createGetPromptCommand(host?: ProxyHostService): Command {
  return new Command('get-prompt')
    .description('Get a prompt by name from a connected MCP server')
    .argument('<promptName>', 'Prompt name to fetch')
    .option(
      '-c, --config <path>',
      'Path to MCP server configuration file (repeatable; later files override earlier ones)',
      collectConfigPath,
    )
    .option('-s, --server <name>', 'Server name (required if prompt exists on multiple servers)')
    .option('-a, --args <json>', 'Prompt arguments as JSON string', '{}')
    .option('-j, --json', 'Output as JSON', false)
    .action(async (promptName: string, options: GetPromptOptions): Promise<void> => {
      try {
        let promptArgs: Record<string, unknown> = {};
        try {
          promptArgs = JSON.parse(options.args);
        } catch {
          throw new Error('Invalid JSON in --args');
        }

        await withConnectedCommandContext({ ...options, host }, async ({ clientManager }) => {
          const clients = clientManager.getAllClients();

          if (options.server) {
            const client = clientManager.getClient(options.server);
            if (!client) {
              throw new Error(`Server "${options.server}" not found`);
            }

            const prompt = await client.getPrompt(promptName, promptArgs);
            if (options.json) {
              console.log(JSON.stringify(prompt, null, 2));
            } else {
              for (const message of prompt.messages) {
                const content = message.content;
                if (typeof content === 'object' && content && 'text' in content) {
                  console.log((content as { text: string }).text);
                } else {
                  console.log(JSON.stringify(message, null, 2));
                }
              }
            }
            return;
          }

          const matchingServers: string[] = [];
          await Promise.all(
            clients.map(async (client) => {
              try {
                const prompts = await client.listPrompts();
                if (prompts.some((prompt) => prompt.name === promptName)) {
                  matchingServers.push(client.serverName);
                }
              } catch {}
            }),
          );

          if (matchingServers.length === 0) {
            throw new Error(`Prompt "${promptName}" not found on any connected server`);
          }

          if (matchingServers.length > 1) {
            throw new Error(
              `Prompt "${promptName}" found on multiple servers: ${matchingServers.join(', ')}. Use --server to disambiguate`,
            );
          }

          const client = clientManager.getClient(matchingServers[0]);
          if (!client) {
            throw new Error(`Internal error: Server "${matchingServers[0]}" not connected`);
          }

          const prompt = await client.getPrompt(promptName, promptArgs);
          if (options.json) {
            console.log(JSON.stringify(prompt, null, 2));
          } else {
            for (const message of prompt.messages) {
              const content = message.content;
              if (typeof content === 'object' && content && 'text' in content) {
                console.log((content as { text: string }).text);
              } else {
                console.log(JSON.stringify(message, null, 2));
              }
            }
          }
        });
      } catch (error) {
        console.error(`Error executing get-prompt: ${toErrorMessage(error)}`);
        requireProxyHost(host).process.exit(1);
      }
    });
}

export const getPromptCommand = createGetPromptCommand();
