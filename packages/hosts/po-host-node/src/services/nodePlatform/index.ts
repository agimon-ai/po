import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { ExecutionEnv } from '@agimon-ai/po-agent/env';
import {
  AsyncContext,
  ExecutionEnvFactory,
  HostCrypto,
  HostNetwork,
  HostProcess,
  HostRuntime,
  HostTelemetry,
  HostTerminal,
  ModuleLoader,
  RuntimeMetrics,
  WorkerThreads,
  VaultKeyFiles,
  type PoArtifactFilesDriver,
  type PoAttachmentFiles,
  type PoGuardedFiles,
  type PoIpcWorkerService,
  type PoLocalFileReader,
  type PoPackageResource,
  type PoPrivateDocuments,
  type PoPrivateSocketDirectories,
  type PoPrivateSpoolFiles,
  type PoExtendedProcessSpawner,
  type PoProcessSpawner,
  type PoSessionDirectoryDriver,
  type PoSqliteContractService,
  type PoVaultKeyFiles,
  type PoWorkspaceCacheConfig,
  type PoWorkspaceCacheFactory,
  type PoHostRuntimeService,
  type PoHostTerminalService,
  type PoModuleLoaderService,
  type PoWorkerThreadsService,
  Sqlite,
} from '@agimon-ai/po-contract';
import { ObservabilityLoggerLayer } from '@agimon-ai/po-contract/observability';
import type { HistoryOwnership, PoSessionStorageService } from '@agimon-ai/po-persist';
import type { SqliteDatabase } from '@agimon-ai/po-persist/sqlite';
import { type PoProtocolService, poProtocol, PoTransportLive } from '@agimon-ai/po-transport';
import { Effect, Layer, Path } from 'effect';
import { Digest } from 'effect/crypto';

import { nodeArtifactFiles } from '../artifactFiles';
import { makeNodeAttachmentFiles, nodeAttachmentFiles } from '../attachmentFiles';
import { NodeExecutionEnv, type NodeWatchOptions } from '../envNode';
import { nodeGuardedFiles } from '../guardedFiles';
import { nodeLocalFiles } from '../localFiles';
import { nodeAsyncContext } from '../nodeAsyncContext';
import { nodeHostCrypto, nodeWebSecurityCrypto, NodeWebSecurityCryptoLive } from '../nodeHostCrypto';
import { nodeHostProcess } from '../nodeHostProcess';
import { nodeModuleLoader } from '../nodeModuleLoader';
import { nodeNetwork } from '../nodeNetwork';
import { NodeObservabilityLive, type NodeObservabilityOptions } from '../nodeObservability';
import { nodeRuntimeMetrics } from '../nodeRuntimeMetrics';
import { createNodeSessionStorage, NodeSessionStorageLive } from '../nodeSessionStorage';
import { nodeTerminal } from '../nodeTerminal';
import { nodeVaultKeyFiles } from '../nodeVaultKeyFiles';
import { nodeWorkerThreads } from '../nodeWorkerThreads';
import { nodePackageResource } from '../packageResource';
import { nodePrivateDocuments } from '../privateDocuments';
import { nodePrivateSocketDirectories } from '../privateSocketDirectories';
import { nodePrivateSpoolFiles } from '../privateSpoolFiles';
import { nodeIpcWorkers, nodeSpawnDetachedToLog, nodeSpawnExtendedProcess, nodeSpawnProcess } from '../rawProcess';
import { nodeSessionDirectories } from '../sessionDirectory';
import { openNodeSqliteDatabase as openDatabase } from '../sqliteNode';
import { sqliteFileExists } from '../sqliteNode/driver';
import { openNodeWorkspaceCache } from '../workspaceCache';
import { nodeCwd, nodeDirectories, nodeEnvironment, nodePath } from './sync';
const SQLITE_BUSY = 5;
const SQLITE_OPEN_TIMEOUT_MS = 5_000;
const SQLITE_OPEN_RETRY_MS = 10;

/** Concurrent WAL initialization can return SQLITE_BUSY without waiting for SQLite's busy timeout. */
// The portable type keeps the Node SQLite class out of the emitted declarations.
export async function openNodeSqliteDatabase(file: string): Promise<SqliteDatabase> {
  const deadline = Date.now() + SQLITE_OPEN_TIMEOUT_MS;
  for (;;) {
    try {
      return await openDatabase(file, { busyTimeoutMs: Math.max(0, deadline - Date.now()) });
    } catch (error) {
      if (!(error instanceof Error)) throw new Error(String(error), { cause: error });
      if (!('errcode' in error) || error.errcode !== SQLITE_BUSY || Date.now() >= deadline) throw error;
      await delay(SQLITE_OPEN_RETRY_MS);
    }
  }
}

/** Inspect an existing file without creating it or changing its journal mode. */
export function openReadOnlyNodeSqliteDatabase(file: string): Promise<SqliteDatabase> {
  return openDatabase(file, { mode: 'read-only' });
}

export interface NodePlatformOptions {
  /** Restrict local module and worker entry points after resolving symlinks. */
  readonly admitModule?: (canonicalPath: string) => boolean;
  /** Defaults to the user's home directory. */
  readonly homeDirectory?: string;
  /** Host-admitted Po home directory for disposable caches; defaults to `<homeDirectory>/.po`. */
  readonly poHomeDirectory?: string;
  /** Host-admitted override; defaults to this Node host's OS temporary directory. */
  readonly temporaryDirectory?: string;
  /** Host-selected storage instead of local SQLite files. */
  readonly sessions?: PoSessionStorageService;
  /** Where the launching entry keeps agent sessions. Without it `sessions` refuses every call. */
  readonly sessionsRoot?: string;
  /** Shared ownership for every session this platform opens; created on first open when absent. */
  readonly historyOwnership?: HistoryOwnership;
  /** Host-selected watcher settings; omission retains the upstream defaults. */
  readonly watch?: NodeWatchOptions;
  /** The boot-selected Effect observability pipeline; omission keeps the legacy per-producer exporters. */
  readonly telemetry?: NodeObservabilityOptions;
}

/** What the Node host binds; structurally a po-core `PoPlatform` (po-core tests pin the assignability). */
export interface NodeHostPlatform {
  readonly path: Path.Path;
  readonly asyncContext: typeof nodeAsyncContext;
  readonly hostProcess: typeof nodeHostProcess;
  readonly hostCrypto: typeof nodeHostCrypto;
  readonly webSecurityCrypto: typeof nodeWebSecurityCrypto;
  readonly hostRuntime: PoHostRuntimeService;
  readonly hostNetwork: typeof nodeNetwork;
  readonly workerThreads: PoWorkerThreadsService;
  readonly moduleLoader: PoModuleLoaderService;
  readonly hostTerminal: PoHostTerminalService;
  readonly abiVersion: 1;
  readonly homeDirectory: string;
  readonly temporaryDirectory?: string;
  readonly sessionDirectories: PoSessionDirectoryDriver;
  readonly localFiles: PoLocalFileReader;
  readonly guardedFiles: PoGuardedFiles;
  readonly privateDocuments: PoPrivateDocuments;
  readonly attachmentFiles: PoAttachmentFiles;
  readonly artifactFiles: PoArtifactFilesDriver;
  readonly vaultKeyFiles: PoVaultKeyFiles;
  readonly spawnProcess: PoProcessSpawner;
  readonly spawnExtendedProcess: PoExtendedProcessSpawner;
  readonly spawnDetachedToLog: typeof nodeSpawnDetachedToLog;
  readonly privateSocketDirectories: PoPrivateSocketDirectories;
  readonly privateSpoolFiles: PoPrivateSpoolFiles;
  readonly ipcWorkers: PoIpcWorkerService;
  readonly packageResource: PoPackageResource;
  env(cwd: string): ExecutionEnv;
  readonly sqlite: PoSqliteContractService;
  readonly sessions: PoSessionStorageService;
  readonly protocol: PoProtocolService;
  openWorkspaceCache(input: {
    readonly workspaceId: string;
    readonly workspaceRoot?: string;
    readonly config?: PoWorkspaceCacheConfig;
  }): Promise<PoWorkspaceCacheFactory>;
}

/** The Node host: local files and shell, `node:sqlite` files, and lock-owned durable-v1 sessions. */
export function createNodePlatform(options: NodePlatformOptions = {}): NodeHostPlatform {
  const directories = nodeDirectories(options);
  const poHomeDirectory = options.poHomeDirectory ?? path.join(directories.homeDirectory, '.po');
  return {
    abiVersion: 1,
    ...directories,
    path: nodePath(),
    asyncContext: nodeAsyncContext,
    hostProcess: nodeHostProcess,
    hostCrypto: nodeHostCrypto,
    webSecurityCrypto: nodeWebSecurityCrypto,
    hostRuntime: {
      kind: 'node',
      ...directories,
      sessionDirectories: nodeSessionDirectories,
      localFiles: nodeLocalFiles,
      guardedFiles: nodeGuardedFiles,
      privateDocuments: nodePrivateDocuments,
      attachmentFiles: nodeAttachmentFiles,
      artifactFiles: nodeArtifactFiles,
      spawnProcess: nodeSpawnProcess,
      spawnExtendedProcess: nodeSpawnExtendedProcess,
      spawnDetachedToLog: nodeSpawnDetachedToLog,
      privateSocketDirectories: nodePrivateSocketDirectories,
      privateSpoolFiles: nodePrivateSpoolFiles,
      ipcWorkers: nodeIpcWorkers,
      packageResource: nodePackageResource,
      environment: nodeEnvironment(),
    },
    hostNetwork: nodeNetwork,
    workerThreads: nodeWorkerThreads(options.admitModule, { minimumLogLevel: options.telemetry?.minimumLogLevel }),
    moduleLoader: nodeModuleLoader(options.admitModule),
    hostTerminal: nodeTerminal,
    sessionDirectories: nodeSessionDirectories,
    localFiles: nodeLocalFiles,
    guardedFiles: nodeGuardedFiles,
    privateDocuments: nodePrivateDocuments,
    attachmentFiles: nodeAttachmentFiles,
    artifactFiles: nodeArtifactFiles,
    vaultKeyFiles: nodeVaultKeyFiles,
    spawnProcess: nodeSpawnProcess,
    spawnExtendedProcess: nodeSpawnExtendedProcess,
    spawnDetachedToLog: nodeSpawnDetachedToLog,
    privateSocketDirectories: nodePrivateSocketDirectories,
    privateSpoolFiles: nodePrivateSpoolFiles,
    ipcWorkers: nodeIpcWorkers,
    packageResource: nodePackageResource,
    env: (cwd) =>
      new NodeExecutionEnv({ cwd, watch: options.watch, temporaryDirectory: directories.temporaryDirectory }),
    sqlite: nodeSqlite,
    sessions: createNodeSessionStorage(options),
    protocol: poProtocol,
    openWorkspaceCache: (input) =>
      openNodeWorkspaceCache({
        poHomeDirectory,
        workspaceId: input.workspaceId,
        ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
        ...(input.config !== undefined ? { config: input.config } : {}),
      }),
  };
}

const nodeSqlite = { abiVersion: 1, open: openNodeSqliteDatabase, exists: sqliteFileExists } as const;

/** `node:sqlite` files as the `po/sqlite` service. */
export const NodeSqliteLive: Layer.Layer<Sqlite> = Layer.succeed(Sqlite)(nodeSqlite);

/** Local files and shell rooted at a working directory as the `po/execution-env` service. */
export const NodeExecutionEnvLive = (
  options: Pick<NodePlatformOptions, 'watch' | 'temporaryDirectory'> = {},
): Layer.Layer<ExecutionEnvFactory> => {
  const { temporaryDirectory } = nodeDirectories(options);
  return Layer.succeed(ExecutionEnvFactory)({
    create: (request = {}) =>
      new NodeExecutionEnv({ cwd: request.cwd ?? nodeCwd(), watch: options.watch, temporaryDirectory }),
  });
};

/** This Node process as the `po/host-runtime` service. */
export const NodeHostRuntimeLive = (
  options: Pick<NodePlatformOptions, 'homeDirectory' | 'temporaryDirectory'> = {},
): Layer.Layer<HostRuntime> =>
  Layer.succeed(HostRuntime)({
    kind: 'node',
    ...nodeDirectories(options),
    sessionDirectories: nodeSessionDirectories,
    localFiles: nodeLocalFiles,
    guardedFiles: nodeGuardedFiles,
    privateDocuments: nodePrivateDocuments,
    attachmentFiles: nodeAttachmentFiles,
    artifactFiles: nodeArtifactFiles,
    spawnProcess: nodeSpawnProcess,
    spawnExtendedProcess: nodeSpawnExtendedProcess,
    spawnDetachedToLog: nodeSpawnDetachedToLog,
    privateSocketDirectories: nodePrivateSocketDirectories,
    privateSpoolFiles: nodePrivateSpoolFiles,
    ipcWorkers: nodeIpcWorkers,
    packageResource: nodePackageResource,
    environment: nodeEnvironment(),
  });

/** Every Node host service except the protocol, so a composition adds `PoTransportLive` exactly once. */
export function createNodePlatformBaseLayer(options: NodePlatformOptions = {}) {
  return Layer.mergeAll(
    Layer.succeed(Path.Path)(nodePath()),
    Digest.layerWebCrypto,
    options.telemetry === undefined
      ? NodeHostRuntimeLive(options)
      : Layer.effect(
          HostRuntime,
          Effect.gen(function* () {
            const host = yield* HostTelemetry;
            const context = yield* Layer.build(ObservabilityLoggerLayer(host));
            const runtime = yield* Effect.provide(HostRuntime, NodeHostRuntimeLive(options));
            return { ...runtime, attachmentFiles: makeNodeAttachmentFiles(context) };
          }),
        ).pipe(Layer.provideMerge(NodeObservabilityLive(options.telemetry))),
    Layer.succeed(HostProcess)(nodeHostProcess),
    Layer.succeed(AsyncContext)(nodeAsyncContext),
    Layer.succeed(HostCrypto)(nodeHostCrypto),
    NodeWebSecurityCryptoLive,
    Layer.succeed(HostNetwork)(nodeNetwork),
    Layer.succeed(WorkerThreads)(
      nodeWorkerThreads(options.admitModule, { minimumLogLevel: options.telemetry?.minimumLogLevel }),
    ),
    Layer.succeed(ModuleLoader)(nodeModuleLoader(options.admitModule)),
    Layer.succeed(RuntimeMetrics)(nodeRuntimeMetrics),
    Layer.succeed(HostTerminal)(nodeTerminal),
    Layer.succeed(VaultKeyFiles)(nodeVaultKeyFiles),
    NodeSqliteLive,
    NodeExecutionEnvLive(options),
    NodeSessionStorageLive(options),
  );
}

/** Every Node host service, the default composition entrypoints override per service. */
export function createNodePlatformLayer(options: NodePlatformOptions = {}) {
  return Layer.mergeAll(createNodePlatformBaseLayer(options), PoTransportLive);
}

/** The default Node composition without a sessions root: session storage refuses until an entrypoint gives one. */
export const NodePlatformLive = createNodePlatformLayer();
