import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants as fsConstants, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import nodePath from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createNodeRegistryClient } from '@agimon-ai/po-registry-client/node';
import { getRequestListener } from '@hono/node-server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { Effect, Layer, Path } from 'effect';
import { BadArgument } from 'effect/PlatformError';

import {
  ProxyHost,
  type ProxyCrypto,
  type ProxyDirent,
  type ProxyFileHandle,
  type ProxyFileSystem,
  type ProxyHostService,
  type ProxyHttp,
  type ProxyHttpRequest,
  type ProxyHttpResponse,
  type ProxyProcess,
  type ProxyStdio,
} from '../host';

function createNodePath(): Path.Path {
  const windows = nodePath.sep === '\\';
  return Path.make({
    ...nodePath,
    fromFileUrl: (url) =>
      Effect.try({
        try: () => fileURLToPath(url, { windows }),
        catch: (cause) => new BadArgument({ module: 'Path', method: 'fromFileUrl', cause }),
      }),
    toFileUrl: (file) =>
      Effect.try({
        try: () => pathToFileURL(file, { windows }),
        catch: (cause) => new BadArgument({ module: 'Path', method: 'toFileUrl', cause }),
      }),
  });
}

function createNodeFileSystem(watch?: ProxyFileSystem['watch']): ProxyFileSystem {
  return {
    constants: {
      R_OK: fsConstants.R_OK,
    },
    access: (filePath, mode) => fs.access(filePath, mode),
    chmod: (filePath, mode) => fs.chmod(filePath, mode),
    lstat: (filePath) => fs.lstat(filePath),
    mkdir: (filePath, options) => fs.mkdir(filePath, options),
    mkdtemp: (prefix) => fs.mkdtemp(prefix),
    open: (filePath, flags, mode) => fs.open(filePath, flags, mode) as Promise<ProxyFileHandle>,
    readdir: ((dirPath: string, options?: { withFileTypes: true }) =>
      options
        ? (fs.readdir(dirPath, options) as Promise<ProxyDirent[]>)
        : fs.readdir(dirPath)) as ProxyFileSystem['readdir'],
    readFile: ((filePath: string, encoding?: 'utf8' | 'utf-8') =>
      encoding ? fs.readFile(filePath, encoding) : fs.readFile(filePath)) as ProxyFileSystem['readFile'],
    rename: (oldPath, newPath) => fs.rename(oldPath, newPath),
    rm: (filePath, options) => fs.rm(filePath, options),
    stat: (filePath) => fs.stat(filePath),
    unlink: (filePath) => fs.unlink(filePath),
    utimes: (filePath, atime, mtime) => fs.utimes(filePath, atime, mtime),
    watch: watch ?? ((targetPath, options) => fs.watch(targetPath, options)),
    writeFile: (filePath, data, options) => fs.writeFile(filePath, data, options),
  };
}

function createNodeCrypto(): ProxyCrypto {
  return {
    sha1Hex: (data) => createHash('sha1').update(data).digest('hex'),
    sha256: (data) => createHash('sha256').update(data).digest(),
    sha256Hex: (data) => createHash('sha256').update(data).digest('hex'),
    randomBytes: (size) => randomBytes(size),
    timingSafeEqual: (a, b) => a.length === b.length && timingSafeEqual(a, b),
    encryptAes256Gcm: (plaintext, key, iv) => {
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = cipher.update(plaintext, 'utf8', 'base64') + cipher.final('base64');
      return {
        ciphertext,
        tag: cipher.getAuthTag().toString('base64'),
      };
    },
    decryptAes256Gcm: (ciphertext, key, iv, tag) => {
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return decipher.update(ciphertext, 'base64', 'utf8') + decipher.final('utf8');
    },
  };
}

function createNodeHttp(): ProxyHttp {
  const requests = new WeakMap<ProxyHttpRequest, IncomingMessage>();
  const responses = new WeakMap<ProxyHttpResponse, ServerResponse>();

  const unwrap = (req: ProxyHttpRequest, res: ProxyHttpResponse): { req: IncomingMessage; res: ServerResponse } => {
    const rawReq = requests.get(req);
    const rawRes = responses.get(res);
    if (!rawReq || !rawRes) {
      throw new Error('ProxyHttp request/response did not originate from createNodeHttp().createServer()');
    }
    return { req: rawReq, res: rawRes };
  };

  return {
    createServer: (listener) =>
      createServer((req, res) => {
        const proxyReq: ProxyHttpRequest = req;
        const proxyRes: ProxyHttpResponse = {
          get headersSent() {
            return res.headersSent;
          },
          writeHead(statusCode, headers) {
            res.writeHead(statusCode, headers);
            return proxyRes;
          },
          end(chunk) {
            res.end(chunk);
            return proxyRes;
          },
        };
        requests.set(proxyReq, req);
        responses.set(proxyRes, res);
        listener(proxyReq, proxyRes);
      }),
    createFetchListener: (fetch) => {
      const listener = getRequestListener(fetch);
      return async (req, res) => {
        const raw = unwrap(req, res);
        await listener(raw.req, raw.res);
      };
    },
    createMcpRequestHandler: (handler, options) => {
      const nodeHandler = toNodeHandler(handler, options);
      return async (req, res) => {
        const raw = unwrap(req, res);
        await nodeHandler(raw.req, raw.res);
      };
    },
  };
}

function createNodeStdio(): ProxyStdio {
  return {
    serve: (factory, options) => serveStdio(factory, options),
  };
}

function createNodeProcess(): ProxyProcess {
  return {
    get pid() {
      return process.pid;
    },
    get platform() {
      return process.platform;
    },
    get execPath() {
      return process.execPath;
    },
    get argv() {
      return process.argv;
    },
    get env() {
      return process.env;
    },
    cwd: () => process.cwd(),
    ...(typeof process.getuid === 'function' ? { getuid: () => process.getuid!() } : {}),
    kill: (pid, signal) => process.kill(pid, signal),
    exit: (code) => process.exit(code),
    on: (event, listener) => process.on(event, listener),
    stdout: {
      write: (chunk) => process.stdout.write(chunk),
    },
    stdin: {
      on: (event, listener) => process.stdin.on(event, listener),
    },
    spawn: (command, args, options) =>
      spawn(command, [...args], {
        cwd: options?.cwd,
        env: options?.env,
        detached: options?.detached,
        shell: options?.shell,
        stdio: options?.stdio === undefined || typeof options.stdio === 'string' ? options?.stdio : [...options.stdio],
      }),
  };
}

/**
 * Standalone Node host adapter for `@agimon-ai/po-mcp-proxy` CLI roots.
 *
 * Kept strictly inside `src/bin/` so library modules never import Node builtins directly.
 */
export function createNodeProxyHost(options: { watch?: ProxyFileSystem['watch'] } = {}): ProxyHostService {
  const proc = createNodeProcess();
  return {
    registry: createNodeRegistryClient({ environment: proc.env, homeDirectory: os.homedir() }),
    fs: createNodeFileSystem(options.watch),
    path: createNodePath(),
    crypto: createNodeCrypto(),
    http: createNodeHttp(),
    stdio: createNodeStdio(),
    process: proc,
    createAsyncContext: <T>() => new AsyncLocalStorage<T>(),
    homeDirectory: () => os.homedir(),
    temporaryDirectory: () => os.tmpdir(),
  };
}

export const NodeProxyHostLayer: Layer.Layer<ProxyHostService> = Layer.sync(ProxyHost, createNodeProxyHost);

/** Returns true when `moduleUrl` matches the executed Node CLI entrypoint path. */
export function isCliEntrypoint(moduleUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
