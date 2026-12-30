/**
 * Start Command
 *
 * Unified command to start HTTP and/or MCP servers with singleton coordination.
 *
 * DESIGN PATTERNS:
 * - Command pattern with Commander for CLI argument parsing
 * - Async/await pattern for asynchronous operations
 * - Error handling pattern with try-catch and proper exit codes
 * - Graceful shutdown pattern with signal handling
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

import {
  createContainer,
  HttpServerManagerTag,
  type LogSinkHost,
  LogSinkHostTag,
  LogStorageServiceTag,
} from '../container/index.js';
import { createServer } from '../server/index.js';
import { StdioTransportHandler } from '../transports/stdio.js';
import { registerProcess, fingerprint, registry, registryError } from '../utils/collectorRegistry.js';
import type { LogSinkConfigHost } from '../utils/logSinkConfig.js';
import { addLogSinkOptions, type LogSinkCliOptions, resolveCliLogSinkInstance } from './logSinkOptions.js';

interface StartOptions extends LogSinkCliOptions {
  mcpOnly: boolean;
  httpOnly: boolean;
  port?: string;
  dbPath?: string;
  inMemory: boolean;
  dbMaxBytes?: string;
  dbTargetBytes?: string;
  dbRetentionIntervalMs?: string;
  dbRetentionBatchSize?: string;
}

/**
 * Start HTTP and/or MCP servers
 */
export function createStartCommand(host?: LogSinkHost, configHost?: LogSinkConfigHost): Command {
  return addLogSinkOptions(new Command('start'))
    .option('--mcp-only', 'Start only the MCP server (stdio transport)', false)
    .option('--http-only', 'Start only the HTTP server', false)
    .option('-p, --port <port>', 'Port for HTTP server')
    .option('--db-path <path>', 'Path to SQLite database file')
    .option('--in-memory', 'Use in-memory database (for testing)', false)
    .option('--db-max-bytes <bytes>', 'Maximum SQLite database size before trimming')
    .option('--db-target-bytes <bytes>', 'Target SQLite database size after trimming')
    .option('--db-retention-interval-ms <ms>', 'How often to check database size', String(5 * 60 * 1000))
    .option('--db-retention-batch-size <count>', 'Number of oldest log rows to delete per trim batch', String(1000))
    .action(async (options: StartOptions) => {
      let storage: { disconnect(): Promise<void> } | undefined;
      let processLease: Awaited<ReturnType<typeof registerProcess>> | undefined;
      try {
        const processHost = host?.process;
        if (!processHost) {
          throw new Error('LogSinkProcessHost is required; run via the po-logsink CLI entrypoint or pass a host.');
        }
        const logSinkInstance = resolveCliLogSinkInstance(options, undefined, configHost, processHost.env);
        const dbPath = options.dbPath ?? logSinkInstance.dbPath;

        if (options.dbMaxBytes) processHost.env.LOG_SINK_DB_MAX_BYTES = options.dbMaxBytes;
        if (options.dbTargetBytes) processHost.env.LOG_SINK_DB_TARGET_BYTES = options.dbTargetBytes;
        if (options.dbRetentionIntervalMs)
          processHost.env.LOG_SINK_DB_RETENTION_INTERVAL_MS = options.dbRetentionIntervalMs;
        if (options.dbRetentionBatchSize)
          processHost.env.LOG_SINK_DB_RETENTION_BATCH_SIZE = options.dbRetentionBatchSize;
        // Create service container
        const container = createContainer(host ? Layer.succeed(LogSinkHostTag, host) : undefined);

        const port = options.port ? Number.parseInt(options.port, 10) : logSinkInstance.port;
        const startHttp = !options.mcpOnly;
        const startMcp = !options.httpOnly;
        // HTTP-only launchers delegate storage to the collector child. Opening
        // it here needlessly repeats migrations and can block healthy attach.
        const logStorageService = startMcp ? container.get(LogStorageServiceTag) : undefined;
        storage = logStorageService;
        const sharedReader = logSinkInstance.scope === 'global' && !options.inMemory;
        if (startMcp)
          processLease = await registerProcess(
            registry(processHost.env, configHost),
            'stdio:' + (await fingerprint(logSinkInstance.processRepositoryPath + ':' + processHost.pid)),
            processHost.pid,
          );
        if (logStorageService && !sharedReader) await logStorageService.initializeDatabase(dbPath, options.inMemory);
        // STDIO MCP reserves stdout for JSON-RPC; keep ordinary human-facing
        // status on stdout only when starting the HTTP-only command.
        const reportStatus = (message: string): void => {
          if (startMcp) {
            console.error(message);
            return;
          }
          console.log(message);
        };

        reportStatus('🚀 Starting po-logsink services...');
        reportStatus(`   Instance: ${logSinkInstance.scope}`);
        reportStatus(`   Database: ${options.inMemory ? 'In-Memory' : dbPath}`);

        // Start HTTP server if requested
        if (startHttp) {
          const httpServerManager = container.get(HttpServerManagerTag);
          const httpStatus = await httpServerManager.ensureRunning(port, dbPath);

          if (httpStatus.running) {
            reportStatus(`✓ HTTP Server: Running on http://localhost:${httpStatus.port} (PID: ${httpStatus.pid})`);
            reportStatus(`  Health check: http://localhost:${httpStatus.port}/health`);
            reportStatus(`  Log ingestion: POST http://localhost:${httpStatus.port}/logs`);
          } else {
            console.error(`✗ HTTP Server failed to start: ${httpStatus.error}`);
            if (!startMcp) {
              processHost.exit(1);
            }
          }
        }

        // Start MCP server if requested
        if (startMcp) {
          if (sharedReader) await logStorageService?.openReadOnlyDatabase(dbPath);
          reportStatus('✓ MCP Server: Starting with stdio transport...');

          const handler = new StdioTransportHandler(
            () => createServer(container, { telemetryHost: host?.telemetry }),
            host?.stdio,
          );
          await handler.start();

          reportStatus('✓ MCP Server: Ready for connections');

          // EOF and signals can arrive together. Join the MCP telemetry drain once.
          let shuttingDown = false;
          const shutdown = async (signal: string) => {
            if (shuttingDown) return;
            shuttingDown = true;
            reportStatus(`\n\n${signal} received. Shutting down gracefully...`);

            try {
              // Stop MCP server
              await handler.stop();
              reportStatus('✓ MCP server stopped');

              // Global collectors outlive individual MCP borrowers.
              if (startHttp && logSinkInstance.scope !== 'global') {
                const httpServerManager = container.get(HttpServerManagerTag);
                await httpServerManager.stop();
                reportStatus('✓ HTTP server stopped');
              }

              // Disconnect from database
              await logStorageService?.disconnect();
              reportStatus('✓ Database disconnected');

              await processLease?.release();
              reportStatus('✓ Process registry entry released');

              reportStatus('Goodbye! 👋');
              processHost.exit(0);
            } catch (error) {
              console.error('Error during shutdown:', error);
              processHost.exit(1);
            }
          };

          // Register signal handlers
          processHost.onSignal('SIGINT', () => void shutdown('SIGINT'));
          processHost.onSignal('SIGTERM', () => void shutdown('SIGTERM'));
          processHost.onStdinEvent('end', () => void shutdown('stdin EOF'));
          processHost.onStdinEvent('close', () => void shutdown('stdin close'));

          reportStatus('\nPress Ctrl+C to stop the server');
        } else {
          // HTTP-only mode - no need to keep process running
          reportStatus('\n✓ HTTP server started in background');
          reportStatus('Use "po-logsink stop" to stop the HTTP server');
          processHost.exit(0);
        }
      } catch (error) {
        if (processLease) {
          try {
            await storage?.disconnect();
            await processLease.release();
          } catch (cleanupError) {
            console.error('Failed to close MCP storage:', registryError(cleanupError));
          }
        }
        console.error('Error starting services:', registryError(error));
        host?.process?.exit(1);
      }
    });
}

export const startCommand = createStartCommand();
