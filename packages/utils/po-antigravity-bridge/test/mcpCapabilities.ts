import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { McpServerCapabilities } from '../mcp-server.js';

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
    const result = await handle(new Request(`http://${req.headers.host}${req.url}`, init));
    result.headers.forEach((value, key) => res.setHeader(key, value));
    res.writeHead(result.status, result.statusText || undefined);
    if (result.body) await pipeline(Readable.fromWeb(result.body as never), res);
    else res.end();
  } catch {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
}

export function createTestMcpCapabilities(): McpServerCapabilities {
  return {
    http: {
      createHttpServer({ host, port, handle }) {
        return new Promise((resolve, reject) => {
          const server = http.createServer((req, res) => {
            void serve(req, res, handle);
          });
          server.once('error', reject);
          server.listen(port, host, () => {
            const address = server.address();
            if (!address || typeof address === 'string') {
              server.close();
              reject(new Error('Missing HTTP server address'));
              return;
            }
            resolve({
              port: address.port,
              close: () =>
                new Promise<void>((done) => {
                  server.close(() => done());
                  server.closeAllConnections();
                }),
            });
          });
        });
      },
    },
    crypto: {
      timingSafeEqual: (left, right) => timingSafeEqual(left, right),
    },
  };
}
