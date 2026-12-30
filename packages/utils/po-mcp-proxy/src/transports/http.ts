import { createMcpHandler, type Server as McpServer } from '@modelcontextprotocol/server';
import * as Effect from 'effect/Effect';
import { Hono } from 'hono';

import {
  type ProxyHostService,
  type ProxyHttpAsyncRequestListener,
  type ProxyHttpRequest,
  type ProxyHttpResponse,
  type ProxyHttpServer,
  requireProxyHost,
} from '../host';
import type { LoggerLike } from '../services/logger';
import type {
  HttpTransportAdminOptions,
  HttpTransportHealthResponse,
  HttpTransportShutdownResponse,
  HttpTransportHandler as IHttpTransportHandler,
  TransportConfig,
} from '../types';

export const MODERN_PROTOCOL_VERSION = '2026-07-28';
/** Changes when a shared runtime's host-facing MCP contract changes incompatibly. */
export const HTTP_RUNTIME_COMPATIBILITY_EPOCH = 'modern-2026-07-28-v1';

const ADMIN_RATE_LIMIT_WINDOW_MS = 60_000;
const ADMIN_RATE_LIMIT_MAX_REQUESTS = 5;
const IDLE_CHECK_MAX_INTERVAL_MS = 60_000;

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeTokenEquals(presented: string, expected: string, host: ProxyHostService): boolean {
  const encoder = new TextEncoder();
  const presentedBytes = encoder.encode(presented);
  const expectedBytes = encoder.encode(expected);
  if (presentedBytes.length !== expectedBytes.length) return false;
  return host.crypto.timingSafeEqual(presentedBytes, expectedBytes);
}

/** Rate-limit the privileged shutdown route without affecting MCP requests. */
class AdminRateLimiter {
  private readonly requests = new Map<string, number[]>();

  isAllowed(ip: string): boolean {
    const windowStart = Date.now() - ADMIN_RATE_LIMIT_WINDOW_MS;
    const timestamps = (this.requests.get(ip) ?? []).filter((timestamp) => timestamp > windowStart);
    if (timestamps.length >= ADMIN_RATE_LIMIT_MAX_REQUESTS) {
      this.requests.set(ip, timestamps);
      return false;
    }
    timestamps.push(Date.now());
    this.requests.set(ip, timestamps);
    return true;
  }
}

/** Modern Streamable HTTP exposure, sharing application services but never an SDK server instance. */
export class HttpTransportHandler implements IHttpTransportHandler {
  private readonly honoApp = new Hono();
  private readonly adminRateLimiter = new AdminRateLimiter();
  private readonly config: Required<TransportConfig>;
  private readonly mcpHandler;
  private nodeMcpHandler: ProxyHttpAsyncRequestListener | null = null;
  private readonly adminOptions?: HttpTransportAdminOptions;
  private readonly logger: LoggerLike;
  private readonly host?: ProxyHostService;
  private server: ProxyHttpServer | null = null;
  private lastRequestAt = Date.now();
  private activeRequests = 0;
  private idleMonitor: AbortController | null = null;

  constructor(
    serverFactory: () => McpServer | Promise<McpServer>,
    config: TransportConfig,
    adminOptions?: HttpTransportAdminOptions,
    logger: LoggerLike = console,
    host?: ProxyHostService,
  ) {
    this.config = { mode: config.mode, host: config.host ?? 'localhost', port: config.port };
    this.adminOptions = adminOptions;
    this.logger = logger;
    this.host = host;
    this.mcpHandler = createMcpHandler(serverFactory, {
      legacy: 'reject',
      onerror: (error) => this.logger.error(`MCP handler failed: ${error.message}`),
    });
    this.setupHonoRoutes();
  }

  private setupHonoRoutes(): void {
    this.honoApp.get('/health', (context) => {
      const payload: HttpTransportHealthResponse & {
        protocolVersion: typeof MODERN_PROTOCOL_VERSION;
        runtimeEpoch: typeof HTTP_RUNTIME_COMPATIBILITY_EPOCH;
      } = {
        status: 'ok',
        transport: 'http',
        serverId: this.adminOptions?.serverId,
        runtimeLifecycle: this.adminOptions?.runtimeLifecycle,
        protocolVersion: MODERN_PROTOCOL_VERSION,
        runtimeEpoch: HTTP_RUNTIME_COMPATIBILITY_EPOCH,
      };
      return context.json(payload);
    });

    this.honoApp.post('/admin/shutdown', async (context) => {
      try {
        const clientIp = context.req.header('x-forwarded-for') ?? 'unknown';
        if (!this.adminRateLimiter.isAllowed(clientIp)) {
          const payload: HttpTransportShutdownResponse = {
            ok: false,
            message: 'Too many shutdown requests. Try again later.',
            serverId: this.adminOptions?.serverId,
          };
          return context.json(payload, 429);
        }
        return await this.handleAdminShutdownRequest(context);
      } catch (error) {
        this.logger.error(`Failed to process shutdown request: ${toErrorMessage(error)}`);
        const payload: HttpTransportShutdownResponse = {
          ok: false,
          message: 'Failed to process shutdown request.',
          serverId: this.adminOptions?.serverId,
        };
        return context.json(payload, 500);
      }
    });
  }

  private isAuthorizedShutdownRequest(headers: {
    authorization?: string;
    'x-mcp-proxy-shutdown-token'?: string;
  }): boolean {
    const expectedToken = this.adminOptions?.shutdownToken;
    if (!expectedToken) return false;

    const authHeader = headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      return safeTokenEquals(authHeader.slice('Bearer '.length), expectedToken, requireProxyHost(this.host));
    }
    const tokenHeader = headers['x-mcp-proxy-shutdown-token'];
    return typeof tokenHeader === 'string' && safeTokenEquals(tokenHeader, expectedToken, requireProxyHost(this.host));
  }

  private async handleAdminShutdownRequest(context: {
    req: { header: (name: string) => string | undefined };
    json: (data: HttpTransportShutdownResponse, status?: number) => Response;
  }): Promise<Response> {
    if (!this.adminOptions?.onShutdownRequested) {
      return context.json(
        {
          ok: false,
          message: 'Shutdown endpoint is not enabled for this server instance.',
          serverId: this.adminOptions?.serverId,
        },
        404,
      );
    }

    if (
      !this.isAuthorizedShutdownRequest({
        authorization: context.req.header('authorization'),
        'x-mcp-proxy-shutdown-token': context.req.header('x-mcp-proxy-shutdown-token'),
      })
    ) {
      return context.json(
        {
          ok: false,
          message: 'Unauthorized shutdown request: invalid or missing shutdown token.',
          serverId: this.adminOptions?.serverId,
        },
        401,
      );
    }

    const response = context.json({
      ok: true,
      message: 'Shutdown request accepted. Stopping server gracefully.',
      serverId: this.adminOptions?.serverId,
    });
    void this.adminOptions.onShutdownRequested().catch((error: unknown) => {
      this.logger.error(`Shutdown request failed: ${toErrorMessage(error)}`);
    });
    return response;
  }

  private async handleMcpRequest(req: ProxyHttpRequest, res: ProxyHttpResponse): Promise<void> {
    this.activeRequests += 1;
    try {
      const nodeMcpHandler = this.nodeMcpHandler;
      if (!nodeMcpHandler) {
        throw new Error('HTTP transport MCP request handler is not initialized');
      }
      await nodeMcpHandler(req, res);
    } catch (error) {
      this.logger.error(`MCP request failed: ${toErrorMessage(error)}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'MCP request failed.' }, id: null }));
      }
    } finally {
      this.activeRequests -= 1;
      this.lastRequestAt = Date.now();
    }
  }

  private startIdleShutdownMonitor(): void {
    const idleShutdownMs = this.adminOptions?.idleShutdownMs ?? 0;
    if (idleShutdownMs <= 0 || this.idleMonitor) return;

    this.lastRequestAt = Date.now();
    this.idleMonitor = new AbortController();
    const check = Effect.sleep(Math.min(idleShutdownMs, IDLE_CHECK_MAX_INTERVAL_MS)).pipe(
      Effect.andThen(Effect.promise(() => this.shutdownWhenIdle(idleShutdownMs))),
    );
    Effect.runFork(Effect.forever(check), { signal: this.idleMonitor.signal });
  }

  private stopIdleShutdownMonitor(): void {
    this.idleMonitor?.abort();
    this.idleMonitor = null;
  }

  private async shutdownWhenIdle(idleShutdownMs: number): Promise<void> {
    const onShutdownRequested = this.adminOptions?.onShutdownRequested;
    if (!onShutdownRequested || this.activeRequests > 0 || Date.now() - this.lastRequestAt < idleShutdownMs) return;

    this.stopIdleShutdownMonitor();
    this.logger.info(`Stopping idle HTTP runtime after ${idleShutdownMs}ms without active requests`);
    try {
      await onShutdownRequested();
    } catch (error) {
      this.logger.error(`Failed to stop idle HTTP runtime: ${toErrorMessage(error)}`);
    }
  }

  async start(): Promise<void> {
    if (this.server) throw new Error('HTTP transport is already running');
    const http = requireProxyHost(this.host).http;
    const honoHandler = http.createFetchListener(this.honoApp.fetch);
    const nodeMcpHandler = http.createMcpRequestHandler(this.mcpHandler, {
      onerror: (error) => this.logger.error(`Failed to adapt MCP request: ${error.message}`),
    });
    this.nodeMcpHandler = nodeMcpHandler;
    const server = http.createServer((req, res) => {
      this.lastRequestAt = Date.now();
      const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : this.config.host;
      const url = new URL(req.url ?? '/', `http://${hostHeader}`);
      if (url.pathname === '/mcp') {
        void this.handleMcpRequest(req, res);
        return;
      }
      void honoHandler(req, res);
    });

    try {
      await Effect.runPromise(
        Effect.callback<void, Error>((resume) => {
          const onError = (error: Error) => resume(Effect.fail(error));
          server.once('error', onError);
          server.listen(this.config.port, this.config.host, () => {
            server.off('error', onError);
            resume(Effect.void);
          });
          return Effect.sync(() => {
            server.off('error', onError);
          });
        }),
      );
      this.server = server;
      this.startIdleShutdownMonitor();
      this.logger.info(
        `@agimon-ai/po-mcp-proxy MCP server started on http://${this.config.host}:${this.config.port}/mcp`,
      );
      this.logger.info(`Health check: http://${this.config.host}:${this.config.port}/health`);
    } catch (error) {
      server.close();
      throw new Error(`Failed to start HTTP transport: ${toErrorMessage(error)}`, { cause: error });
    }
  }

  async stop(): Promise<void> {
    this.stopIdleShutdownMonitor();
    const server = this.server;
    if (!server) return;
    this.server = null;
    this.nodeMcpHandler = null;
    await this.mcpHandler.close();
    try {
      await Effect.runPromise(
        Effect.callback<void, Error>((resume) => {
          server.close((error) => (error ? resume(Effect.fail(error)) : resume(Effect.void)));
        }),
      );
    } catch (error) {
      throw new Error(`Failed to stop HTTP transport: ${toErrorMessage(error)}`, { cause: error });
    }
  }

  getPort(): number {
    const address = this.server?.address();
    return address && typeof address === 'object' ? address.port : this.config.port;
  }

  getHost(): string {
    return this.config.host;
  }
}
