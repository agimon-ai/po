import { createMcpHandler, type Server } from '@modelcontextprotocol/server';
import { Effect } from 'effect';

import { TransportConnectionError } from '../dataTypes/httpTransportErrors.js';
import { createTelemetryLogger, type Logger, bindTransportLogger } from '../server/index.js';
import {
  type StreamableHttpHost,
  StreamableHttpHostTag,
  type StreamableHttpMcpHandler,
  type StreamableHttpNodeRequestHandler,
  type StreamableHttpRequest,
  type StreamableHttpRequestListener,
  type StreamableHttpResponse,
  type StreamableHttpServer,
} from './streamable-http-host.js';

export {
  StreamableHttpHostTag,
  type StreamableHttpHost,
  type StreamableHttpMcpHandler,
  type StreamableHttpNodeRequestHandler,
  type StreamableHttpRequest,
  type StreamableHttpRequestListener,
  type StreamableHttpResponse,
  type StreamableHttpServer,
};

/** A fresh MCP server is constructed for every modern HTTP request. */
export interface StreamableHttpSessionContext {
  server: Server;
  /** Application-owned browser resources are released on transport shutdown, never per request. */
  onClose?: () => Promise<void> | void;
}

export interface StreamableHttpSessionRequest {
  headers: Record<string, string | string[] | undefined>;
}

export interface StreamableHttpTransportConfig {
  host: string;
  port: number;
  path?: string;
  /** Supplied by embedded hosts; not owned by this transport. */
  logger?: Logger;
  /** Pins application-owned browser state until this HTTP exchange completes. */
  onRequestStart?: (request: StreamableHttpSessionRequest) => () => void;
  /** Host HTTP adapter injected from the composition root. */
  httpHost?: StreamableHttpHost;
}

function writeJson(res: StreamableHttpResponse, statusCode: number, payload: unknown): void {
  if (res.headersSent) return;
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

/** Modern, stateless HTTP handler; browser ownership lives in the application, not MCP sessions. */
export class StreamableHttpTransportHandler {
  private readonly config: Required<Pick<StreamableHttpTransportConfig, 'host' | 'port' | 'path'>>;
  private readonly onRequestStart?: StreamableHttpTransportConfig['onRequestStart'];
  private readonly mcpHandler: ReturnType<typeof createMcpHandler>;
  private nodeHandler?: StreamableHttpNodeRequestHandler;
  private readonly closeHandlers = new Set<() => Promise<void> | void>();
  private readonly httpHost?: StreamableHttpHost;
  private telemetry?: ReturnType<typeof createTelemetryLogger>;
  private stopping?: Promise<void>;
  private httpServer: StreamableHttpServer | null = null;

  constructor(
    sessionFactory: (request: StreamableHttpSessionRequest) => StreamableHttpSessionContext,
    config: StreamableHttpTransportConfig,
  ) {
    this.config = {
      host: config.host,
      port: config.port,
      path: config.path ?? '/mcp',
    };
    this.onRequestStart = config.onRequestStart;
    this.httpHost = config.httpHost;
    this.mcpHandler = createMcpHandler(
      ({ requestInfo }) => {
        if (!requestInfo) throw new Error('Missing HTTP request context for browser MCP server');
        const request = { headers: Object.fromEntries(requestInfo.headers) };
        const logger = config.logger ?? (this.telemetry ??= createTelemetryLogger());
        const context = sessionFactory(request);
        if (context.onClose) this.closeHandlers.add(context.onClose);
        return bindTransportLogger(context.server, logger);
      },
      { legacy: 'reject' },
    );
  }

  async start(): Promise<void> {
    if (this.httpServer || this.stopping) {
      throw new TransportConnectionError({ message: 'HTTP transport server is already running' });
    }

    const httpHost = this.httpHost;
    if (!httpHost) {
      throw new TransportConnectionError({
        message: 'StreamableHttpTransportHandler requires a StreamableHttpHost via config.httpHost',
      });
    }
    const nodeHandler = (this.nodeHandler ??= httpHost.createNodeHandler(this.mcpHandler));

    await Effect.runPromise(
      Effect.callback<void, TransportConnectionError>((resume) => {
        const server = httpHost.createServer((req, res) => {
          void (async () => {
            try {
              const hostHeader = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
              const requestPath = new URL(req.url ?? '/', `http://${hostHeader ?? this.config.host}`).pathname;
              if (requestPath === '/health' && req.method === 'GET') {
                writeJson(res, 200, { status: 'ok', transport: 'streamable-http', protocol: '2026-07-28' });
                return;
              }
              if (requestPath !== this.config.path) {
                writeJson(res, 404, { error: 'Not found' });
                return;
              }
              // Protect loopback listeners against browser-origin DNS rebinding.
              if (['localhost', '127.0.0.1', '::1'].includes(this.config.host)) {
                if (!httpHost.validateLocalhostHost(req, res) || !httpHost.validateLocalhostOrigin(req, res)) return;
              }
              const finishRequest = this.onRequestStart?.({ headers: req.headers });
              try {
                await nodeHandler(req, res);
              } finally {
                finishRequest?.();
              }
            } catch (error) {
              const cause = error instanceof Error ? error : new Error(String(error));
              writeJson(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: cause.message }, id: null });
            }
          })();
        });
        const removeListener = (event: string, listener: (...args: unknown[]) => void) => {
          if ('removeListener' in server && typeof server.removeListener === 'function') {
            server.removeListener(event, listener);
          }
        };
        const onError = (error: unknown) => {
          removeListener('listening', onListening);
          resume(
            Effect.fail(
              new TransportConnectionError({
                message: 'Failed to establish streamable HTTP transport connection',
                cause: error,
              }),
            ),
          );
        };
        const onListening = () => {
          removeListener('error', onError);
          this.httpServer = server;
          httpHost.writeStderr?.(
            `browse-tool MCP server started on http://${this.config.host}:${this.config.port}${this.config.path}\n`,
          );
          httpHost.writeStderr?.(`Health check: http://${this.config.host}:${this.config.port}/health\n`);
          resume(Effect.void);
        };
        server.once('error', onError);
        server.listen(this.config.port, this.config.host, onListening);
        return Effect.sync(() => {
          removeListener('error', onError);
          removeListener('listening', onListening);
        });
      }),
    );
  }

  stop(): Promise<void> {
    return (this.stopping ??= this.close());
  }

  private async close(): Promise<void> {
    const server = this.httpServer;
    this.httpServer = null;
    try {
      await this.mcpHandler.close();
    } finally {
      try {
        const closeHandlers = [...this.closeHandlers];
        this.closeHandlers.clear();
        await Promise.all(closeHandlers.map(async (onClose) => onClose()));
      } finally {
        try {
          if (server)
            await Effect.runPromise(
              Effect.callback<void, { readonly _tag: 'CloseError'; readonly error: unknown }>((resume) => {
                server.close((error) => {
                  resume(error ? Effect.fail({ _tag: 'CloseError', error }) : Effect.void);
                });
              }),
            ).catch((failure: unknown) => {
              throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
                ? failure.error
                : failure;
            });
        } finally {
          await this.telemetry?.shutdown();
        }
      }
    }
  }
}
