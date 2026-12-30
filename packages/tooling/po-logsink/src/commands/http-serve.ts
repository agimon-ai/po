/**
 * HTTP Serve Command
 *
 * DESIGN PATTERNS:
 * - Command pattern with Commander for CLI argument parsing
 * - Async/await pattern for asynchronous operations
 * - Error handling pattern with try-catch and proper exit codes
 * - Dependency injection via Effect composition root
 * - Graceful shutdown pattern for SIGINT/SIGTERM
 *
 * CODING STANDARDS:
 * - Use async action handlers for asynchronous operations
 * - Provide clear option descriptions and default values
 * - Handle errors gracefully with process.exit()
 * - Use Commander's .option() for inputs
 * - Implement graceful shutdown for server cleanup
 *
 * AVOID:
 * - Synchronous blocking operations in action handlers
 * - Missing error handling (always use try-catch)
 * - Hardcoded values (use options or environment variables)
 * - Not exiting with appropriate exit codes on errors
 * - Missing signal handlers for shutdown
 */

import { serve } from '@hono/node-server';
import { Command } from 'commander';
import { Layer } from 'effect';

import {
  createContainer,
  HostProcessSamplerServiceTag,
  type LogSinkHost,
  LogSinkHostTag,
  LogRetentionServiceTag,
  LogStorageServiceTag,
} from '../container/index.js';
import { createHttpServer } from '../server/http.js';
import { resolveDatabaseRetentionConfig } from '../services/DatabaseRetentionConfig.js';
import { LOG_SINK_HTTP_CLAIM_TOKEN_ENV } from '../services/HttpServerManager.js';
import type { LogShardStore } from '../services/LogShardStore.js';
import { collectorKey, confirm, fingerprint, registry, registryError } from '../utils/collectorRegistry.js';
import type { LogSinkConfigHost } from '../utils/logSinkConfig.js';
import { addLogSinkOptions, type LogSinkCliOptions, resolveCliLogSinkInstance } from './logSinkOptions.js';

interface HttpServeOptions extends LogSinkCliOptions {
  port?: string;
  dbPath?: string;
  inMemory: boolean;
  dbMaxBytes?: string;
  dbTargetBytes?: string;
  dbRetentionIntervalMs?: string;
  dbRetentionBatchSize?: string;
}

function handleRegistryCleanupError(error: unknown): void {
  console.error('Registry cleanup error:', error);
}

/**
 * Start HTTP server for log ingestion with configurable port, database path, and in-memory mode
 */
export function createHttpServeCommand(
  host?: LogSinkHost,
  configHost?: LogSinkConfigHost,
  shardStore?: LogShardStore,
): Command {
  return addLogSinkOptions(new Command('http-serve'))
    .description('Start HTTP server for log ingestion with configurable port, database path, and in-memory mode')
    .option('-p, --port <port>', 'Port to listen on')
    .option('--db-path <path>', 'Path to SQLite database file')
    .option('--in-memory', 'Use in-memory database (for testing)', false)
    .option('--db-max-bytes <bytes>', 'Maximum SQLite database size before trimming')
    .option('--db-target-bytes <bytes>', 'Target SQLite database size after trimming')
    .option('--db-retention-interval-ms <ms>', 'How often to check database size', String(5 * 60 * 1000))
    .option('--db-retention-batch-size <count>', 'Number of oldest log rows to delete per trim batch', String(1000))
    .action(async (options: HttpServeOptions) => {
      let storage: { disconnect(): Promise<void> } | undefined;
      let unwatch: (() => void) | undefined;
      let stopping = false;
      let owner: Awaited<ReturnType<typeof confirm>> | undefined;
      try {
        if (!host) {
          throw new Error('LogSinkHostTag is required; run via the po-logsink CLI entrypoint or pass a host.');
        }
        const processHost = host.process;
        if (!processHost) {
          throw new Error('LogSinkProcessHost is required; run via the po-logsink CLI entrypoint or pass a host.');
        }
        const logSinkInstance = resolveCliLogSinkInstance(options, undefined, configHost, processHost.env);
        const dbPath = host.path.resolve(options.dbPath ?? logSinkInstance.dbPath);
        const requestedPort = options.port ? Number.parseInt(options.port, 10) : logSinkInstance.port;
        const handoff = processHost.env[LOG_SINK_HTTP_CLAIM_TOKEN_ENV];
        delete processHost.env[LOG_SINK_HTTP_CLAIM_TOKEN_ENV];
        owner = await confirm(
          registry(processHost.env, configHost),
          await collectorKey(logSinkInstance),
          processHost.pid,
          requestedPort,
          handoff,
        );
        const port = owner.port;
        // Ownership is confirmed before SQLite is opened, so losing a startup race
        // cannot create another sampler or retention writer for the same database.
        const container = createContainer(Layer.succeed(LogSinkHostTag, host));
        const logStorageService = container.get(LogStorageServiceTag);
        const logRetentionService = container.get(LogRetentionServiceTag);
        const hostProcessSampler = container.get(HostProcessSamplerServiceTag);
        storage = shardStore ?? logStorageService;
        if (shardStore) {
          if (options.inMemory) throw new Error('Shard rotation requires disk storage');
        } else await logStorageService.initializeDatabase(dbPath, options.inMemory);
        const app = createHttpServer(container, { shardStore, dbPathHash: await fingerprint(dbPath) });

        const server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' });
        if (!shardStore) hostProcessSampler.start();
        const stopDatabaseRetentionMonitor = shardStore
          ? undefined
          : logRetentionService.startSizeRetentionMonitor(
              resolveDatabaseRetentionConfig({
                dbMaxBytes: options.dbMaxBytes,
                dbTargetBytes: options.dbTargetBytes,
                dbRetentionIntervalMs: options.dbRetentionIntervalMs,
                dbRetentionBatchSize: options.dbRetentionBatchSize,
                env: processHost.env,
              }),
            );

        // Graceful shutdown handling
        const shutdown = async () => {
          if (stopping) return;
          stopping = true;
          unwatch?.();
          try {
            await new Promise<void>((resolve) => server.close(() => resolve()));
            if (!shardStore) hostProcessSampler.stop();
            stopDatabaseRetentionMonitor?.();
            await (shardStore ?? logStorageService).disconnect();

            await owner?.release().catch(handleRegistryCleanupError);
            processHost.exit(0);
          } catch (error) {
            console.error('Failed to shut down LogSink HTTP server:', error);
            processHost.exit(1);
          }
        };

        unwatch = await host.httpServer?.watchShutdown(owner.processLeaseId, () => void shutdown());
        // Register signal handlers
        processHost.onSignal('SIGINT', () => void shutdown());
        processHost.onSignal('SIGTERM', () => void shutdown());
      } catch (error) {
        console.error('Failed to start LogSink HTTP server:', registryError(error));
        unwatch?.();
        try {
          await storage?.disconnect();
          await owner?.release();
        } catch (cleanupError) {
          handleRegistryCleanupError(cleanupError);
        }
        host?.process?.exit(1);
      }
    });
}

export const httpServeCommand = createHttpServeCommand();
