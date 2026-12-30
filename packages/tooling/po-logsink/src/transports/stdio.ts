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

import { closeOwnedServer } from '../server/index.js';
import type { TransportHandler } from '../types/index.js';

export interface StdioServerHandle {
  close(): Promise<void>;
}

export type ServeStdioFn = (factory: () => Server, options: { legacy: 'reject' }) => StdioServerHandle;

export interface StdioTransportHost {
  readonly serveStdio: ServeStdioFn;
}
/**
 * Stdio transport handler for MCP server
 * Used for command-line and direct integrations
 */
export class StdioTransportHandler implements TransportHandler {
  private readonly createServer: () => Server;
  private readonly canRestart: boolean;
  private readonly host: StdioTransportHost;
  private handle: StdioServerHandle | null = null;
  private started = false;
  private activeServer?: Server;
  private stopping?: Promise<void>;

  /** A factory supports restart; a previously constructed Server is one-shot. */
  constructor(server: Server | (() => Server), host?: StdioTransportHost) {
    if (!host) {
      throw new Error(
        'StdioTransportHost is required; pass a host or import StdioTransportHandler from @agimon-ai/po-logsink.',
      );
    }
    this.createServer = typeof server === 'function' ? server : () => server;
    this.canRestart = typeof server === 'function';
    this.host = host;
  }

  async start(): Promise<void> {
    if (this.handle || this.stopping) {
      throw new Error('MCP stdio server is already running');
    }
    if (this.started && !this.canRestart) {
      throw new Error('Cannot restart a preconstructed MCP server; provide a server factory instead');
    }
    // A direct Server.connect(new StdioServerTransport()) would silently serve legacy MCP.
    this.handle = this.host.serveStdio(() => (this.activeServer = this.createServer()), { legacy: 'reject' });
    this.started = true;
  }

  stop(): Promise<void> {
    return (this.stopping ??= (async () => {
      try {
        await this.handle?.close();
      } finally {
        // The SDK starts product.close() on wire EOF but its handle does not
        // join that in-flight close. Join the server's idempotent close before exit.
        if (this.activeServer) await closeOwnedServer(this.activeServer);
        this.activeServer = undefined;
        this.handle = null;
      }
    })().finally(() => {
      this.stopping = undefined;
    }));
  }
}
