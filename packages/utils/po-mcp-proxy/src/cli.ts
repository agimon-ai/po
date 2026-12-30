#!/usr/bin/env node
/**
 * MCP Server Entry Point
 *
 * DESIGN PATTERNS:
 * - CLI pattern with Commander for argument parsing
 * - Command pattern for organizing CLI commands
 * - Transport abstraction for multiple communication methods
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Handle errors gracefully with try-catch
 * - Log important events for debugging
 * - Register all commands in main entry point
 *
 * AVOID:
 * - Hardcoding command logic in index.ts (use separate command files)
 * - Missing error handling for command execution
 */
import { Command } from 'commander';

import packageJson from '../package.json' with { type: 'json' };
import { createNodeProxyHost, isCliEntrypoint } from './bin/nodeHost';

export { createNodeProxyHost };
import {
  createCleanupCommand,
  createDescribeToolsCommand,
  createGetPromptCommand,
  createInitCommand,
  createListPromptsCommand,
  createListResourcesCommand,
  createMcpServeCommand,
  createPrefetchCommand,
  createReadResourceCommand,
  createSearchToolsCommand,
  createStopCommand,
  createUseToolCommand,
} from './commands';
import type { ProxyHostService } from './host';
/**
 * Runs the CLI with an explicitly supplied host service.
 */
export async function runCli(host: ProxyHostService, argv: readonly string[] = host.process.argv): Promise<void> {
  const program = new Command();

  program.name('po-mcp-proxy').description('MCP proxy server package').version(packageJson.version);

  // Add all commands
  program.addCommand(createInitCommand(host));
  program.addCommand(createMcpServeCommand(host));
  program.addCommand(createSearchToolsCommand(host));
  program.addCommand(createDescribeToolsCommand(host));
  program.addCommand(createUseToolCommand(host));
  program.addCommand(createListResourcesCommand(host));
  program.addCommand(createReadResourceCommand(host));
  program.addCommand(createListPromptsCommand(host));
  program.addCommand(createGetPromptCommand(host));
  program.addCommand(createPrefetchCommand(host));
  program.addCommand(createStopCommand(host));
  program.addCommand(createCleanupCommand(host));

  // Parse arguments
  await program.parseAsync([...argv]);
}

if (isCliEntrypoint(import.meta.url)) {
  const host = createNodeProxyHost();
  runCli(host).catch((error) => {
    console.error(`CLI execution failed: ${error instanceof Error ? error.message : String(error)}`);
    host.process.exit(1);
  });
}
