/**
 * MCP Serve Command
 *
 * DESIGN PATTERNS:
 * - Command pattern with Commander for CLI argument parsing
 * - Graceful shutdown pattern with signal handling
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Implement proper error handling with try-catch blocks
 * - Handle process signals for graceful shutdown
 * - Provide clear CLI options and help messages
 *
 * AVOID:
 * - Hardcoded configuration values (use CLI options or environment variables)
 * - Missing error handling for transport startup
 * - Not cleaning up resources on shutdown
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
import { createServer } from '../server';
import { StdioTransportHandler } from '../transports/stdio';
import { registerProcess, fingerprint, registry, registryError } from '../utils/collectorRegistry.js';
import type { LogSinkConfigHost } from '../utils/logSinkConfig.js';
import { addLogSinkOptions, type LogSinkCliOptions, resolveCliLogSinkInstance } from './logSinkOptions.js';

interface McpServeOptions extends LogSinkCliOptions {
  cleanup: boolean;
  dbPath?: string;
  inMemory: boolean;
  dbMaxBytes?: string;
  dbTargetBytes?: string;
  dbRetentionIntervalMs?: string;
  dbRetentionBatchSize?: string;
}

/**
 * MCP Serve command - starts MCP server with stdio transport
 */
export function createMcpServeCommand(
  host?: LogSinkHost,
  configHost?: LogSinkConfigHost,
  logger: { warn(message: string): void; error(message: string, error?: unknown): void } = console,
): Command {
  return addLogSinkOptions(new Command('mcp-serve'))
    .option('--cleanup', 'Stop HTTP server on MCP server shutdown', false)
    .option('--db-path <path>', 'Path to SQLite database file')
    .option('--in-memory', 'Use in-memory database (for testing)', false)
    .option('--db-max-bytes <bytes>', 'Maximum SQLite database size before trimming')
    .option('--db-target-bytes <bytes>', 'Target SQLite database size after trimming')
    .option('--db-retention-interval-ms <ms>', 'How often to check database size', String(5 * 60 * 1000))
    .option('--db-retention-batch-size <count>', 'Number of oldest log rows to delete per trim batch', String(1000))
    .action(async (options: McpServeOptions) => {
      let storage: { disconnect(): Promise<void> } | undefined;
      let processLease: Awaited<ReturnType<typeof registerProcess>> | undefined;
      try {
        const processHost = host?.process;
        if (!processHost) {
          throw new Error('LogSinkProcessHost is required; run via the po-logsink CLI entrypoint or pass a host.');
        }
        const logSinkInstance = resolveCliLogSinkInstance(options, undefined, configHost, processHost.env);
        const dbPath = options.dbPath ?? logSinkInstance.dbPath;

        // Create container for HTTP server coordination
        const container = createContainer(host ? Layer.succeed(LogSinkHostTag, host) : undefined);
        const logStorageService = container.get(LogStorageServiceTag);
        storage = logStorageService;
        const sharedReader = logSinkInstance.scope === 'global' && !options.inMemory;
        const httpServerManager = container.get(HttpServerManagerTag);

        // The HTTP daemon is the sole sampler and retention owner. Forward any
        // overrides through its inherited environment instead of starting another
        // retention writer in every stdio client.
        if (options.dbMaxBytes) processHost.env.LOG_SINK_DB_MAX_BYTES = options.dbMaxBytes;
        if (options.dbTargetBytes) processHost.env.LOG_SINK_DB_TARGET_BYTES = options.dbTargetBytes;
        if (options.dbRetentionIntervalMs) {
          processHost.env.LOG_SINK_DB_RETENTION_INTERVAL_MS = options.dbRetentionIntervalMs;
        }
        if (options.dbRetentionBatchSize) {
          processHost.env.LOG_SINK_DB_RETENTION_BATCH_SIZE = options.dbRetentionBatchSize;
        }

        processLease = await registerProcess(
          registry(processHost.env, configHost),
          'stdio:' + (await fingerprint(logSinkInstance.processRepositoryPath + ':' + processHost.pid)),
          processHost.pid,
        );
        if (!sharedReader) await logStorageService.initializeDatabase(dbPath, options.inMemory);

        // Start MCP stdio transport immediately so the proxy handshake is not
        // blocked by the HTTP server startup (which can take 4+ seconds).
        const handler = new StdioTransportHandler(
          () => createServer(container, { telemetryHost: host?.telemetry }),
          host?.stdio,
        );
        // Kick off HTTP server in the background , log ingestion will be available
        // once it's up, but the MCP handshake is not delayed by it.
        const httpStatusPromise = httpServerManager.ensureRunning(undefined, dbPath);
        if (sharedReader) {
          // Only the global collector may create or migrate the telemetry database.
          await httpStatusPromise;
          await logStorageService.openReadOnlyDatabase(dbPath);
        }
        let stopHealthMonitor: (() => void) | undefined;
        let shuttingDown = false;
        httpStatusPromise
          .then((status) => {
            // ensureRunning can land after shutdown began; starting the monitor
            // then would resurrect the daemon on the way out.
            if (status.running && !shuttingDown) {
              stopHealthMonitor = httpServerManager.startHealthMonitor(dbPath, undefined, logger);
            }
          })
          .catch((error: unknown) => {
            logger.error('Failed to start HTTP server health monitor:', error);
          });

        // Enhanced shutdown for stdio transport
        const shutdown = async (reason: string) => {
          if (shuttingDown) {
            return;
          }
          // Set before anything else so the health monitor cannot be started, or
          // restart the daemon, while we are tearing down.
          shuttingDown = true;
          logger.error(`\nReceived ${reason}, shutting down gracefully...`);
          try {
            stopHealthMonitor?.();
            await handler.stop();

            // Stop HTTP server if --cleanup flag is set
            if (options.cleanup) {
              const httpStatus = await httpStatusPromise.catch((error: unknown) => {
                logger.error('Failed to read HTTP server status during shutdown:', error);
                return { running: false };
              });
              if (httpStatus.running) {
                await httpServerManager.stop();
                logger.error('HTTP server stopped');
              }
            }

            await logStorageService.disconnect();
            await processLease?.release();
            processHost.exit(0);
          } catch (error) {
            logger.error('Error during shutdown:', error);
            processHost.exit(1);
          }
        };

        processHost.onSignal('SIGINT', () => void shutdown('SIGINT'));
        processHost.onSignal('SIGTERM', () => void shutdown('SIGTERM'));

        // A SIGKILLed client sends no signal, it just closes the pipe. The MCP SDK
        // transport does not act on that, so without these listeners this process
        // outlives every client it ever had. Watching stdin directly keeps the exit
        // independent of what the SDK chooses to surface.
        processHost.onStdinEvent('end', () => void shutdown('stdin EOF'));
        processHost.onStdinEvent('close', () => void shutdown('stdin close'));

        await handler.start();
      } catch (error) {
        try {
          await storage?.disconnect();
          await processLease?.release();
        } catch (releaseError) {
          logger.error('Failed to release process lease:', releaseError);
        }
        logger.error('Failed to start MCP server:', registryError(error));
        host?.process?.exit(1);
      }
    });
}

export const mcpServeCommand = createMcpServeCommand();
