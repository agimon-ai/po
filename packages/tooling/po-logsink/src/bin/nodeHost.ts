import { execFile, spawn } from 'node:child_process';
/**
 * Node host adapter for @agimon-ai/po-logsink.
 *
 * Keeps Node builtin imports and process globals isolated behind explicit
 * adapters so library services and utilities receive capabilities via DI.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, watchFile, unwatchFile } from 'node:fs';
import { access, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import Module, { createRequire } from 'node:module';
import { homedir, hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { Context, Effect } from 'effect';

import type { LogSinkHost, LogSinkProcessHost } from '../container/index.js';
import type { CachedEmbeddingModel, EmbeddingHost, EmbeddingModelCache } from '../services/EmbeddingService.js';
import type { HostProcessSample } from '../services/HostProcessSamplerService.js';
import type { HttpServerManagerHost } from '../services/HttpServerManager.js';
import type { LogShardHost } from '../services/LogShardStore.js';
import type { LogStorageHost } from '../services/LogStorageService.js';
import { queryFunctions } from '../services/queryCancellation.js';
import type { StdioTransportHost } from '../transports/stdio.js';
import { fingerprint } from '../utils/collectorRegistry.js';
import type { LogSinkConfigHost } from '../utils/logSinkConfig.js';
import type { WorkspaceRootHost } from '../utils/resolveWorkspaceRoot.js';
import { createNodeTelemetryHost } from './telemetryHost.js';
export async function readPackageVersion(metaUrl: string): Promise<string> {
  const currentDir = path.dirname(fileURLToPath(metaUrl));
  const raw = await readFile(path.join(currentDir, '../package.json'), 'utf-8');
  return (JSON.parse(raw) as { version: string }).version;
}

function execFileText(
  file: string,
  args: readonly string[],
  options?: { maxBuffer?: number },
): Promise<{ stdout: string }> {
  return Effect.runPromise(
    Effect.callback<{ stdout: string }, { readonly _tag: 'ExecFailure'; readonly error: unknown }>((resume) => {
      const child = execFile(file, args, options ?? {}, (error, stdout) => {
        if (error) resume(Effect.fail({ _tag: 'ExecFailure', error }));
        else resume(Effect.succeed({ stdout: String(stdout) }));
      });
      return Effect.sync(() => {
        child.kill();
      });
    }),
  ).catch((failure: unknown) => {
    throw typeof failure === 'object' &&
      failure !== null &&
      '_tag' in failure &&
      failure._tag === 'ExecFailure' &&
      'error' in failure
      ? failure.error
      : failure;
  });
}

export async function listNodeProcesses(
  parsePsOutput: (stdout: string) => HostProcessSample[],
  args: readonly string[],
): Promise<HostProcessSample[]> {
  const { stdout } = await execFileText('ps', args, { maxBuffer: 8 * 1024 * 1024 });
  return parsePsOutput(stdout);
}

export function nodeHostname(): string {
  return hostname();
}

export function statFile(filePath: string) {
  return stat(filePath);
}

export function resolvePath(...segments: string[]): string {
  return path.resolve(...segments);
}

function getEmbeddingCacheRoot(): string {
  return path.join(homedir(), '.log-sink-mcp');
}

function resolveEmbeddingModelDir(modelName: string): string {
  const cacheRoot = path.resolve(getEmbeddingCacheRoot());
  const modelDir = path.resolve(cacheRoot, modelName);
  const relative = path.relative(cacheRoot, modelDir);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Invalid embedding model cache name: ${modelName}`);
  }
  return modelDir;
}

export function createNodeEmbeddingModelCache(): EmbeddingModelCache {
  return {
    async ensureReady(): Promise<void> {
      await mkdir(getEmbeddingCacheRoot(), { recursive: true });
    },
    async read(modelName: string): Promise<CachedEmbeddingModel> {
      const cacheDir = resolveEmbeddingModelDir(modelName);
      const modelPath = path.join(cacheDir, 'model.onnx');
      const tokenizerPath = path.join(cacheDir, 'tokenizer.json');
      const [modelBytes, tokenizerJson] = await Promise.all([
        readFile(modelPath).then((buf) => new Uint8Array(buf)),
        readFile(tokenizerPath, 'utf-8'),
      ]);
      return { modelBytes, tokenizerJson };
    },
    async write(modelName: string, files: CachedEmbeddingModel): Promise<void> {
      const cacheDir = resolveEmbeddingModelDir(modelName);
      const modelPath = path.join(cacheDir, 'model.onnx');
      const tokenizerPath = path.join(cacheDir, 'tokenizer.json');
      await mkdir(cacheDir, { recursive: true });
      await Promise.all([writeFile(modelPath, files.modelBytes), writeFile(tokenizerPath, files.tokenizerJson)]);
    },
  };
}

/**
 * Load the ruvector WASM binding as CJS.
 *
 * The upstream package declares `"type": "module"` but the generated WASM
 * binding JS uses CJS globals (`module`, `exports`, `require`, `__dirname`).
 * Node's ESM loader rejects it, so we compile only this fixed package binding
 * as CJS via `Module._compile`.
 */
export async function loadNodeRuvectorWasmBinding(): Promise<Record<string, unknown>> {
  const esmRequire = createRequire(import.meta.url);
  const mainPath = esmRequire.resolve('ruvector-onnx-embeddings-wasm');
  const pkgDir = path.dirname(mainPath);
  const wasmJsPath = path.join(pkgDir, 'ruvector_onnx_embeddings_wasm.js');

  const code = await readFile(wasmJsPath, 'utf-8');
  const m = new Module(wasmJsPath) as Module & { _compile: (code: string, filename: string) => void };
  m.filename = wasmJsPath;
  m.paths = (Module as unknown as { _nodeModulePaths: (dir: string) => string[] })._nodeModulePaths(pkgDir);
  m._compile(code, wasmJsPath);
  return m.exports as Record<string, unknown>;
}

export function createNodeEmbeddingHost(
  env: Readonly<Record<string, string | undefined>> = process.env,
): EmbeddingHost {
  return {
    env,
    modelCache: createNodeEmbeddingModelCache(),
    loadWasmBinding: loadNodeRuvectorWasmBinding,
  };
}

export const LOG_SINK_GLOBAL_DIR = path.join(homedir(), '.log-sink-mcp', 'global');
export const LOG_SINK_GLOBAL_DB_PATH = path.join(homedir(), '.po-logsink', 'global', 'session.db');

export function createNodeWorkspaceRootHost(): WorkspaceRootHost {
  return {
    cwd: () => process.cwd(),
    existsSync,
    tmpdir,
    path,
  };
}

export function createNodeLogSinkConfigHost(): LogSinkConfigHost {
  return {
    ...createNodeWorkspaceRootHost(),
    env: process.env,
    homedir,
    mkdirSync,
    readFileSync,
  };
}

// Only a one-shot shutdown request. No PID, port, credential or discovery state.
async function shutdownPath(home: string, leaseId: string) {
  const dir = path.join(home, '.po-logsink-stop');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0)))
    throw new Error('Collector shutdown directory is not private');
  return path.join(dir, await fingerprint(leaseId));
}

export function createNodeHttpServerHost(home = homedir()): HttpServerManagerHost {
  return {
    path,
    config: createNodeLogSinkConfigHost(),
    cwd: () => process.cwd(),
    env: process.env,
    execPath: process.execPath,
    pid: process.pid,
    fileURLToPath,
    access,
    mkdir,
    statFile,
    rename,
    async requestShutdown(leaseId) {
      const file = await shutdownPath(home, leaseId);
      await writeFile(file, '', { flag: 'wx', mode: 0o600 });
      return () => rm(file, { force: true });
    },
    async watchShutdown(leaseId, shutdown) {
      const file = await shutdownPath(home, leaseId);
      const check = () => {
        if (existsSync(file)) shutdown();
      };
      watchFile(file, { interval: 200, persistent: false }, check);
      const initial = setImmediate(check);
      return () => {
        clearImmediate(initial);
        unwatchFile(file, check);
      };
    },
    openAppend: (filePath: string) => open(filePath, 'a'),
    spawn: (command, args, options) => spawn(command, args, { ...options, env: { ...options.env } }),
    runEffect: Effect.runPromiseWith(Context.empty()),
  };
}

export function createNodeLogStorageHost(control?: { check(): void; reset?: () => void }): LogStorageHost {
  return {
    openDatabase(dbPath, options) {
      const db = new DatabaseSync(dbPath, options ?? {});
      const functions = queryFunctions(db, () => control?.check());
      db.function('po_check_abort', { directOnly: true }, functions.scan);
      db.function('po_fts_step', { directOnly: true }, functions.step);
      if (control)
        control.reset = () => {
          functions.reset();
          if (db.isOpen && db.isTransaction) db.exec('ROLLBACK');
        };
      return db;
    },
    stat,
    mkdir,
    dirname: path.dirname,
  };
}

/** The caller supplies an exclusive collector directory, never a legacy database path. */
export function createNodeLogShardHost(directory: string): LogShardHost {
  if (!path.isAbsolute(directory)) throw new Error('Expected an absolute shard directory');
  const owned = /^po-raw-\d{16}\.sqlite(?:-wal|-shm)?$/;
  const shardPath = (name: string) => {
    if (!owned.test(name)) throw new Error('Invalid shard name');
    const file = path.join(directory, name);
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('Expected an exclusive regular shard file');
    return file;
  };
  return {
    ...createNodeLogStorageHost(),
    shardPath,
    async listShardFiles() {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (!lstatSync(directory).isDirectory()) throw new Error('Expected a shard directory');
      const names = await readdir(directory);
      for (const name of names) if (owned.test(name)) shardPath(name);
      return names;
    },
    removeShardFile: (name) => rm(shardPath(name), { force: true }),
  };
}

export function createNodeProcessHost(): LogSinkProcessHost {
  return {
    get argv() {
      return process.argv;
    },
    get pid() {
      return process.pid;
    },
    get env() {
      return process.env;
    },
    exit: (code) => process.exit(code),
    onSignal: (signal, listener) => {
      process.on(signal, listener);
    },
    onStdinEvent: (event, listener) => {
      process.stdin.on(event, listener);
    },
  };
}

export function createNodeStdioTransportHost(): StdioTransportHost {
  return {
    serveStdio: (factory, options) => serveStdio(factory, options),
  };
}

export function createNodeLogSinkHost(): LogSinkHost {
  return {
    listProcesses: listNodeProcesses,
    hostName: nodeHostname,
    statFile,
    path,
    env: process.env,
    embeddings: createNodeEmbeddingHost(process.env),
    httpServer: createNodeHttpServerHost(),
    storage: createNodeLogStorageHost(),
    process: createNodeProcessHost(),
    stdio: createNodeStdioTransportHost(),
    telemetry: createNodeTelemetryHost(),
  };
}
