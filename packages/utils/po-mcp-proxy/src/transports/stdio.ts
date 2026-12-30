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

import { type ProxyHostService, type ProxyStdioServerHandle, requireProxyHost } from '../host';
import { createStdioSafeLogger, type LoggerLike } from '../services/logger';
import type { TransportHandler } from '../types/index.js';

/**
 * Stdio transport handler for MCP server
 * Used for command-line and direct integrations
 */
export class StdioTransportHandler implements TransportHandler {
  private server: Server;
  private handle: ProxyStdioServerHandle | null = null;
  private logger: LoggerLike;
  private readonly host?: ProxyHostService;

  constructor(server: Server, logger: LoggerLike = createStdioSafeLogger(), host?: ProxyHostService) {
    this.server = server;
    this.logger = logger;
    this.host = host;
  }

  async start(): Promise<void> {
    if (this.handle) throw new Error('MCP stdio server is already running');
    const stdio = requireProxyHost(this.host).stdio;
    this.handle = stdio.serve(() => this.server, { legacy: 'reject' });
    this.logger.info('@agimon-ai/po-mcp-proxy MCP server started on stdio');
  }

  async stop(): Promise<void> {
    const handle = this.handle;
    if (!handle) return;
    this.handle = null;
    await handle.close();
  }
}
