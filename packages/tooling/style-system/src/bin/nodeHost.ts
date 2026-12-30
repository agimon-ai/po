import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from '@modelcontextprotocol/node';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import type { BundlerChildLauncher } from '../services/BundlerService/childLauncher';
import type { StyleSystemHost, StyleSystemHttpServer } from '../services/host';

export interface StyleSystemIpcChildHost {
  readonly isConnected: () => boolean;
  onMessage(listener: (message: unknown) => void): void;
  onceDisconnect(listener: () => void): void;
  onceSignal(signal: 'SIGINT' | 'SIGTERM', listener: () => void): void;
  send(message: unknown, callback?: (error: Error | null) => void): void;
  exit(code: number): never;
}
/** Create the Node-backed host adapter for CLI and standalone Node entrypoints. */
export function createNodeStyleSystemHost(): StyleSystemHost {
  return {
    fs: fs as StyleSystemHost['fs'],
    path: {
      sep: path.sep,
      basename: path.basename,
      dirname: path.dirname,
      extname: path.extname,
      isAbsolute: path.isAbsolute,
      join: path.join,
      normalize: path.normalize,
      parse: path.parse,
      relative: path.relative,
      resolve: path.resolve,
    },
    os: {
      homedir: os.homedir,
      tmpdir: os.tmpdir,
    },
    sqlite: {
      open: (filename) =>
        new DatabaseSync(filename) as unknown as ReturnType<NonNullable<StyleSystemHost['sqlite']>['open']>,
    },
    module: {
      createRequire: (filename) => createRequire(filename),
    },
    url: {
      fileURLToPath: (url) => fileURLToPath(url),
    },
    http: {
      createServer: <TRequest, TResponse>(requestListener: (req: TRequest, res: TResponse) => void) =>
        createServer((req: IncomingMessage, res: ServerResponse) =>
          requestListener(req as unknown as TRequest, res as unknown as TResponse),
        ) as unknown as StyleSystemHttpServer,
    },
    mcpTransport: {
      createHttpServer: (handler, { loopback }) => {
        const serve = toNodeHandler(handler);
        const validateHost = localhostHostValidation();
        const validateOrigin = localhostOriginValidation();
        return createServer((req: IncomingMessage, res: ServerResponse) => {
          if (req.url?.split('?')[0] !== '/mcp' || !['POST', 'GET', 'DELETE'].includes(req.method ?? '')) {
            res.writeHead(404).end();
            return;
          }
          if (loopback && (!validateHost(req, res) || !validateOrigin(req, res))) return;
          void serve(req, res).catch((error: unknown) => {
            console.error(`MCP HTTP request failed: ${error instanceof Error ? error.message : String(error)}`);
            if (!res.headersSent) res.writeHead(500).end();
          });
        }) as unknown as StyleSystemHttpServer;
      },
      serveStdio: (factory, options) => serveStdio(factory, options),
    },
    thumbnail: {
      encode: async (input, { width, height, quality }) => {
        const { default: sharp } = await import('sharp');
        const resized = () =>
          sharp(input).resize(width, height, {
            fit: 'cover',
            position: 'top',
          });
        try {
          const buffer = await resized().webp({ quality }).toBuffer();
          const bytes = new Uint8Array(buffer.byteLength);
          bytes.set(buffer);
          return { bytes, contentType: 'image/webp', format: 'webp', width, height };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`Thumbnail WebP encoding failed, falling back to PNG: ${message}`);
          const buffer = await resized().png().toBuffer();
          const bytes = new Uint8Array(buffer.byteLength);
          bytes.set(buffer);
          return { bytes, contentType: 'image/png', format: 'png', width, height };
        }
      },
    },
    process: {
      cwd: () => process.cwd(),
      env: process.env,
      pid: process.pid,
      getuid: typeof process.getuid === 'function' ? () => process.getuid!() : undefined,
      exit: (code) => process.exit(code),
      setExitCode: (code) => {
        process.exitCode = code;
      },
      onSignal: (signal, listener) => {
        process.on(signal, listener);
      },
      writeStdout: (chunk) => {
        process.stdout.write(chunk);
      },
      writeStderr: (chunk) => {
        process.stderr.write(chunk);
      },
    },
  };
}

/** Create the Node-backed child bundler launcher for CLI and standalone Node entrypoints. */
export function createNodeBundlerChildLauncher(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): BundlerChildLauncher {
  return (entry) =>
    spawn(process.execPath, [fileURLToPath(entry)], {
      env: { ...environment, ELECTRON_RUN_AS_NODE: '1' },
      detached: true,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
}

/** Create the Node-backed IPC child process host for vite-child worker entrypoints. */
export function createNodeIpcChildHost(): StyleSystemIpcChildHost {
  return {
    isConnected: () => process.connected,
    onMessage: (listener) => {
      process.on('message', listener);
    },
    onceDisconnect: (listener) => {
      process.once('disconnect', listener);
    },
    onceSignal: (signal, listener) => {
      process.once(signal, listener);
    },
    send: (message, callback) => {
      if (callback) {
        process.send?.(message, callback);
      } else {
        process.send?.(message);
      }
    },
    exit: (code) => process.exit(code),
  };
}
