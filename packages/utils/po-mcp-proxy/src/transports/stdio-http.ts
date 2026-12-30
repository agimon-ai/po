/**
 * STDIO-HTTP Proxy Transport
 *
 * DESIGN PATTERNS:
 * - Transport handler pattern implementing TransportHandler interface
 * - STDIO transport with MCP request forwarding to HTTP backend
 * - Graceful cleanup with error isolation
 * - Reconnection with exponential backoff on connection loss
 *
 * CODING STANDARDS:
 * - Use StdioServerTransport for stdio communication
 * - Reuse a single StreamableHTTP client connection
 * - Wrap async operations with try-catch and descriptive errors
 * - Reconnect transparently on connection reset
 *
 * AVOID:
 * - Starting HTTP server lifecycle in this transport entry point
 * - Recreating HTTP client per request
 * - Swallowing cleanup failures silently
 */

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Server } from '@modelcontextprotocol/server';
import * as Effect from 'effect/Effect';
import { toStringUnknown } from 'effect/Inspectable';

import { type ProxyHostService, type ProxyStdioServerHandle, requireProxyHost } from '../host';
import { createStdioSafeLogger, type LoggerLike } from '../services/logger';
import type { TransportHandler } from '../types';

const CONNECTION_ERROR_PATTERNS = [
  'econnrefused',
  'econnreset',
  'enotfound',
  'connection refused',
  'fetch failed',
  'socket hang up',
  'network error',
  'failed to fetch',
];

function isConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return CONNECTION_ERROR_PATTERNS.some((pattern) => message.includes(pattern));
}

function getErrorChain(error: unknown): Array<{ message: string; code?: string }> {
  const visited = new Set<unknown>();
  const chain: Array<{ message: string; code?: string }> = [];
  let current: unknown = error;

  while (current && !visited.has(current)) {
    visited.add(current);

    if (current instanceof Error) {
      const currentWithCode = current as Error & { code?: string; cause?: unknown };
      chain.push({ message: current.message, code: currentWithCode.code });
      current = currentWithCode.cause;
      continue;
    }

    if (typeof current === 'object') {
      const currentRecord = current as {
        message?: unknown;
        code?: unknown;
        cause?: unknown;
      };
      chain.push({
        message: typeof currentRecord.message === 'string' ? currentRecord.message : toStringUnknown(current),
        code: typeof currentRecord.code === 'string' ? currentRecord.code : undefined,
      });
      current = currentRecord.cause;
      continue;
    }

    chain.push({ message: toStringUnknown(current) });
    break;
  }

  return chain;
}

/**
 * Checks if an error is a session-related error from an HTTP backend
 * (e.g., downstream server restarted and no longer recognizes the session ID).
 */
function isSessionError(error: unknown): boolean {
  const errorChain = getErrorChain(error);

  return errorChain.some(({ message, code }) => {
    const normalizedMessage = message.toLowerCase();
    const normalizedCode = normalizeErrorCode(code);

    return (
      normalizedMessage.includes('unknown session') ||
      normalizedMessage.includes('session not found') ||
      normalizedMessage.includes('transport closed') ||
      normalizedMessage.includes('connection closed') ||
      normalizedMessage.includes('socket hang up') ||
      normalizedMessage.includes('fetch failed') ||
      normalizedCode === 'econnreset'
    );
  });
}

function normalizeErrorCode(code: unknown): string | undefined {
  return typeof code === 'string' ? code.toLowerCase() : undefined;
}

interface StdioHttpProxyTransportConfig {
  endpoint: URL;
  resolveEndpoint?: () => Promise<URL>;
  host?: ProxyHostService;
}

/**
 * Transport that serves MCP over stdio and forwards MCP requests to an HTTP endpoint.
 * Automatically reconnects to the HTTP backend with exponential backoff when the
 * connection is lost (e.g. backend crash + restart).
 */
export class StdioHttpTransportHandler implements TransportHandler {
  private endpoint: URL;
  private readonly resolveEndpoint?: () => Promise<URL>;
  private stdioProxyServer: Server | null = null;
  private stdioHandle: ProxyStdioServerHandle | null = null;
  private httpClient: Client | null = null;
  private logger: LoggerLike;
  private readonly host?: ProxyHostService;

  private readonly MAX_RECONNECT_ATTEMPTS = 5;
  private readonly RECONNECT_BASE_MS = 1_000;
  private readonly RECONNECT_MAX_MS = 30_000;

  constructor(
    config: StdioHttpProxyTransportConfig,
    logger: LoggerLike = createStdioSafeLogger(),
    host?: ProxyHostService,
  ) {
    this.endpoint = config.endpoint;
    this.resolveEndpoint = config.resolveEndpoint;
    this.logger = logger;
    this.host = config.host ?? host;
  }

  async start(): Promise<void> {
    const stdio = requireProxyHost(this.host).stdio;
    try {
      const client = await this.createAndConnectClient();
      this.httpClient = client;
      this.stdioProxyServer = this.createProxyServer();

      // Modern connections have no server-to-client request channel. Interactive
      // results require explicit input_required continuations, not push elicitation.
      this.stdioHandle = stdio.serve(() => this.stdioProxyServer!, { legacy: 'reject' });
      this.logger.info(`@agimon-ai/po-mcp-proxy MCP stdio proxy connected to ${this.endpoint.toString()}`);
    } catch (error) {
      await this.stop();
      throw new Error(
        `Failed to start stdio-http proxy transport: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async stop(): Promise<void> {
    const stdioHandle = this.stdioHandle;
    const stdioProxyServer = this.stdioProxyServer;
    const httpClient = this.httpClient;

    this.stdioHandle = null;
    this.stdioProxyServer = null;
    this.httpClient = null;

    const cleanupErrors: string[] = [];

    await Promise.all([
      (async (): Promise<void> => {
        try {
          if (stdioHandle) {
            await stdioHandle.close();
          }
        } catch (error) {
          cleanupErrors.push(
            `failed closing stdio transport: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      })(),
      (async (): Promise<void> => {
        try {
          if (stdioProxyServer) {
            await stdioProxyServer.close();
          }
        } catch (error) {
          cleanupErrors.push(
            `failed closing stdio proxy server: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      })(),
      (async (): Promise<void> => {
        try {
          if (httpClient) {
            await httpClient.close();
          }
        } catch (error) {
          cleanupErrors.push(`failed closing http client: ${error instanceof Error ? error.message : String(error)}`);
        }
      })(),
    ]);

    if (cleanupErrors.length > 0) {
      throw new Error(`Failed to stop stdio-http proxy transport: ${cleanupErrors.join('; ')}`);
    }
  }

  private async createAndConnectClient(): Promise<Client> {
    const httpClientTransport = new StreamableHTTPClientTransport(this.endpoint);
    const client = new Client(
      {
        name: '@agimon-ai/po-mcp-proxy-stdio-http-proxy',
        version: '0.1.0',
      },
      {
        // The modern protocol has no server-to-client push channel. Do not
        // advertise elicitation until an input_required relay is implemented.
        capabilities: {},
        versionNegotiation: { mode: { pin: '2026-07-28' } },
      },
    );
    await client.connect(httpClientTransport);
    return client;
  }

  private async reconnectWithBackoff(): Promise<void> {
    for (let attempt = 0; attempt < this.MAX_RECONNECT_ATTEMPTS; attempt++) {
      const delay = Math.min(this.RECONNECT_BASE_MS * 2 ** attempt, this.RECONNECT_MAX_MS);
      await Effect.runPromise(Effect.sleep(delay));
      try {
        if (this.resolveEndpoint) {
          this.endpoint = await this.resolveEndpoint();
        }
        await this.httpClient?.close().catch(() => undefined);
        const client = await this.createAndConnectClient();
        this.httpClient = client;
        this.logger.info(`Reconnected to HTTP backend at ${this.endpoint.toString()} (attempt ${attempt + 1})`);
        return;
      } catch {
        this.logger.info(
          `Reconnect attempt ${attempt + 1}/${this.MAX_RECONNECT_ATTEMPTS} to ${this.endpoint.toString()} failed`,
        );
      }
    }
    throw new Error(
      `Failed to reconnect to HTTP backend at ${this.endpoint.toString()} after ${this.MAX_RECONNECT_ATTEMPTS} attempts`,
    );
  }

  private async withReconnect<T>(fn: () => Promise<T>, replaySafe = true): Promise<T> {
    if (!this.httpClient) {
      throw new Error('HTTP client not connected');
    }
    try {
      return await fn();
    } catch (error) {
      if (isConnectionError(error) || isSessionError(error)) {
        await this.reconnectWithBackoff();
        if (replaySafe) return await fn();
        throw new Error(
          'The connection was recovered, but the prior tool call may have executed; refusing to replay it.',
          {
            cause: error,
          },
        );
      }
      throw error;
    }
  }

  private createProxyServer(): Server {
    const proxyServer = new Server(
      {
        name: '@agimon-ai/po-mcp-proxy-stdio-http-proxy',
        version: '0.1.0',
      },
      {
        capabilities: {
          tools: {},
          resources: {},
          prompts: {},
        },
      },
    );

    proxyServer.setRequestHandler('tools/list', async () => {
      try {
        return await this.withReconnect(() => this.httpClient!.listTools());
      } catch (error) {
        throw new Error(
          `Failed forwarding tools/list to HTTP backend: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });

    proxyServer.setRequestHandler('tools/call', async (request) => {
      try {
        return await this.withReconnect(
          () =>
            this.httpClient!.callTool({
              name: request.params.name,
              arguments: request.params.arguments,
            }),
          false,
        );
      } catch (error) {
        throw new Error(
          `Failed forwarding tools/call (${request.params.name}) to HTTP backend: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });

    proxyServer.setRequestHandler('resources/list', async () => {
      try {
        return await this.withReconnect(() => this.httpClient!.listResources());
      } catch (error) {
        throw new Error(
          `Failed forwarding resources/list to HTTP backend: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });

    proxyServer.setRequestHandler('resources/read', async (request) => {
      try {
        return await this.withReconnect(() => this.httpClient!.readResource({ uri: request.params.uri }));
      } catch (error) {
        throw new Error(
          `Failed forwarding resources/read (${request.params.uri}) to HTTP backend: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });

    proxyServer.setRequestHandler('prompts/list', async () => {
      try {
        return await this.withReconnect(() => this.httpClient!.listPrompts());
      } catch (error) {
        throw new Error(
          `Failed forwarding prompts/list to HTTP backend: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });

    proxyServer.setRequestHandler('prompts/get', async (request) => {
      try {
        return await this.withReconnect(() =>
          this.httpClient!.getPrompt({
            name: request.params.name,
            arguments: request.params.arguments,
          }),
        );
      } catch (error) {
        throw new Error(
          `Failed forwarding prompts/get (${request.params.name}) to HTTP backend: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });

    return proxyServer;
  }
}
