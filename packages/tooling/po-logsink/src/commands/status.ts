/**
 * Status Command
 *
 * Shows status of HTTP server and other diagnostics.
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
 * - Use Commander's .option() for inputs
 *
 * AVOID:
 * - Synchronous blocking operations in action handlers
 * - Missing error handling (always use try-catch)
 * - Hardcoded values (use options or environment variables)
 * - Not exiting with appropriate exit codes on errors
 */

import { Command } from 'commander';
import { Layer } from 'effect';

import packageJson from '../../package.json' with { type: 'json' };
import { createContainer, HttpServerManagerTag, type LogSinkHost, LogSinkHostTag } from '../container/index.js';
import type { LogSinkConfigHost } from '../utils/logSinkConfig.js';
import { addLogSinkOptions, type LogSinkCliOptions, resolveCliLogSinkInstance } from './logSinkOptions.js';

/**
 * Show status of po-logsink services
 */
export function createStatusCommand(host?: LogSinkHost, configHost?: LogSinkConfigHost): Command {
  return addLogSinkOptions(new Command('status'))
    .description('Show status of HTTP server and diagnostics')
    .action(async (options: LogSinkCliOptions) => {
      try {
        if (!host) {
          throw new Error('LogSinkHostTag is required; run via the po-logsink CLI entrypoint or pass a host.');
        }
        console.log('📊 po-logsink Status\n');
        console.log('─'.repeat(50));
        const logSinkInstance = resolveCliLogSinkInstance(options, undefined, configHost, host.process?.env);
        console.log(`CLI Version: ${packageJson.version}`);
        console.log(`Instance: ${logSinkInstance.scope}`);

        // Create container to get HttpServerManager
        const container = createContainer(Layer.succeed(LogSinkHostTag, host));
        const httpServerManager = container.get(HttpServerManagerTag);
        // Get HTTP server status
        const httpStatus = await httpServerManager.getStatus();

        if (httpStatus.running) {
          console.log('HTTP Server: 🟢 Running');
          console.log(`  PID: ${httpStatus.pid}`);
          console.log(`  Port: ${httpStatus.port}`);
          console.log(`  Server Version: ${httpStatus.version ?? 'not reported'}`);
          console.log(`  Health: http://localhost:${httpStatus.port}/health`);
        } else {
          console.log('HTTP Server: 🔴 Not Running');
          if (httpStatus.error) {
            console.log(`  Error: ${httpStatus.error}`);
          }
        }

        console.log('');

        // Try to get database size
        try {
          const dbPath = logSinkInstance.dbPath;
          const stats = await host.statFile(dbPath);
          const sizeInMB = (stats.size / 1024 / 1024).toFixed(2);
          console.log(`Database: ${dbPath} (${sizeInMB} MB)`);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          const code =
            error && typeof error === 'object' && 'code' in error
              ? String((error as { code?: unknown }).code)
              : undefined;
          console.log(
            code === 'ENOENT'
              ? 'Database: Not found or not accessible'
              : `Database: Not found or not accessible (${detail})`,
          );
        }

        console.log('─'.repeat(50));
        host.process?.exit(httpStatus.error?.startsWith('PO_') ? 1 : 0);
      } catch (error) {
        console.error('Error getting status:', error);
        host?.process?.exit(1);
      }
    });
}

export const statusCommand = createStatusCommand();
