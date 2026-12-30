import { Resolver } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { mkdir, rm } from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import { dirname } from 'node:path';
import { Duplex, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream, WritableStream as NodeWritableStream } from 'node:stream/web';

import type { PoHostNetworkService, PoHttpProxyHeaders, PoHttpProxyResponse } from '@agimon-ai/po-contract';
import { Effect } from 'effect';

import { ForwardedError, NodeNetworkError } from '../../dataTypes/hostErrors';

const runPreservingError = <A>(effect: Effect.Effect<A, ForwardedError>): Promise<A> =>
  Effect.runPromise(effect).catch((error: unknown) => {
    throw error instanceof ForwardedError ? error.cause : error;
  });

function headersOf(values: http.IncomingHttpHeaders) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(values)) {
    if (name.startsWith(':') || value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else headers.append(name, value);
  }
  return headers;
}

function toOutgoingHeaders(headers?: PoHttpProxyHeaders): http.OutgoingHttpHeaders | undefined {
  if (!headers) return undefined;
  const outgoing: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    outgoing[key] = typeof value === 'string' ? value : [...value];
  }
  return outgoing;
}

function writeProxyResponse(response: http.ServerResponse, reply: PoHttpProxyResponse): void {
  response.writeHead(reply.status, toOutgoingHeaders(reply.headers));
  response.end(reply.body);
}

async function response(stream: Readable, status: number, headers: http.IncomingHttpHeaders, head = false) {
  const empty = head || status === 204 || status === 205 || status === 304;
  if (empty) stream.resume();
  return new Response(empty ? null : (Readable.toWeb(stream) as ReadableStream<Uint8Array>), {
    status,
    headers: headersOf(headers),
  });
}

async function serve(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  handle: (request: Request) => Promise<Response>,
  log: (effect: Effect.Effect<void>) => void,
) {
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  try {
    const init: RequestInit & { duplex: 'half' } = {
      method: req.method,
      headers: headersOf(req.headers),
      signal: controller.signal,
      duplex: 'half',
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') init.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
    const result = await handle(new Request('http://' + req.headers.host + req.url, init));
    result.headers.forEach((value, key) => res.setHeader(key, value));
    const cookies = result.headers.getSetCookie();
    if (cookies.length) res.setHeader('set-cookie', cookies);
    res.writeHead(result.status, result.statusText || undefined);
    if (result.body) await pipeline(Readable.fromWeb(result.body as unknown as NodeReadableStream), res);
    else res.end();
  } catch (error) {
    if (!controller.signal.aborted) {
      log(
        Effect.logError('HTTP request failed', {
          phase: res.headersSent ? 'stream' : 'handler',
          error: error instanceof Error ? error.name : typeof error,
        }),
      );
    }
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
}

function requestHttp2(client: http2.ClientHttp2Session, origin: string, request: Request): Promise<Response> {
  return runPreservingError(
    Effect.callback<Response, ForwardedError>((resume) => {
      try {
        const url = new URL(request.url);
        if (url.origin !== origin) throw new Error('HTTP/2 origin mismatch');
        const stream = client.request(
          { ...Object.fromEntries(request.headers), ':method': request.method, ':path': url.pathname + url.search },
          { signal: request.signal, endStream: !request.body },
        );
        stream.on('error', (error) => resume(Effect.fail(new ForwardedError({ cause: error }))));
        stream.once('response', (headers) =>
          resume(
            Effect.tryPromise({
              try: () => response(stream, Number(headers[':status']), headers, request.method === 'HEAD'),
              catch: (cause) => new ForwardedError({ cause }),
            }),
          ),
        );
        if (request.body)
          void pipeline(Readable.fromWeb(request.body as unknown as NodeReadableStream), stream).catch((error) =>
            resume(Effect.fail(new ForwardedError({ cause: error }))),
          );
        return Effect.sync(() => {
          if (!stream.closed && !stream.destroyed) stream.close();
        });
      } catch (error) {
        resume(Effect.fail(new ForwardedError({ cause: error })));
        return undefined;
      }
    }),
  );
}

export const nodeNetwork: PoHostNetworkService = {
  isIP: net.isIP,
  createHttpServer({ host, port, handle }) {
    return Effect.acquireRelease(
      Effect.flatMap(Effect.context<never>(), (context) =>
        Effect.try({
          try: () =>
            http
              .createServer((req, res) => {
                void serve(req, res, handle, Effect.runSyncWith(context));
              })
              .listen(port, host),
          catch: (cause) => new NodeNetworkError({ cause }),
        }),
      ),
      (server) =>
        Effect.callback<void>((resume) => {
          server.close(() => resume(Effect.void));
          server.closeAllConnections();
        }),
    ).pipe(
      Effect.flatMap((server) =>
        Effect.tryPromise({
          try: async (signal) => {
            await once(server, 'listening', { signal });
            const address = server.address();
            if (!address || typeof address === 'string') throw new Error('Missing HTTP server address');
            return { port: address.port };
          },
          catch: (cause) => new NodeNetworkError({ cause }),
        }),
      ),
    );
  },
  pinnedFetch(url, pinned, signal) {
    return runPreservingError(
      Effect.callback<Response, ForwardedError>((resume) => {
        try {
          const target = new URL(url);
          if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('Expected HTTP(S)');
          const hostname = target.hostname.replace(/^\[|\]$/g, '');
          if (net.isIP(pinned.address) !== pinned.family || (net.isIP(hostname) && hostname !== pinned.address))
            throw new Error('Invalid pinned address');
          const transport = target.protocol === 'https:' ? https : http;
          const req = transport.get(
            target,
            {
              signal,
              agent: false,
              family: pinned.family,
              lookup: (_hostname, _options, callback) => callback(null, pinned.address, pinned.family),
            },
            (res) =>
              resume(
                Effect.tryPromise({
                  try: () => response(res, res.statusCode!, res.headers),
                  catch: (cause) => new ForwardedError({ cause }),
                }),
              ),
          );
          req.on('error', (error) => resume(Effect.fail(new ForwardedError({ cause: error }))));
          return Effect.sync(() => {
            req.destroy();
          });
        } catch (error) {
          resume(Effect.fail(new ForwardedError({ cause: error })));
          return undefined;
        }
      }),
    );
  },
  async resolveDns(hostname, signal) {
    signal?.throwIfAborted();
    const addresses = await lookup(hostname, { all: true });
    signal?.throwIfAborted();
    return addresses.map(({ address, family }) => ({ address, family: family === 6 ? 6 : 4 }));
  },
  resolvePublic4(hostname, signal) {
    return Effect.runPromise(
      Effect.callback<string[], unknown>((resume) => {
        if (signal?.aborted) {
          resume(Effect.fail(signal.reason ?? new DOMException('Aborted', 'AbortError')));
          return;
        }
        const resolver = new Resolver();
        resolver.setServers(['1.1.1.1', '1.0.0.1']);
        const onAbort = () => {
          resolver.cancel();
          resume(Effect.fail(signal?.reason ?? new DOMException('Aborted', 'AbortError')));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        resolver.resolve4(hostname, (error, addresses) => {
          signal?.removeEventListener('abort', onAbort);
          if (error !== null) resume(Effect.fail(error));
          else resume(Effect.succeed(addresses));
        });
        return Effect.sync(() => {
          signal?.removeEventListener('abort', onAbort);
          resolver.cancel();
        });
      }),
    );
  },
  connectSocket(host, port) {
    return Effect.acquireRelease(
      Effect.try({ try: () => net.connect(port, host), catch: (cause) => new NodeNetworkError({ cause }) }),
      (socket) => Effect.sync(() => socket.destroy()),
    ).pipe(
      Effect.flatMap((socket) =>
        Effect.tryPromise({
          try: async (signal) => {
            await once(socket, 'connect', { signal });
            socket.on('error', () => socket.destroy());
            return {
              incoming: socket,
              write: (data: Uint8Array) =>
                Effect.runPromise(
                  Effect.callback<void, Error>((resume) => {
                    socket.write(data, (error) => resume(error ? Effect.fail(error) : Effect.void));
                  }),
                ),
            };
          },
          catch: (cause) => new NodeNetworkError({ cause }),
        }),
      ),
    );
  },
  async isLoopbackPortFree(port) {
    const server = net.createServer((socket) => socket.destroy());
    try {
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') return false;
      throw error;
    } finally {
      server.close();
    }
  },
  async allocateLoopbackPort() {
    const server = net.createServer((socket) => socket.destroy());
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing loopback server address');
      return address.port;
    } finally {
      server.close();
    }
  },
  http2Connect(origin) {
    return Effect.acquireRelease(
      Effect.try({ try: () => http2.connect(origin), catch: (cause) => new NodeNetworkError({ cause }) }),
      (client) => Effect.sync(() => client.destroy()),
    ).pipe(
      Effect.flatMap((client) =>
        Effect.tryPromise({
          try: async (signal) => {
            await once(client, 'connect', { signal });
            client.on('error', () => client.destroy());
            return { request: (request: Request) => requestHttp2(client, new URL(origin).origin, request) };
          },
          catch: (cause) => new NodeNetworkError({ cause }),
        }),
      ),
    );
  },
  openDesktopFramePipe({ onData, onClose }) {
    const socket = new net.Socket({ fd: 4, readable: true, writable: false });
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      socket.destroy();
      onClose();
    };
    socket.on('data', (chunk) => {
      onData(typeof chunk === 'string' ? Buffer.from(chunk, 'latin1') : chunk);
    });
    socket.on('error', finish);
    socket.on('close', finish);
    return {
      close() {
        if (closed) return;
        closed = true;
        socket.destroy();
      },
    };
  },
  async createLoopbackForwarder(port, connectStream) {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      // A client reset or a failed guest only ends this connection; unhandled, it would crash the runner.
      socket.on('error', () => socket.destroy());
      socket.once('close', () => sockets.delete(socket));
      connectStream().then(
        (guest) => {
          const stream = Duplex.fromWeb(
            guest as unknown as { readable: NodeReadableStream; writable: NodeWritableStream },
          );
          socket.pipe(stream).pipe(socket);
          socket.once('close', () => stream.destroy());
          stream.once('close', () => socket.destroy());
          stream.once('error', () => socket.destroy());
        },
        () => socket.destroy(),
      );
    });
    const listening = once(server, 'listening');
    server.listen(port, '127.0.0.1');
    await listening;
    return {
      close: () =>
        Effect.runPromise(
          Effect.callback<void>((resume) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => resume(Effect.void));
          }),
        ),
    };
  },
  createHttpProxyServer(handle) {
    const server = http.createServer((request, response) => {
      const decision = handle({
        method: request.method ?? 'GET',
        url: request.url ?? '',
        headers: request.headers,
      });
      if (decision.kind === 'respond') {
        writeProxyResponse(response, decision);
        return;
      }
      const { target } = decision;
      const transport =
        target.protocol === 'https:'
          ? https
          : decision.allowInsecureHttp === true && target.protocol === 'http:'
            ? http
            : undefined;
      const failUpstream = (error: Error) => {
        const fallback = decision.onError?.(error);
        if (!response.headersSent) {
          if (fallback) writeProxyResponse(response, fallback);
          else {
            response.writeHead(502);
            response.end();
          }
        } else {
          response.destroy();
        }
      };
      if (!transport) {
        failUpstream(new Error(`Unsupported upstream protocol: ${target.protocol}`));
        return;
      }
      const upstream = transport.request(
        target,
        { method: decision.method ?? request.method, headers: toOutgoingHeaders(decision.headers) },
        (upstreamResponse) => {
          response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
          upstreamResponse.pipe(response);
        },
      );
      upstream.on('error', failUpstream);
      request.on('aborted', () => upstream.destroy());
      request.pipe(upstream);
    });
    return {
      async listenSocket(socketPath) {
        const listening = once(server, 'listening');
        server.listen(socketPath);
        await listening;
      },
      async listenTcp(host, port) {
        const listening = once(server, 'listening');
        server.listen(port, host);
        await listening;
        const address = server.address();
        if (address === null || typeof address === 'string') {
          throw new Error('HTTP proxy server did not report a listening port.');
        }
        return { port: address.port };
      },
      close() {
        return Effect.runPromise(
          Effect.callback<void>((resume) => {
            server.close(() => resume(Effect.void));
            server.closeAllConnections();
          }),
        );
      },
    };
  },
  async serveUnixLineSocket(options) {
    const server = net.createServer((socket) => {
      let buffered = '';
      const handle = async (line: string): Promise<void> => {
        const reply = await options.handleLine(line);
        if (socket.writable) socket.write(`${reply}\n`);
      };
      socket.on('data', (chunk: Buffer) => {
        buffered += chunk.toString('utf8');
        let newline = buffered.indexOf('\n');
        while (newline !== -1) {
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          void handle(line);
          newline = buffered.indexOf('\n');
        }
      });
      socket.on('error', () => socket.destroy());
    });
    await mkdir(dirname(options.socketPath), { recursive: true });
    await rm(options.socketPath, { force: true });
    const listening = once(server, 'listening');
    server.listen(options.socketPath);
    await listening;
    if (options.onError) server.on('error', options.onError);
    return {
      async close() {
        await Effect.runPromise(
          Effect.callback<void>((resume) => {
            server.close(() => resume(Effect.void));
          }),
        );
        await rm(options.socketPath, { force: true });
      },
    };
  },
  requestUnixLineSocket(socketPath, line, signal) {
    return runPreservingError(
      Effect.callback<string, ForwardedError>((resume) => {
        if (signal?.aborted) {
          resume(
            Effect.fail(
              new ForwardedError({ cause: signal.reason instanceof Error ? signal.reason : new Error('Aborted') }),
            ),
          );
          return;
        }
        const socket = net.createConnection(socketPath);
        let buffered = '';
        let settled = false;
        const finish = (cb: () => void) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          socket.off('connect', onConnect);
          socket.off('data', onData);
          socket.off('error', onError);
          socket.destroy();
          cb();
        };
        const onAbort = () => {
          finish(() =>
            resume(
              Effect.fail(
                new ForwardedError({ cause: signal?.reason instanceof Error ? signal.reason : new Error('Aborted') }),
              ),
            ),
          );
        };
        const onConnect = () => {
          socket.write(`${line}\n`);
        };
        const onData = (chunk: Buffer) => {
          buffered += chunk.toString('utf8');
          const newline = buffered.indexOf('\n');
          if (newline === -1) return;
          const responseLine = buffered.slice(0, newline);
          finish(() => resume(Effect.succeed(responseLine)));
        };
        const onError = (error: Error) => {
          finish(() => resume(Effect.fail(new ForwardedError({ cause: error }))));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        socket.on('connect', onConnect);
        socket.on('data', onData);
        socket.on('error', onError);
        return Effect.sync(() => {
          finish(() => undefined);
        });
      }),
    );
  },
  async createLifelineServer(options) {
    const connections = new Set<net.Socket>();
    const server = net.createServer((connection) => {
      connection.unref();
      connection.resume();
      connections.add(connection);
      connection.on('close', () => connections.delete(connection));
    });
    const listening = once(server, 'listening');
    server.listen(options.path ? { path: options.path } : { host: '127.0.0.1', port: 0 });
    await listening;
    if (options.onError) server.on('error', options.onError);
    server.unref();
    let address: string;
    if (options.path) {
      address = options.path;
    } else {
      const bound = server.address();
      if (!bound || typeof bound === 'string') {
        server.close();
        throw new Error('Missing runner lifeline address');
      }
      address = `tcp://127.0.0.1:${bound.port}`;
    }
    return {
      address,
      close() {
        for (const connection of connections) connection.destroy();
        connections.clear();
        server.close();
      },
    };
  },
  connectLifelineSocket(target) {
    if (target.startsWith('tcp://')) {
      const address = new URL(target);
      if (address.hostname !== '127.0.0.1') throw new Error('Runner lifeline must be loopback');
      return net.connect({ host: address.hostname, port: Number(address.port) });
    }
    return net.connect(target);
  },
};
