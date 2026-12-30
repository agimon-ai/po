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

import { createNodeLogSinkConfigHost, createNodeLogSinkHost, readPackageVersion } from './bin/nodeHost.js';
import { createHttpServeCommand } from './commands/http-serve.js';
import { createLogsCommand } from './commands/logs.js';
import { createMcpServeCommand } from './commands/mcp-serve.js';
import { createMetricsCommand } from './commands/metrics.js';
import { createPortCommand } from './commands/port.js';
import { createStartCommand } from './commands/start.js';
import { createStatusCommand } from './commands/status.js';
import { createStopCommand } from './commands/stop.js';

/**
 * Main entry point
 */
async function main() {
  const version = await readPackageVersion(import.meta.url);
  const program = new Command();

  program.name('po-logsink').description('Log sink MCP server with HTTP ingestion and AI analysis').version(version);

  const host = createNodeLogSinkHost();
  const configHost = createNodeLogSinkConfigHost();
  const startCommand = createStartCommand(host, configHost);
  const stopCommand = createStopCommand(host, configHost);
  const statusCommand = createStatusCommand(host, configHost);
  const portCommand = createPortCommand(configHost, host.process);
  const httpServeCommand = createHttpServeCommand(host, configHost);
  const mcpServeCommand = createMcpServeCommand(host, configHost);
  const logsCommand = createLogsCommand(host, configHost);
  const metricsCommand = createMetricsCommand(undefined, host, configHost);

  // Add all commands
  program.addCommand(startCommand);
  program.addCommand(stopCommand);
  program.addCommand(statusCommand);
  program.addCommand(portCommand);
  program.addCommand(httpServeCommand);
  program.addCommand(mcpServeCommand);
  program.addCommand(logsCommand);
  program.addCommand(metricsCommand);
  // Parse arguments
  await program.parseAsync(process.argv);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
