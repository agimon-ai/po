import fs from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';

import { HostCrypto, HostRuntime } from '@agimon-ai/po-contract';
import { createNodePlatformBaseLayer } from '@agimon-ai/po-host-node';
import { Effect, Path } from 'effect';
import { WebSocket, WebSocketServer } from 'ws';

import type { WebHttpServer, WebIncomingRequest, WebServerHost, WebServerResponse } from '../adapters/httpServer';

/**
 * Node host implementation for `serveWeb`.
 * Lives under `src/bin/` so runtime adapters stay free of direct Node builtins.
 */
export function createNodeWebServerHost(environment?: Readonly<Record<string, string | undefined>>): WebServerHost {
  const platform = Effect.runSync(
    Effect.gen(function* () {
      const hostPath = yield* Path.Path;
      const hostCrypto = yield* HostCrypto;
      const runtime = yield* HostRuntime;
      if (!hostCrypto.sha256Sync) {
        throw new Error('The Node HostCrypto service does not provide sha256Sync.');
      }
      return {
        environment: environment ?? runtime.environment ?? {},
        path: hostPath,
        crypto: {
          sha256Sync: hostCrypto.sha256Sync.bind(hostCrypto),
          timingSafeEqual: hostCrypto.timingSafeEqual.bind(hostCrypto),
        },
      };
    }).pipe(Effect.provide(createNodePlatformBaseLayer())),
  );

  return {
    environment: platform.environment,
    path: platform.path,
    urlPath: path.posix,
    crypto: platform.crypto,
    files: {
      access: (filePath) => fs.access(filePath),
      stat: (filePath) => fs.stat(filePath),
      readFile: (filePath) => fs.readFile(filePath),
    },
    http: {
      createWebSocketServer: () => new WebSocketServer({ noServer: true }),
      createWebSocket: (target, protocols, options) =>
        protocols === undefined || protocols.length === 0
          ? new WebSocket(target, options)
          : new WebSocket(target, [...protocols], options),
      createServer: (handler) =>
        createServer((request, response) => {
          handler(request as unknown as WebIncomingRequest, response as unknown as WebServerResponse);
        }) as unknown as WebHttpServer,
      async writeWebBody(webBody, response, onError) {
        const source = Readable.fromWeb(webBody as unknown as NodeReadableStream);
        if (onError) source.once('error', onError);
        await pipeline(source, response as unknown as ServerResponse);
      },
      handleUpgrade(server, request, socket, head, callback) {
        server.handleUpgrade(
          request as unknown as IncomingMessage,
          socket as unknown as import('node:stream').Duplex,
          Buffer.from(head.buffer, head.byteOffset, head.byteLength),
          callback,
        );
      },
    },
  };
}
