/**
 * List Tools Command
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
import { DefinitionsCacheService } from '../services';
import { createStdioSafeLogger, type LoggerLike } from '../services/logger';
import { collectConfigPath } from '../utils';
import { withConnectedCommandContext } from './bootstrap';

interface SearchToolsOptions {
  config?: string | string[];
  server?: string;
  capability?: string;
  json: boolean;
  definitionsCache?: string;
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function printSearchResults(result: {
  servers: Array<{
    server: string;
    capabilities?: string[];
    summary?: string;
    tools: Array<{ name: string; description?: string; capabilities?: string[] }>;
  }>;
}): void {
  for (const server of result.servers) {
    console.log(`\n${server.server}:`);
    if (server.capabilities && server.capabilities.length > 0) {
      console.log(`  capabilities: ${server.capabilities.join(', ')}`);
    }
    if (server.summary) {
      console.log(`  summary: ${server.summary}`);
    }
    if (server.tools.length === 0) {
      console.log('  no tools');
      continue;
    }

    for (const tool of server.tools) {
      const capabilitySummary =
        tool.capabilities && tool.capabilities.length > 0 ? ` [${tool.capabilities.join(', ')}]` : '';
      console.log(`  - ${tool.name}${capabilitySummary}`);
      if (tool.description) {
        console.log(`    ${tool.description}`);
      }
    }
  }
}

export function createSearchToolsCommand(
  host?: ProxyHostService,
  logger: LoggerLike = createStdioSafeLogger(),
): Command {
  return new Command('search-tools')
    .description('Search proxied MCP tools by capability or server')
    .option(
      '-c, --config <path>',
      'Path to MCP server configuration file (repeatable; later files override earlier ones)',
      collectConfigPath,
    )
    .option('-s, --server <name>', 'Filter by server name')
    .option('--capability <name>', 'Filter by capability tag, summary, tool name, or description')
    .option('--definitions-cache <path>', 'Path to definitions cache file')
    .option('-j, --json', 'Output as JSON', false)
    .action(async (options: SearchToolsOptions): Promise<void> => {
      try {
        await withConnectedCommandContext(
          { ...options, host },
          async ({ container, config, clientManager, configFilePaths }) => {
            clientManager.registerServerConfigs(config.mcpServers);

            const cachePath =
              options.definitionsCache || DefinitionsCacheService.getDefaultCachePath(configFilePaths, host);
            let cacheData;
            try {
              cacheData = await DefinitionsCacheService.readFromFile(cachePath, host);
            } catch (error) {
              if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) {
                logger.warn('Cannot read the tool definitions cache; discovering tools directly.');
              }
              cacheData = undefined;
            }

            const definitionsCacheService = container.createDefinitionsCacheService(clientManager, undefined, {
              cacheData,
            });
            const tool = container.createSearchListToolsTool(clientManager, definitionsCacheService);
            const result = await tool.execute({
              capability: options.capability,
              serverName: options.server,
            });
            const textBlock = result.content.find((content) => content.type === 'text');
            const parsed = textBlock?.type === 'text' ? JSON.parse(textBlock.text) : { servers: [] };

            if (options.json) {
              console.log(JSON.stringify(parsed, null, 2));
            } else {
              if (!parsed.servers || parsed.servers.length === 0) {
                throw new Error('No tools matched the requested filters');
              }
              printSearchResults(parsed);
            }
          },
        );
      } catch (error) {
        logger.error(`Error executing search-tools: ${toErrorMessage(error)}`);
        requireProxyHost(host).process.exit(1);
      }
    });
}

export const searchToolsCommand = createSearchToolsCommand();
