import type { Server } from '@modelcontextprotocol/server';
import { STYLE_SYSTEM_SERVER_NAME } from '../metadata';
import {
  requireStyleSystemHost,
  requireStyleSystemMcpTransport,
  type StyleSystemHost,
  type StyleSystemStdioHandle,
} from '../services/host';
import { log } from '../utils/log';

/** Modern MCP stdio only: reject legacy initialization explicitly. */
export class StdioTransportHandler {
  private readonly factory: () => Server;
  private handle: StyleSystemStdioHandle | null = null;
  private started = false;

  constructor(
    server: Server | (() => Server),
    private readonly systemHost?: StyleSystemHost,
  ) {
    this.factory = typeof server === 'function' ? server : () => server;
  }

  async start(): Promise<void> {
    if (this.handle || this.started) throw new Error('style-system stdio server already started');
    const resolvedHost = requireStyleSystemHost(this.systemHost, 'StdioTransportHandler');
    const mcpTransport = requireStyleSystemMcpTransport(resolvedHost, 'StdioTransportHandler');
    this.handle = mcpTransport.serveStdio(this.factory, { legacy: 'reject' });
    this.started = true;
    log.info(`${STYLE_SYSTEM_SERVER_NAME} MCP server started on stdio`);
  }

  async stop(): Promise<void> {
    if (!this.handle) return;
    await this.handle.close();
    this.handle = null;
  }
}
