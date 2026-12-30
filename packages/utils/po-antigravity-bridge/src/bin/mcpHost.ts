import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { Data, Effect } from 'effect';

import type { McpServerCapabilities } from '../../mcp-server.js';

function headersOf(values: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(values)) {
    if (name.startsWith(':') || value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else headers.append(name, value);
  }
  return headers;
}

async function serve(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  handle: (request: Request) => Promise<Response>,
): Promise<void> {
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  try {
    const init: RequestInit & { duplex: 'half' } = {
      method: req.method,
      headers: headersOf(req.headers),
      signal: controller.signal,
      duplex: 'half',
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      init.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
    }
    const hostHeader = req.headers.host ?? '127.0.0.1';
    const result = await handle(new Request(`http://${hostHeader}${req.url ?? '/'}`, init));
    result.headers.forEach((value, key) => res.setHeader(key, value));
    res.writeHead(result.status, result.statusText || undefined);
    if (result.body) await pipeline(Readable.fromWeb(result.body as never), res);
    else res.end();
  } catch {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'MCP request failed' }));
  }
}

/** Node composition root for loopback MCP HTTP server and constant-time token comparison. */
export function createNodeMcpCapabilities(): McpServerCapabilities {
  return {
    http: {
      createHttpServer({ host, port, handle }) {
        class McpHostListenError extends Data.TaggedError('McpHostListenError')<{
          readonly error: Error;
        }> {}
        return Effect.runPromise(
          Effect.callback<Awaited<ReturnType<McpServerCapabilities['http']['createHttpServer']>>, McpHostListenError>(
            (resume) => {
              const server = http.createServer((req, res) => {
                void serve(req, res, handle);
              });
              const onError = (error: Error) => {
                resume(Effect.fail(new McpHostListenError({ error })));
              };
              server.once('error', onError);
              server.listen(port, host, () => {
                server.removeListener('error', onError);
                const address = server.address();
                if (!address || typeof address === 'string') {
                  server.close();
                  resume(Effect.fail(new McpHostListenError({ error: new Error('Missing HTTP server address') })));
                  return;
                }
                resume(
                  Effect.succeed({
                    port: address.port,
                    close: () =>
                      Effect.runPromise(
                        Effect.callback<void>((done) => {
                          server.close(() => done(Effect.void));
                          server.closeAllConnections();
                        }),
                      ),
                  }),
                );
              });
              return Effect.sync(() => {
                server.removeListener('error', onError);
                server.close();
                server.closeAllConnections();
              });
            },
          ),
        ).catch((cause: unknown) => {
          if (cause instanceof McpHostListenError) throw cause.error;
          throw cause;
        });
      },
    },
    crypto: {
      timingSafeEqual: (left, right) => timingSafeEqual(left, right),
    },
  };
}
