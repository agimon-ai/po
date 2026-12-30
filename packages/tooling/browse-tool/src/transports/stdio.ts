/**
 * STDIO Transport
 *
 * DESIGN PATTERNS:
 * - Transport handler pattern implementing TransportHandler interface
 * - Standard I/O based communication for CLI usage
 *
 * CODING STANDARDS:
 * - Initialize server and transport properly
 * - Handle cleanup on shutdown with stop() method
 * - Use async/await for all operations
 *
 * AVOID:
 * - Forgetting to close transport on shutdown
 * - Missing error handling for connection failures
 */

import type { Server } from '@modelcontextprotocol/server';

import { browseLog } from '../utils/logger.js';
export interface StdioServerHandle {
  close(): Promise<void>;
}

export type ServeStdioFn = (factory: () => Server, options: { legacy: 'reject' }) => StdioServerHandle;

export interface StdioTransportHost {
  readonly serveStdio: ServeStdioFn;
}

import { TransportConnectionError } from '../dataTypes/stdioTransportErrors.js';
import { createTelemetryLogger, type Logger, bindTransportLogger } from '../server/index.js';

/**
 * Stdio transport handler for MCP server
 * Used for command-line and direct integrations
 */
export class StdioTransportHandler {
  private readonly serverFactory: () => Server;
  private readonly canRestart: boolean;
  private handle: StdioServerHandle | null = null;
  private started = false;
  private telemetry?: ReturnType<typeof createTelemetryLogger>;
  private stopping?: Promise<void>;

  private readonly host: StdioTransportHost;

  constructor(
    server: Server | (() => Server),
    private readonly logger?: Logger,
    host?: StdioTransportHost,
  ) {
    if (!host) {
      throw new Error(
        'StdioTransportHost is required; pass a host or import StdioTransportHandler from @agimon-ai/po-browse-tool.',
      );
    }
    this.serverFactory = typeof server === 'function' ? server : () => server;
    this.canRestart = typeof server === 'function';
    this.host = host;
  }

  async start(): Promise<void> {
    if (this.handle || this.stopping) {
      throw new TransportConnectionError({ message: 'MCP stdio transport is already running' });
    }
    if (this.started && !this.canRestart) {
      throw new TransportConnectionError({
        message: 'Cannot restart a preconstructed MCP server; provide a server factory',
      });
    }
    try {
      const logger = this.logger ?? (this.telemetry = createTelemetryLogger());
      this.handle = this.host.serveStdio(() => bindTransportLogger(this.serverFactory(), logger), { legacy: 'reject' });
      this.started = true;
      browseLog.info('browse-tool MCP server started on modern stdio');
    } catch (error) {
      await this.stop();
      const connectionError = new TransportConnectionError({
        message: 'Failed to establish stdio transport connection',
        cause: error,
      });
      browseLog.error(`[${connectionError.code}] ${connectionError.message}. Recovery: ${connectionError.recovery}`);
      throw connectionError;
    }
  }

  async stop(): Promise<void> {
    if (!this.stopping) {
      this.stopping = (async () => {
        try {
          await this.handle?.close();
        } finally {
          this.handle = null;
          await this.telemetry?.shutdown();
          this.telemetry = undefined;
        }
      })().finally(() => {
        this.stopping = undefined;
      });
    }
    await this.stopping;
  }
}
