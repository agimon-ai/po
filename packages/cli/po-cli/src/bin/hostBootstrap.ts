import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { type Duplex, Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import {
  AsyncContext,
  ExecutionEnvFactory,
  HostCrypto,
  ModuleLoader,
  HostTerminal,
  HostRuntime,
  HostProcess,
  HostNetwork,
} from '@agimon-ai/po-contract';
import { makePlatform } from '@agimon-ai/po-core/platform';
import {
  createNodePlatformLayer,
  createNodeScriptRealm,
  NodeObservabilityLive,
  runExecutable,
  type NodePlatformOptions,
  openReadOnlyNodeSqliteDatabase,
  withBrokerLockGuard,
  validateDurableSessionFile,
  createNodeSessionStorage,
  createRegistryOsCapabilities,
  openPostgresSessionStores,
  sanitizedLogger,
} from '@agimon-ai/po-host-node';
import * as codex from '@agimon-ai/po-host-node/codexOAuth';
import * as budgets from '@agimon-ai/po-host-node/executionBudget';
import * as modules from '@agimon-ai/po-host-node/moduleResolution';
import * as piSettings from '@agimon-ai/po-host-node/piSettings';
import { manifestName } from '@agimon-ai/po-host-node/poPackage';
import { getValidatedRuntimeEnvironment } from '@agimon-ai/po-host-node/runtimeEnvironment';
import { canonicalModulePath } from '@agimon-ai/po-host-node/runtimeIdentity';
import * as packages from '@agimon-ai/po-host-node/runtimePackages';
import * as web from '@agimon-ai/po-host-node/webCompositions';
import * as workspace from '@agimon-ai/po-host-node/workspaceRegistry';
import { codexFeatureStatus, registerCodexOAuth } from '@agimon-ai/po-provider/codex';
import type {
  CommandResult,
  DevProxySocketFactory,
  DevProxyTransport,
  PublicFileShareFileSystem,
  RemoteServerFactory,
  RemoteWebSocketServerFactory,
  TailcatChildProcess,
  TailcatFileSystem,
  TailcatSpawnProcess,
  TunnelChildProcess,
  TunnelExecFile,
  TunnelFileSystem,
  TunnelSpawnProcess,
  TunnelSyncFileSystem,
} from '@agimon-ai/po-remote';
import { WebSecurityCrypto } from '@agimon-ai/po-web-security/node';
import { Context, Data, Effect, Layer, Path, Result } from 'effect';
import WebSocket, { WebSocketServer } from 'ws';

import { createLiveIsolate, type NodeIsolateOptions } from '../builders/isolate';

export {
  createNodePhysicalWatchRegistry,
  type NodePhysicalWatchRegistry,
  type DirectoryWatch,
} from '@agimon-ai/po-host-node';
export type {
  NodePlatformOptions,
  createNodePlatformLayer,
  NodeObservabilityOptions,
  BrokerLockOwnership,
} from '@agimon-ai/po-host-node';
export type { GlobalNativeBuild, GlobalWebBuild, GlobalWebBuildPlugin } from '@agimon-ai/po-host-node/webCompositions';
export type { InstallRuntimePackagesOptions } from '@agimon-ai/po-host-node/runtimePackages';

const drivers = {
  registerCodexOAuth,
  createModelRuntime: async (options: { authPath: string; modelsPath: string; refreshOnCreate: boolean }) => {
    const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
    const { registerBuiltinModelAdditions } = await import('@agimon-ai/po-provider/piRuntime');
    const modelRuntime = await ModelRuntime.create(options);
    registerBuiltinModelAdditions(modelRuntime);
    return modelRuntime;
  },
  loadPackageManager: async () => {
    const { DefaultPackageManager, SettingsManager } = await import('@earendil-works/pi-coding-agent');
    return { DefaultPackageManager, SettingsManager };
  },
  WebSocket,
  codexFeatureStatus,
  codex,
  budgets,
  modules,
  packages,
  workspace,
  createRegistryOsCapabilities,
  piSettings,
  manifestName,
  getValidatedRuntimeEnvironment,
  canonicalModulePath,
  web,
  openReadOnlyNodeSqliteDatabase,
  withBrokerLockGuard,
  validateDurableSessionFile,
  createNodeSessionStorage,
  openPostgresSessionStores,
  sanitizedLogger,
  NodeObservabilityLive,
  runExecutable,
  createNodeScriptRealm,
};
export class CliDrivers extends Context.Service<CliDrivers, typeof drivers>()('po/cli-drivers') {}

export interface CliChildProcess {
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  readonly stdin?: { readonly destroyed: boolean; write(chunk: string): boolean };
  readonly stdout?: { on(event: 'data', listener: (chunk: Uint8Array) => void): unknown };
  kill(signal?: string): boolean;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
}

export interface CliBuildChildProcess {
  readonly pid?: number;
  readonly stderr: {
    on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
    destroy(): unknown;
  } | null;
  kill(signal?: string): boolean;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'close', listener: (status: number | null, signal: string | null) => void): unknown;
  on(event: 'exit', listener: (status: number | null, signal: string | null) => void): unknown;
}

export interface CliBackgroundSpawnOptions {
  readonly cwd?: string;
  readonly env: Record<string, string | undefined>;
  readonly stdio: 'ignore';
  readonly detached: boolean;
  readonly windowsHide: boolean;
}

export interface CliBackgroundChildProcess {
  unref(): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null) => void): unknown;
}

export interface CliProcessControlService {
  spawnMcpStdio(
    command: string,
    args: readonly string[],
    options: { cwd: string; env: Record<string, string | undefined> },
  ): CliChildProcess;
  spawnInherited(command: string, args: readonly string[]): CliChildProcess;
  spawnSupervised(command: string, args: readonly string[], env: Record<string, string | undefined>): CliChildProcess;
  spawnDetachedStderr(
    command: string,
    args: readonly string[],
    options: { cwd: string; env: Record<string, string | undefined>; detached: boolean },
  ): CliBuildChildProcess;
  spawnBackground(
    command: string,
    args: readonly string[],
    options: CliBackgroundSpawnOptions,
  ): CliBackgroundChildProcess;
  spawnSyncUtf8(
    command: string,
    args: readonly string[],
    options: { timeout: number },
  ): { readonly status: number | null; readonly stdout: string };
  execFileSyncUtf8(file: string, args: readonly string[]): string;
  signalListenerCount(signal: string): number;
}

const cliProcessControl: CliProcessControlService = {
  spawnMcpStdio: (command, args, options) =>
    spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'ignore'],
    }) as unknown as CliChildProcess,
  spawnInherited: (command, args) => spawn(command, [...args], { stdio: 'inherit' }) as unknown as CliChildProcess,
  spawnSupervised: (command, args, env) =>
    spawn(command, [...args], { env, stdio: ['inherit', 'inherit', 'inherit', 'ipc'] }) as unknown as CliChildProcess,
  spawnDetachedStderr: (command, args, options) =>
    spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: options.detached,
    }) as unknown as CliBuildChildProcess,
  spawnBackground: (command, args, options) =>
    spawn(command, [...args], {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      env: options.env,
      stdio: options.stdio,
      detached: options.detached,
      windowsHide: options.windowsHide,
    }) as unknown as CliBackgroundChildProcess,
  spawnSyncUtf8: (command, args, options) => {
    const result = spawnSync(command, [...args], {
      encoding: 'utf8',
      timeout: options.timeout,
    });
    return { status: result.status, stdout: result.stdout ?? '' };
  },
  execFileSyncUtf8: (file, args) => execFileSync(file, [...args], { encoding: 'utf8' }),
  signalListenerCount: (signal) => process.listenerCount(signal),
};
export class CliProcessControl extends Context.Service<CliProcessControl, CliProcessControlService>()(
  'po/cli-process-control',
) {}

export type CliHostControlFilesService = Pick<
  typeof fs,
  | 'stat'
  | 'lstat'
  | 'realpath'
  | 'mkdir'
  | 'mkdtemp'
  | 'open'
  | 'writeFile'
  | 'readFile'
  | 'cp'
  | 'rename'
  | 'unlink'
  | 'rm'
  | 'rmdir'
>;
const cliHostControlFiles: CliHostControlFilesService = {
  stat: fs.stat,
  lstat: fs.lstat,
  realpath: fs.realpath,
  open: fs.open,
  mkdir: fs.mkdir,
  mkdtemp: fs.mkdtemp,
  cp: fs.cp,
  rm: fs.rm,
  writeFile: fs.writeFile,
  readFile: fs.readFile,
  rename: fs.rename,
  unlink: fs.unlink,
  rmdir: fs.rmdir,
};
export class CliHostControlFiles extends Context.Service<CliHostControlFiles, CliHostControlFilesService>()(
  'po/cli-host-control-files',
) {}

export type CliCompositionFilesService = Pick<typeof fs, 'cp' | 'link' | 'symlink'> & {
  existsSync: typeof existsSync;
  readFileSync: typeof readFileSync;
  realpathSync: typeof realpathSync;
  statSync: typeof statSync;
};
const cliCompositionFiles: CliCompositionFilesService = {
  cp: fs.cp,
  link: fs.link,
  symlink: fs.symlink,
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
};
export class CliCompositionFiles extends Context.Service<CliCompositionFiles, CliCompositionFilesService>()(
  'po/cli-composition-files',
) {}

export interface CliHttpSocket {
  readonly localAddress?: string;
  readonly remoteAddress?: string;
}

export interface CliUpgradeSocket {
  readonly destroyed: boolean;
  write(chunk: string | Uint8Array): unknown;
  destroy(): unknown;
}

export interface CliHttpHeaders {
  authorization?: string;
  host?: string;
  origin?: string;
  'if-match'?: string;
  [header: string]: string | string[] | undefined;
}

export interface CliIncomingRequest extends AsyncIterable<unknown> {
  readonly method?: string;
  readonly url?: string;
  readonly aborted: boolean;
  readonly headers: CliHttpHeaders;
  readonly socket: CliHttpSocket;
}

export interface CliServerResponse {
  readonly destroyed: boolean;
  readonly writableEnded: boolean;
  readonly errored: Error | null;
  readonly headersSent: boolean;
  readonly statusCode: number;
  setHeader(name: string, value: string | number | readonly string[]): unknown;
  writeHead(statusCode: number, headers?: Record<string, string | number | readonly string[]>): unknown;
  end(chunk?: string | Uint8Array): unknown;
  destroy(): unknown;
  once(event: 'close' | 'finish', listener: () => void): unknown;
}

export interface CliHttpServer {
  listen(port: number, host: string, listeningListener: () => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  on(
    event: 'upgrade',
    listener: (request: CliIncomingRequest, socket: CliUpgradeSocket, head: Buffer) => void,
  ): unknown;
  address(): { readonly port: number } | string | null;
  closeAllConnections(): void;
  close(callback: (error?: Error) => void): unknown;
}

export interface CliHeadlessHttpService {
  createWebSocketServer(maxPayload?: number): WebSocketServer;
  createServer(handler: (request: CliIncomingRequest, response: CliServerResponse) => void): CliHttpServer;
  requestBodyToWeb(request: CliIncomingRequest): ReadableStream<Uint8Array>;
  writeWebBody(
    body: ReadableStream<Uint8Array>,
    response: CliServerResponse,
    onChunk?: (bytes: number) => void,
  ): Promise<void>;
  handleUpgrade(
    server: WebSocketServer,
    request: CliIncomingRequest,
    socket: CliUpgradeSocket,
    head: Uint8Array,
    callback: (client: WebSocket) => void,
  ): void;
}

const cliHeadlessHttp: CliHeadlessHttpService = {
  createWebSocketServer: (maxPayload) =>
    new WebSocketServer({ noServer: true, ...(maxPayload === undefined ? {} : { maxPayload }) }),
  createServer: (handler) =>
    createServer((request, response) =>
      handler(request as unknown as CliIncomingRequest, response as unknown as CliServerResponse),
    ) as unknown as CliHttpServer,
  requestBodyToWeb: (request) =>
    Readable.toWeb(request as unknown as IncomingMessage) as unknown as ReadableStream<Uint8Array>,
  async writeWebBody(webBody, response, onChunk) {
    const body = Readable.fromWeb(webBody as unknown as import('node:stream/web').ReadableStream<Uint8Array>);
    const destination = response as unknown as ServerResponse;
    if (onChunk === undefined) {
      await pipeline(body, destination);
      return;
    }
    await pipeline(
      body,
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          onChunk(chunk.byteLength);
          callback(null, chunk);
        },
      }),
      destination,
    );
  },
  handleUpgrade(server, request, socket, head, callback) {
    server.handleUpgrade(
      request as unknown as IncomingMessage,
      socket as unknown as Duplex,
      Buffer.from(head),
      callback,
    );
  },
};
export class CliHeadlessHttp extends Context.Service<CliHeadlessHttp, CliHeadlessHttpService>()(
  'po/cli-headless-http',
) {}

export interface CliRemoteHostService {
  readonly devProxyTransport: DevProxyTransport;
  readonly tunnelFs: TunnelFileSystem;
  readonly tunnelSyncFs: TunnelSyncFileSystem;
  readonly tunnelSpawnProcess: TunnelSpawnProcess;
  readonly tunnelRunCommand: (binary: string, args: string[]) => Promise<CommandResult>;
  readonly tunnelExecFile: TunnelExecFile;
  readonly tailcatFs: TailcatFileSystem;
  readonly tailcatSpawnProcess: TailcatSpawnProcess;
  readonly publicFileShareFs: PublicFileShareFileSystem;
  readonly createRemoteServer: RemoteServerFactory;
  readonly createWebSocketServer: RemoteWebSocketServerFactory;
  readonly createWebSocket: DevProxySocketFactory;
}

class DevProxyTransportFailure extends Data.TaggedError('DevProxyTransportFailure')<{
  readonly cause: unknown;
}> {}

const cliRemoteHost: CliRemoteHostService = {
  async devProxyTransport(input) {
    const outcome = await cliHost.run(
      Effect.callback<Awaited<ReturnType<DevProxyTransport>>, DevProxyTransportFailure>((resume) => {
        let settled = false;
        let bodyStream: Readable | undefined;
        const request = httpRequest(
          {
            host: input.host,
            port: input.port,
            path: input.path,
            method: input.method,
            headers: input.headers,
            signal: input.signal,
          },
          (incoming) => {
            if (settled) {
              incoming.resume();
              return;
            }
            settled = true;
            const status = incoming.statusCode;
            const empty = status === 204 || status === 304;
            if (empty) incoming.resume();
            resume(
              Effect.succeed({
                status,
                headers: incoming.headers,
                body: empty ? null : (Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>),
              }),
            );
          },
        );
        request.once('error', (error) => {
          if (settled) return;
          settled = true;
          resume(Effect.fail(new DevProxyTransportFailure({ cause: error })));
        });
        if (input.body === null) {
          request.end();
        } else {
          bodyStream = Readable.fromWeb(input.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>);
          bodyStream.once('error', (error) => {
            request.destroy(error);
            if (settled) return;
            settled = true;
            resume(Effect.fail(new DevProxyTransportFailure({ cause: error })));
          });
          bodyStream.pipe(request);
        }
        return Effect.sync(() => {
          if (settled) return;
          settled = true;
          bodyStream?.destroy();
          request.destroy();
        });
      }).pipe(Effect.result),
    );
    if (Result.isFailure(outcome)) {
      const { cause } = outcome.failure;
      throw cause instanceof Error ? cause : new Error('Dev proxy request failed.', { cause });
    }
    return outcome.success;
  },
  tunnelFs: {
    constants: fs.constants,
    access: fs.access,
    rm: fs.rm,
    mkdir: fs.mkdir,
    chmod: fs.chmod,
    realpath: fs.realpath,
    readFile: fs.readFile,
    writeFile: fs.writeFile,
  },
  tunnelSyncFs: {
    readFileSync,
    rmSync,
  },
  tunnelSpawnProcess: (binary, args, options) => spawn(binary, [...args], options) as unknown as TunnelChildProcess,
  tunnelRunCommand: (binary, args) =>
    cliHost.run(
      Effect.callback<CommandResult>((resume) => {
        let settled = false;
        const child = execFile(
          binary,
          [...args],
          { timeout: 60_000, maxBuffer: 1024 * 1024 },
          (error, stdout, stderr) => {
            if (settled) return;
            settled = true;
            resume(
              Effect.succeed({
                ok: error === null,
                stdout: String(stdout),
                stderr: String(stderr) || (error?.message ?? ''),
              }),
            );
          },
        );
        return Effect.sync(() => {
          if (settled) return;
          settled = true;
          child.kill();
        });
      }),
    ),
  tunnelExecFile: (binary, args, options, callback) => execFile(binary, [...args], options, callback),
  tailcatFs: {
    access: fs.access,
    mkdir: fs.mkdir,
    writeFile: fs.writeFile,
    chmod: fs.chmod,
    readFile: fs.readFile,
  },
  tailcatSpawnProcess: (command, args, options) => spawn(command, [...args], options) as unknown as TailcatChildProcess,
  publicFileShareFs: {
    realpath: fs.realpath,
    lstat: fs.lstat,
    async openReadOnlyNoFollow(filePath) {
      const handle = await fs.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      return {
        stat: () => handle.stat(),
        close: () => handle.close(),
        stream: (size) =>
          Readable.toWeb(handle.createReadStream({ start: 0, end: size - 1 })) as unknown as ReadableStream<Uint8Array>,
      };
    },
  },
  createRemoteServer: (onRequest, tls) =>
    tls === undefined ? createServer(onRequest) : createHttpsServer(tls, onRequest),
  createWebSocketServer: (options) => new WebSocketServer(options),
  createWebSocket: (target, protocols, options) =>
    protocols === undefined || protocols.length === 0
      ? new WebSocket(target, options)
      : new WebSocket(target, [...protocols], options),
};
export class CliRemoteHost extends Context.Service<CliRemoteHost, CliRemoteHostService>()('po/cli-remote-host') {}

// CLI commands also run without a server. Only synchronous, unscoped defaults belong here.
export const cliHost = Effect.runSync(
  Effect.gen(function* () {
    const run = Effect.runPromiseWith(yield* Effect.context<never>());
    const tracer = yield* Effect.tracer;
    const environments = yield* ExecutionEnvFactory;
    const process = yield* HostProcess;
    const network = yield* HostNetwork;
    if (!network.isIP || !process.signalNumber) throw new Error('CLI requires IP and signal lookup.');
    const runtime = yield* HostRuntime;
    const hostCrypto = yield* HostCrypto;
    const webSecurityCrypto = yield* WebSecurityCrypto;
    const moduleLoader = yield* ModuleLoader;
    const asyncContext = yield* AsyncContext;
    if (!asyncContext.bind) throw new Error('CLI requires host async context binding');
    const boundDrivers = yield* CliDrivers;
    const processControl = yield* CliProcessControl;
    const hostControlFiles = yield* CliHostControlFiles;
    const compositionFiles = yield* CliCompositionFiles;
    const headlessHttp = yield* CliHeadlessHttp;
    const remoteHost = yield* CliRemoteHost;
    const path = yield* Path.Path;
    return {
      drivers: boundDrivers,
      tracer,
      processControl: { ...processControl, signalNumber: process.signalNumber.bind(process) },
      hostControlFiles,
      compositionFiles,
      headlessHttp,
      remoteHost,
      hostCrypto,
      webSecurityCrypto,
      moduleLoader,
      asyncContext,
      run,
      bindAsyncContext: asyncContext.bind.bind(asyncContext),
      runExecutable: async (...args: Parameters<typeof runExecutable>) => boundDrivers.runExecutable(...args),
      path,
      runtime,
      isIP: network.isIP.bind(network),
      openDesktopFramePipe: network.openDesktopFramePipe?.bind(network),
      hostProcess: process,
      execPath: process.execPath,
      get homeDirectory() {
        if (!runtime.homeDirectory) throw new Error('An admitted home directory is required.');
        return runtime.homeDirectory;
      },
      terminal: yield* HostTerminal,
      hostname: () => {
        if (!process.hostname) throw new Error('Host name is unavailable.');
        return process.hostname();
      },
      async sleep(ms: number, signal?: AbortSignal) {
        try {
          await run(Effect.sleep(ms), { signal });
        } catch (error) {
          signal?.throwIfAborted();
          throw error;
        }
      },
      files: (cwd = process.cwd()) => environments.create({ cwd }),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        createNodePlatformLayer(),
        Layer.succeed(CliDrivers)(drivers),
        Layer.succeed(CliProcessControl)(cliProcessControl),
        Layer.succeed(CliHostControlFiles)(cliHostControlFiles),
        Layer.succeed(CliCompositionFiles)(cliCompositionFiles),
        Layer.succeed(CliHeadlessHttp)(cliHeadlessHttp),
        Layer.succeed(CliRemoteHost)(cliRemoteHost),
      ),
    ),
  ),
);

export const { path } = cliHost;
export const pathDelimiter = path.sep === '\\' ? ';' : ':';
const runPath = <A>(operation: Effect.Effect<A, { readonly cause?: unknown }>) =>
  Effect.runSync(operation.pipe(Effect.mapError((error) => error.cause ?? error)));
export const fileURLToPath = (url: string | URL) =>
  runPath(cliHost.path.fromFileUrl(typeof url === 'string' ? new URL(url) : url));
export const pathToFileURL = (file: string) => runPath(cliHost.path.toFileUrl(file));
export const createNodeIsolate = (options?: NodeIsolateOptions) =>
  createLiveIsolate(cliHost.drivers.createNodeScriptRealm, options);
export const createCliPlatform = (
  options: Pick<NodePlatformOptions, 'homeDirectory' | 'temporaryDirectory' | 'sessionsRoot'> = {},
) => Effect.runSync(Effect.provide(makePlatform, createNodePlatformLayer(options)));
