import { Effect } from 'effect';
import { createMcpHandler, type McpHttpHandler, type Server } from '@modelcontextprotocol/server';
import {
  requireStyleSystemHost,
  requireStyleSystemMcpTransport,
  type StyleSystemHost,
  type StyleSystemHttpServer,
} from '../services/host';
/** Request-scoped modern Streamable HTTP. No legacy HTTP/SSE endpoint is registered. */
export class HttpTransportHandler {
  private readonly host: string;
  private readonly port: number;
  private server: StyleSystemHttpServer | null = null;
  private handler: McpHttpHandler | null = null;

  constructor(
    private readonly serverFactory: () => Server,
    port: number,
    host = 'localhost',
    private readonly systemHost?: StyleSystemHost,
  ) {
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid HTTP port');
    this.port = port;
    this.host = host;
  }

  async start(): Promise<void> {
    if (this.server) throw new Error('MCP HTTP transport already running');
    const resolvedHost = requireStyleSystemHost(this.systemHost, 'HttpTransportHandler');
    const mcpTransport = requireStyleSystemMcpTransport(resolvedHost, 'HttpTransportHandler');
    const handler = createMcpHandler(this.serverFactory, { legacy: 'reject' });
    const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(this.host);
    const server = mcpTransport.createHttpServer(handler, { loopback });
    try {
      await Effect.runPromise(
        Effect.callback<void, unknown>((resume) => {
          const removeListener = (event: string, listener: (...args: unknown[]) => void) => {
            if ('removeListener' in server && typeof server.removeListener === 'function') {
              server.removeListener(event, listener);
            }
          };
          const onError = (error: unknown) => {
            removeListener('listening', onListening);
            resume(Effect.fail(error));
          };
          const onListening = () => {
            removeListener('error', onError);
            resume(Effect.void);
          };
          server.once('error', onError);
          server.listen(this.port, this.host, onListening);
          return Effect.sync(() => {
            removeListener('error', onError);
            removeListener('listening', onListening);
          });
        }),
      );
      this.server = server;
      this.handler = handler;
    } catch (error) {
      await handler.close();
      throw error;
    }
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    const handler = this.handler;
    this.handler = null;
    await handler?.close();
    if (server)
      await Effect.runPromise(
        Effect.callback<void, unknown>((resume) => {
          server.close((error) => {
            resume(error ? Effect.fail(error) : Effect.void);
          });
        }),
      );
  }

  getPort(): number {
    const address = this.server?.address();
    return address && typeof address !== 'string' ? address.port : this.port;
  }
}
