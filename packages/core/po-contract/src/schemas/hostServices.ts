import { Context, type Effect, type Logger, type Scope, type Tracer } from 'effect';

import type { Context as IoContext } from '../services/context';
import type { PoEmitLogLevel, PoLogLevel } from '../services/observability/logLevel';
import type { PoDbAdapterService } from './db';
import type { ExecutionEnv, FileSystem as EnvFileSystem, Shell as EnvShell } from './env';
import type { SqliteDatabase } from './sqlite';

export const PO_SQLITE_SERVICE = 'po/sqlite';
/** The host's dialect-neutral database opener; derived from `po/sqlite` on hosts that bind only SQLite. */
export const PO_DB_ADAPTER_SERVICE = 'po/db-adapter';
export const PO_FILE_WATCH_SERVICE = 'po/file-watch';
export const PO_FS_SERVICE = 'po/fs';
export const PO_SHELL_SERVICE = 'po/shell';
export const PO_HOST_RUNTIME_SERVICE = 'po/host-runtime';
export const PO_HOST_PROCESS_SERVICE = 'po/host-process';
export const PO_ASYNC_CONTEXT_SERVICE = 'po/async-context';
export const PO_HOST_CRYPTO_SERVICE = 'po/host-crypto';
export const PO_HOST_NETWORK_SERVICE = 'po/host-network';
export const PO_WORKER_THREADS_SERVICE = 'po/worker-threads';
export const PO_MODULE_LOADER_SERVICE = 'po/module-loader';
export const PO_RUNTIME_METRICS_SERVICE = 'po/runtime-metrics';
export const PO_HOST_TERMINAL_SERVICE = 'po/host-terminal';
export const PO_EXECUTION_ENV_SERVICE = 'po/execution-env';
export const PO_HOST_TELEMETRY_SERVICE = 'po/host-telemetry';
export const PO_WORKSPACE_CACHE_SERVICE = 'po/workspace-cache';
export const PO_VAULT_KEY_FILES_SERVICE = 'po/vault-key-files';

export interface PoSqliteContractService {
  readonly abiVersion: 1;
  /** Only false proves there is no database to recover. Omit on shared-database hosts. */
  exists?(file: string): Promise<boolean>;
  /** Node: the database file at this path. Edge: the owning Durable Object's single database. */
  open(file: string, context: IoContext): Promise<SqliteDatabase>;
}

/** Private per-session folders under the host temporary root: owner-only, and never reached through a symlink. */
export interface PoSessionDirectoryDriver {
  /** Creates every missing folder from `temporaryDirectory` down to `directory` and returns its checked path. */
  prepare(temporaryDirectory: string, directory: string): Promise<string>;
  /** Removes an existing session tree; a missing one is not created first. */
  remove(temporaryDirectory: string, directory: string): Promise<void>;
  /** Removes a persistent output root whose own folder and parent must not redirect removal. */
  removeOutput(directory: string, requireCanonical: boolean): Promise<void>;
}

/** Descriptor-level nanosecond stat identity for local-disk log files and generational checks. */
export interface PoLocalBigIntStat {
  isFile(): boolean;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly birthtimeNs: bigint;
  readonly mtimeNs: bigint;
}

/** One local-disk file opened for sequential appends or exclusive creation. */
export interface PoLocalWritableFileHandle {
  stat(): Promise<{ readonly size: number }>;
  statBigInt(): Promise<PoLocalBigIntStat>;
  writeFile(data: Uint8Array | string): Promise<void>;
  close(): Promise<void>;
}

/** One local-disk file opened for reading; `stat` describes the descriptor, not whatever its path names now. */
export interface PoLocalFileHandle {
  stat(): Promise<{
    isFile(): boolean;
    readonly dev: number;
    readonly ino: number;
    readonly size: number;
    readonly mtimeMs: number;
    readonly ctimeMs: number;
  }>;
  statBigInt?(): Promise<PoLocalBigIntStat>;
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ readonly bytesRead: number }>;
  close(): Promise<void>;
}

/** Real local-disk reads, for hosts whose files have a descriptor identity the portable file system does not report. */
export interface PoLocalFileReader {
  /** The path with every symlink resolved; rejects when it does not exist. */
  realpath(path: string): Promise<string>;
  open(path: string): Promise<PoLocalFileHandle>;
  /** Opens a local file read-only without following a final symlink or blocking on a FIFO. */
  openNoFollow?(path: string): Promise<PoLocalFileHandle>;
  /** Exclusively creates and opens a writable file (`wx`) with owner-only mode by default. */
  openWriteExclusive?(path: string, mode?: number): Promise<PoLocalWritableFileHandle>;
  /** Opens a local file for append (`a`). */
  openAppend?(path: string): Promise<PoLocalWritableFileHandle>;
  /** Non-following BigInt stat for descriptor identity checks. */
  lstatBigInt?(path: string): Promise<PoLocalBigIntStat>;
  /** Following BigInt stat for generation/mtime checks. */
  statBigInt?(path: string): Promise<PoLocalBigIntStat>;
  /** Exclusively creates a file (`wx`) with owner-only mode by default. */
  writeExclusive?(path: string, content: string | Uint8Array, mode?: number): Promise<void>;
  /** Publishes `source` to `destination` via an exclusive hardlink. */
  linkExclusive?(source: string, destination: string): Promise<void>;
  /**
   * Synchronously verifies `storeDirectory` is a real non-symlink directory, checks `ownerFile` matches
   * `generation` (when provided), and atomically detaches `directory` to `${directory}.removing-${generation}`
   * in one turn so a replacement cannot race asynchronous removal. Returns the path to remove, or `undefined`
   * when absent or fenced out.
   */
  detachOwnedDirectorySync?(
    storeDirectory: string,
    directory: string,
    ownerFile: string,
    generation?: string,
  ): string | undefined;
}

/** One local-disk file opened through `PoGuardedFiles.open`; `stat` describes the descriptor. */
export interface PoGuardedFileHandle extends PoLocalFileHandle {
  stat(): Promise<{
    isFile(): boolean;
    readonly dev: number;
    readonly ino: number;
    readonly nlink: number;
    readonly size: number;
    readonly mtimeMs: number;
    readonly ctimeMs: number;
  }>;
  writeFile(data: string | Uint8Array, encoding?: 'utf8'): Promise<void>;
  truncate(length: number): Promise<void>;
}

/** Descriptor-checked local-disk access: no symlink is followed and every inode is checked against its path. */
export interface PoGuardedFiles {
  /** Create and sync a new 0644 file under a canonical root, creating missing parents without following links.
   * Absolute target. EEXIST on conflict, ELOOP on unsafe ancestry, ENOTSUP on unsupported hosts. */
  createExclusive?(root: string, path: string, bytes: Uint8Array): Promise<void>;
  /**
   * Creates a new owner-only (0600) file at relative POSIX `relativePath` under `cwd` using existing non-symlink
   * parent directories only. Pins every parent directory identity and the created file identity before and after
   * writing, returns the canonical created path, and truncates only the exclusively-created descriptor to 0 on
   * failure after creation without unlinking through a mutable pathname.
   */
  createPrivateFileUnderExistingParent?(cwd: string, relativePath: string, bytes: Uint8Array): Promise<string>;
  /** The path with every symlink resolved; rejects when it does not exist. */
  realpath(path: string): Promise<string>;
  /** Opens a regular inode without following a final symlink, inside `root` when given. The caller closes it. */
  open(path: string, options?: { readonly write?: boolean; readonly root?: string }): Promise<PoGuardedFileHandle>;
  /**
   * Atomically replaces the existing regular file at canonical `target` while its SHA-256 still matches, keeping its
   * mode. Refusals throw `RootBoundReplaceError`.
   */
  replace(options: {
    readonly target: string;
    readonly bytes: Uint8Array;
    readonly expectedSha256: string;
    readonly maxBytes: number;
    readonly signal?: AbortSignal;
  }): Promise<void>;
  /** Non-following file status for descriptor and parent inode identity checks. */
  readonly lstat?: (path: string) => Promise<{
    isFile(): boolean;
    isDirectory(): boolean;
    readonly dev: number;
    readonly ino: number;
    readonly nlink: number;
  }>;
  /**
   * Publishes `content` privately (0600 file, 0700 parent directories) via an exclusive temp file,
   * fsync, inode/parent identity checks, rename (when `replace` is true) or hard link (when false),
   * and parent directory sync. Runs `admitDirectory` on the canonical parent before staging.
   */
  readonly publishPrivate?: (options: {
    readonly directory: string;
    readonly filename: string;
    readonly content: string;
    readonly replace: boolean;
    readonly admitDirectory?: (canonicalDirectory: string) => Promise<void>;
  }) => Promise<void>;
  /** Unlinks `filename` under canonical `directory` (ignoring ENOENT) and syncs the parent directory if removed. */
  readonly removePrivate?: (directory: string, filename: string) => Promise<void>;
  /** Writes `data` to `filePath` with O_NOFOLLOW (0644), rejecting with ELOOP on symlinks. */
  writeNoFollow?(filePath: string, data: Uint8Array | string): Promise<void>;
  /**
   * Opens `segments` under canonical `root` for reading without following any symlink in any segment
   * (Darwin O_NOFOLLOW_ANY; Linux O_PATH + /proc/self/fd). Rejects with ENOTSUP on unsupported hosts.
   */
  openContainedRead?(root: string, segments: readonly string[]): Promise<PoLocalFileHandle>;
  /**
   * Streams SHA-256 of `handle` from offset 0 in fixed chunks up to `maxBytes` (rejects with EFBIG if exceeded).
   */
  hashHandle?(
    handle: PoLocalFileHandle,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<{ readonly sha256: string; readonly size: number }>;
  /**
   * Exclusively streams `sourceHandle` (after `header`) into `<destRoot>/<destParentSegments>/<subdir>/<targetName>`
   * using platform-bound no-follow guards and SHA-256 deduplication on conflict. Never overwrites existing files.
   */
  copyExclusiveStream?(options: PoGuardedCopyExclusiveOptions): Promise<PoGuardedCopyExclusiveResult>;
}

export interface PoGuardedCopyExclusiveOptions {
  readonly sourceHandle: PoLocalFileHandle;
  readonly header: Uint8Array;
  readonly destRoot: string;
  readonly destParentSegments: readonly string[];
  readonly subdir: string;
  readonly targetName: string;
  readonly maxBytes: number;
  readonly maxConflictSuffix?: number;
  readonly candidateName?: (index: number) => string;
  readonly signal?: AbortSignal;
  readonly onCleanupWarning?: (action: string, code: string | undefined) => void;
}

export type PoGuardedCopyExclusiveResult =
  | { readonly status: 'copied'; readonly size: number }
  | { readonly status: 'already_present'; readonly size: number }
  | { readonly status: 'conflict'; readonly suggestedName?: string };

/**
 * Owner-only documents on the host disk, each replaced whole so a reader never sees half of one. Synchronous because
 * their callers check liveness and write in one step; every failure is reported, never thrown.
 */
export interface PoPrivateDocuments {
  /** Publishes `text` at `target` through a temporary file and a rename, creating owner-only folders; false when it could not. */
  replace(target: string, text: string): boolean;
  /** False when the file stays. */
  remove(target: string): boolean;
  /** The text, or undefined when the file is missing or unreadable. */
  read(target: string): string | undefined;
  readAsync(target: string): Promise<string | undefined>;
}

/** Bytes of one stored attachment, whole (200), one satisfiable byte range (206), or an unsatisfiable range (416). */
export interface PoAttachmentReadResult {
  status: 200 | 206 | 416;
  /** The served bytes; empty for 416. */
  bytes: Uint8Array;
  /** The whole file's size in bytes. */
  size: number;
  /** Inclusive byte offsets served, present for 206. */
  range?: { start: number; end: number };
}

/** Uploaded files on the host disk: each in its own new owner-only folder, swept once older than the retention. */
export interface PoAttachmentFiles {
  /**
   * Creates owner-only `root`, sweeps upload folders beside it older than `retentionMs`, then writes `bytes` as `name` in a
   * new private folder under `root` through an exclusive temporary file. Returns the file's path; a failed write leaves nothing.
   */
  store(root: string, name: string, bytes: Uint8Array, retentionMs: number): Promise<string>;
  /**
   * Reads the regular file `target` (absolute, or relative to `root`) only when it resolves inside `root` without
   * symlinks. `range` is an HTTP `Range` header value; one `bytes=` range is honoured, anything else reads whole.
   * Undefined when the file is missing, expired, outside `root`, or a symlink. Optional: hosts without it cannot serve reads.
   */
  read?(root: string, target: string, range?: string): Promise<PoAttachmentReadResult | undefined>;
}

/**
 * Owner-only vault key-file operations on the host disk, without exposing raw file handles.
 *
 * Implementations must uphold the security invariants of `po-vault`'s `vaultDirectory`: refuse symlinks,
 * non-regular/non-directory targets, foreign ownership and loose group/other permissions on non-Windows hosts, and
 * verify descriptor identity against `lstat`.
 */
export interface PoVaultKeyFiles {
  /**
   * Creates `directory` recursively owner-only (0700), or checks and repairs an existing one.
   *
   * Refuses a symlink, a non-directory, or a directory owned by another user (on non-Windows hosts). On non-Windows
   * hosts, verifies `dev`/`ino`, directory type and owner before and after tightening loose `0o077` bits to 0700.
   */
  preparePrivateDirectory(directory: string): Promise<void>;
  /**
   * Reads the 32-byte key in `<directory>/key.bin`, or `undefined` when absent (`ENOENT`/`ENOTDIR`).
   *
   * Opens without following symlinks (`O_NOFOLLOW` where supported); requires a regular file with `nlink === 1`,
   * exact length 32 bytes, owner-only mode (no `0o077` bits on path or descriptor on non-Windows hosts), current-user
   * ownership (non-Windows), and matching `dev`/`ino` between descriptor and `lstat`. Closes the handle internally and
   * rejects on any other failure so callers never overwrite an unreadable key.
   */
  readKeyFile(directory: string): Promise<Uint8Array | undefined>;
  /**
   * Validates `key` is 32 bytes, runs `preparePrivateDirectory(directory)`, then exclusively creates
   * `<directory>/key.bin` (0600, `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` where supported), writes `key`, syncs it
   * to disk, and closes the handle. Rejects on any failure or if the file already exists.
   */
  createKeyFile(directory: string, key: Uint8Array): Promise<void>;
  /** Removes a stale `<directory>/key.bin`; a missing file (`ENOENT`) succeeds as a no-op. */
  removeKeyFile(directory: string): Promise<void>;
}

/** Locates and reads static files shipped alongside a calling Po package. */
export interface PoPackageResource {
  /** Absolute path (or virtual bundle path) of `file` shipped by the package owning `moduleUrl`, or `undefined`. */
  path(moduleUrl: string | URL, file: string): string | undefined;
  /** UTF-8 text of `file` shipped by the package owning `moduleUrl`, or `''` when absent. */
  read(moduleUrl: string | URL, file: string): Promise<string>;
}

/** A raw subprocess with byte streams, for drivers that cap output and tear the process down themselves. */
export interface PoRawProcess {
  readonly stdout: { on(event: 'data', listener: (chunk: Uint8Array) => void): unknown };
  readonly stderr: { on(event: 'data', listener: (chunk: Uint8Array) => void): unknown };
  kill(): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'close', listener: (code: number | null) => void): unknown;
}

/** Starts `executable` with `argv`, stdin closed and stdout and stderr piped. */
export type PoProcessSpawner = (executable: string, argv: readonly string[]) => PoRawProcess;

/** Stdio mode for a single stream of an extended raw subprocess. */
export type PoRawProcessStdio = 'ignore' | 'pipe' | 'inherit';

/** Readable byte stream on an extended raw subprocess, with listener cleanup. */
export interface PoRawProcessReadable {
  setEncoding?(encoding: 'utf8'): unknown;
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
  on(event: 'readable', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'end', listener: () => void): unknown;
  off(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
  off(event: 'readable', listener: () => void): unknown;
  off(event: 'error', listener: (error: Error) => void): unknown;
  off(event: 'end', listener: () => void): unknown;
  read?(): Uint8Array | string | null;
  resume?(): unknown;
  destroy?(): unknown;
}

/** Writable byte stream on an extended raw subprocess, with listener cleanup. */
export interface PoRawProcessWritable {
  write(chunk: Uint8Array | string): boolean;
  end(chunk?: Uint8Array | string): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  off(event: 'error', listener: (error: Error) => void): unknown;
  destroy?(): unknown;
}

/** Options for starting an extended raw subprocess. Never uses a shell and never implicitly inherits host env. */
export interface PoExtendedProcessOptions {
  readonly cwd?: string;
  /** Complete environment for the child process. Hosts must not merge or inherit the host environment. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Per-stream stdio wiring for `[stdin, stdout, stderr]`. Defaults to `['ignore', 'pipe', 'pipe']`. */
  readonly stdio?: readonly [PoRawProcessStdio, PoRawProcessStdio, PoRawProcessStdio];
  /** Enables a 4th `'ipc'` stdio channel for structured parent-child messages. */
  readonly ipc?: boolean;
  /** Cancels the process when aborted; bindings must remove the abort listener on exit, close, or error. */
  readonly signal?: AbortSignal;
  /** Hint to start the child in its own detached process group where supported. */
  readonly detached?: boolean;
}

/** An extended raw subprocess with optional stdin/stdio streams, signals, metadata, and listener cleanup. */
export interface PoExtendedRawProcess {
  readonly pid?: number;
  readonly killed?: boolean;
  readonly connected?: boolean;
  readonly exitCode: number | null;
  readonly signalCode: PoProcessSignal | (string & Record<never, never>) | null;
  readonly stdin: PoRawProcessWritable | null;
  readonly stdout: PoRawProcessReadable | null;
  readonly stderr: PoRawProcessReadable | null;
  kill(signal?: PoProcessSignal): boolean;
  unref?(): void;
  unrefChannel?(): void;
  disconnect?(): void;
  send?(message: unknown, callback?: (error: Error | null) => void): boolean;
  emit?(event: 'error', error: unknown): boolean;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(
    event: 'exit',
    listener: (code: number | null, signal: PoProcessSignal | (string & Record<never, never>) | null) => void,
  ): unknown;
  on(
    event: 'close',
    listener: (code: number | null, signal: PoProcessSignal | (string & Record<never, never>) | null) => void,
  ): unknown;
  on(event: 'spawn', listener: () => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(
    event: 'exit',
    listener: (code: number | null, signal: PoProcessSignal | (string & Record<never, never>) | null) => void,
  ): unknown;
  once(
    event: 'close',
    listener: (code: number | null, signal: PoProcessSignal | (string & Record<never, never>) | null) => void,
  ): unknown;
  once(event: 'spawn', listener: () => void): unknown;
  off(event: 'error', listener: (error: Error) => void): unknown;
  off(
    event: 'exit',
    listener: (code: number | null, signal: PoProcessSignal | (string & Record<never, never>) | null) => void,
  ): unknown;
  off(
    event: 'close',
    listener: (code: number | null, signal: PoProcessSignal | (string & Record<never, never>) | null) => void,
  ): unknown;
  off(event: 'spawn', listener: () => void): unknown;
}

/** Starts `executable` directly with `argv` (no shell) and explicit options (no implicit env inheritance). */
export type PoExtendedProcessSpawner = (
  executable: string,
  argv: readonly string[],
  options: PoExtendedProcessOptions,
) => PoExtendedRawProcess;

/** A host module with JSON IPC. Closing its scope waits for the process and both byte streams to close. */
export interface PoIpcWorker {
  send(message: object): Effect.Effect<void, Error>;
}

export interface PoIpcWorkerService {
  /** Only trusted package code belongs in source. Untrusted input travels over IPC, never in the command line. */
  start(options: {
    readonly source: string;
    readonly cwd: string;
    /** Complete environment, not overrides of the host's environment. */
    readonly environment: Readonly<Record<string, string | undefined>>;
    readonly onMessage: (message: unknown) => void;
    readonly onOutput: (bytes: Uint8Array) => void;
    readonly onError: (error: Error) => void;
    readonly onClose: (code: number | null, signal: string | null) => void;
  }): Effect.Effect<PoIpcWorker, Error, Scope.Scope>;
}

/** Owner-only short temporary directories for Unix domain sockets, verified before removal. */
export interface PoPrivateSocketDirectories {
  /** Atomically creates an unpredictable owner-only (0700) directory with `prefix` and returns its real path. */
  create(prefix: string): Promise<string>;
  /** True only for a real, owner-only directory of the current user whose path is already canonical. Fails closed. */
  verifyOwned(dir: string): Promise<boolean>;
  /** Removes `dir` recursively, refusing unless `verifyOwned(dir)` succeeds. */
  remove(dir: string): Promise<void>;
}

/** Owner-only synchronous spool storage for durable local voice turns and whisper adapter preflight/output reads. */
export interface PoPrivateSpoolFiles {
  /** Joins path segments using the host native path semantics. */
  join(...segments: readonly string[]): string;
  /** Returns the filename stem without extension using the host native path semantics. */
  parseName(filePath: string): string;
  /** True when `filePath` exists on the host filesystem. */
  exists(filePath: string): boolean;
  /** Creates `directory` recursively with owner-only (0700) permissions and enforces 0700 on it. */
  ensurePrivateDirectory(directory: string): void;
  /** Atomically creates an owner-only (0700) temp directory with `prefix` under `rootDirectory` or OS tmpdir. */
  createPrivateTempDirectory(prefix: string, rootDirectory?: string): string;
  /** Lists direct subdirectory names under `rootDirectory`, returning an empty array when absent. */
  listSubdirectories(rootDirectory: string): readonly string[];
  /** Reads a UTF-8 file. */
  readUtf8(filePath: string): string;
  /** Reads raw bytes from a file. */
  readBytes(filePath: string): Uint8Array;
  /** Returns byte size and regular-file status for `filePath`. */
  statFile(filePath: string): { readonly size: number; readonly isFile: boolean };
  /** Truncates `filePath` to `length` bytes. */
  truncate(filePath: string, length: number): void;
  /** Enforces owner-only (0700) permissions on `directory`. */
  chmodPrivateDirectory(directory: string): void;
  /** Enforces owner-only (0600) permissions on `filePath`. */
  chmodPrivateFile(filePath: string): void;
  /** Writes `contents` to `filePath` with owner-only (0600) permissions. */
  writePrivateFile(filePath: string, contents: string | Uint8Array): void;
  /** Atomically replaces `filePath` via a sibling `.tmp` file with owner-only (0600) permissions. */
  writePrivateAtomic(filePath: string, contents: string | Uint8Array): void;
  /** Appends `data` to `filePath` (0600) and fsyncs before closing the descriptor. */
  appendPrivateDurable(filePath: string, data: Uint8Array): void;
  /** Recursively removes `directory`, ignoring missing paths. */
  removeDirectory(directory: string): void;
  /** Native PATH separator (`:` on POSIX, `;` on Windows). */
  readonly pathDelimiter?: string;
  /** Verifies `filePath` is executable, throwing the native access error otherwise. */
  assertExecutable?(filePath: string): void;
  /** Converts a `file:` URL into a native host filesystem path. */
  fileURLToPath?(url: string | URL): string;
  /** Converts a native host filesystem path into a `file:` URL. */
  pathToFileURL?(filePath: string): URL;
}

/** Metadata reported by a local-disk artifact filesystem driver. */
export interface PoArtifactFileStat {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

/** Directory entry reported by a local-disk artifact filesystem driver. */
export interface PoArtifactDirEntry {
  readonly name: string;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

/** Opened read handle for a guarded local-disk artifact file. */
export interface PoArtifactFileHandle {
  stat(): Promise<PoArtifactFileStat>;
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ readonly bytesRead: number }>;
  toWebStream?(start: number, end: number): ReadableStream<Uint8Array>;
  close(): Promise<void>;
}

/** Opened exclusive write handle for a guarded local-disk artifact temporary file. */
export interface PoArtifactWriteHandle {
  writeFile(data: Uint8Array): Promise<void>;
  write(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ readonly bytesWritten: number }>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

/** Guarded local-disk artifact filesystem capability, bound only by local-disk hosts. */
export interface PoArtifactFilesDriver {
  readonly platform: string;
  lstat(path: string): Promise<PoArtifactFileStat>;
  realpath(path: string): Promise<string>;
  readlink(path: string): Promise<string>;
  mkdir(path: string, options?: { readonly recursive?: boolean; readonly mode?: number }): Promise<void>;
  readdir(path: string): Promise<readonly PoArtifactDirEntry[]>;
  unlink(path: string): Promise<void>;
  rmdir(path: string): Promise<void>;
  rename(source: string, destination: string): Promise<void>;
  link(source: string, destination: string): Promise<void>;
  openContainedRead(root: string, segments: readonly string[]): Promise<PoArtifactFileHandle>;
  openExclusiveWrite(filePath: string, mode: number): Promise<PoArtifactWriteHandle>;
  emitWarning(message: string, code: string): void;
}

export interface PoHostRuntimeService {
  /** The known kinds stay suggested; any other string is still accepted. */
  readonly kind: 'node' | 'cloudflare' | 'browser' | 'native' | (string & Record<never, never>);
  readonly homeDirectory?: string;
  /** Host-admitted temporary root; absent where the host cannot protect session files. */
  readonly temporaryDirectory?: string;
  /** Protects session folders under `temporaryDirectory`; absent where the host file system is already isolated. */
  readonly sessionDirectories?: PoSessionDirectoryDriver;
  /** Local-disk reads with descriptor identity; absent on hosts without a local disk. */
  readonly localFiles?: PoLocalFileReader;
  /** Descriptor-checked local-disk access; absent on hosts without a local disk. */
  readonly guardedFiles?: PoGuardedFiles;
  /** Owner-only documents replaced whole; absent on hosts without a local disk. */
  readonly privateDocuments?: PoPrivateDocuments;
  /** Private upload storage with retention; absent on hosts without a local disk. */
  readonly attachmentFiles?: PoAttachmentFiles;
  /** Guarded local-disk artifact filesystem driver; absent on hosts without a local disk. */
  readonly artifactFiles?: PoArtifactFilesDriver;
  /** Raw subprocesses; absent on hosts that cannot start one. */
  readonly spawnProcess?: PoProcessSpawner;
  /** Extended raw subprocesses (no shell, no implicit env inheritance); absent on hosts that cannot start one. */
  readonly spawnExtendedProcess?: PoExtendedProcessSpawner;
  /**
   * Starts `command` detached in its own process group with stdin ignored and stdout/stderr redirected to
   * `options.logFile` (truncated and owner-only 0600). Unrefs the child and closes the log handle without
   * exposing any raw file descriptor.
   */
  readonly spawnDetachedToLog?: (
    command: string,
    args: readonly string[],
    options: {
      readonly cwd: string;
      readonly env: Readonly<Record<string, string>>;
      readonly logFile: string;
      readonly logMode?: number;
    },
  ) => Promise<{ readonly pid: number }>;
  /** Owner-only temporary directories for Unix domain sockets; absent on hosts without local sockets. */
  readonly privateSocketDirectories?: PoPrivateSocketDirectories;
  /** Owner-only synchronous spool storage for local turn durability; absent on hosts without local disk spools. */
  readonly privateSpoolFiles?: PoPrivateSpoolFiles;
  /** Scoped module workers; absent where the host cannot isolate a subprocess. */
  readonly ipcWorkers?: PoIpcWorkerService;
  /** Package-relative resource reader; bound by Node from disk and by edge hosts from `virtual:po-bundle`. */
  readonly packageResource?: PoPackageResource;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

export type PoProcessSignal = 'SIGINT' | 'SIGTERM' | 'SIGKILL' | 'SIGHUP' | 'SIGQUIT' | 'SIGUSR1' | 'SIGUSR2';

export interface PoHostProcessService {
  readonly pid: number;
  readonly ppid?: number;
  cwd(): string;
  readonly platform: string;
  readonly arch?: string;
  readonly execPath?: string;
  readonly execArgv?: readonly string[];
  readonly versions?: Readonly<Record<string, string | undefined>>;
  getuid?(): number;
  hostname?(): string;
  signalNumber?(signal: string): number | undefined;
  cpusCount?(): number;
  /** Whole-system cumulative CPU counters and usable RAM, respecting host constraints. */
  systemResources?(): {
    readonly cpuTotalMs: number;
    readonly cpuIdleMs: number;
    readonly parallelism: number;
    readonly totalMemoryBytes: number;
    readonly availableMemoryBytes: number;
  };
  networkInterfaces?(): Readonly<Record<string, readonly PoNetworkInterface[] | undefined>>;
  isProcessAlive?(pid: number): boolean;
  kill?(pid: number, signal?: PoProcessSignal | 0): boolean;
  onSignal?(signal: Exclude<PoProcessSignal, 'SIGKILL'>, callback: () => void): () => void;
  onDisconnect?(callback: () => void): () => void;
  onExit?(callback: (code: number) => void): () => void;
  setFileMode?(path: string, mode: number): Promise<void>;
  fileMode?(path: string): Promise<number>;
  /** Synchronous UTF-8 capture of a direct executable without a shell. */
  execFileSync?(
    file: string,
    args: readonly string[],
    options?: {
      readonly cwd?: string;
      readonly env?: Readonly<Record<string, string | undefined>>;
      readonly stdio?: readonly ('inherit' | 'pipe' | 'ignore')[];
    },
  ): string;
}

export interface PoNetworkInterface {
  readonly address: string;
  readonly family: 'IPv4' | 'IPv6';
  readonly internal: boolean;
}

/** Structural match for po-di/lifecycle without depending on the DI implementation. */
export interface AsyncContextCarrier<T> {
  run<R>(value: T, fn: () => R): R;
  current(): T | undefined;
}

export interface PoAsyncContextService {
  /** Capture the current execution context for a callback invoked later by another caller. */
  bind?<T extends (...args: never[]) => unknown>(fn: T): T;
  create<T>(): AsyncContextCarrier<T>;
}

/** Purpose-built byte operations. Asymmetric signing keys use PEM encoding. */
export interface PoHostCryptoService {
  randomBytes(size: number): Uint8Array;
  timingSafeEqual(left: Uint8Array, right: Uint8Array): boolean;
  /** True only for a canonical DER P-256 public SPKI. Invalid or unsupported input returns false. */
  isP256Spki(der: Uint8Array): boolean;
  sha256Sync?(data: Uint8Array): Uint8Array;
  hmacSha256Sync?(key: Uint8Array, data: Uint8Array): Uint8Array;
  hkdfSync?(digest: 'sha256', key: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array;
  /** AES-256-GCM with a 16-byte tag appended to ciphertext. Never return unauthenticated plaintext. */
  cipheriv?(
    operation: 'encrypt' | 'decrypt',
    key: Uint8Array,
    iv: Uint8Array,
    data: Uint8Array,
    aad?: Uint8Array,
  ): Uint8Array;
  ecdh?(
    curve: 'prime256v1',
    privateKey?: Uint8Array,
  ): {
    readonly publicKey: Uint8Array;
    computeSecret(peerPublicKey: Uint8Array): Uint8Array;
  };
  signSync?(
    algorithm: 'sha256' | null,
    data: Uint8Array,
    privateKey: string,
    dsaEncoding?: 'der' | 'ieee-p1363',
  ): Uint8Array;
  verifySync?(
    algorithm: 'sha256' | null,
    data: Uint8Array,
    publicKey: string,
    signature: Uint8Array,
    dsaEncoding?: 'der' | 'ieee-p1363',
  ): boolean;
  generateKeyPairSync?(algorithm: 'prime256v1' | 'ed25519' | 'x25519'): {
    readonly publicKey: string;
    readonly privateKey: string;
  };
  parseX509?(certificate: string | Uint8Array): {
    readonly subject: string;
    readonly issuer: string;
    readonly publicKey: string;
    readonly validFrom: string;
    readonly validTo: string;
    readonly fingerprint256: string;
    readonly raw: Uint8Array;
    checkPrivateKey(privateKey: string | Uint8Array): boolean;
    checkIP(ip: string): string | undefined;
  };
}

export interface PoDnsAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type PoHttpProxyHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;

export interface PoHttpProxyRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: PoHttpProxyHeaders;
}

export interface PoHttpProxyResponse {
  readonly status: number;
  readonly headers?: PoHttpProxyHeaders;
  readonly body?: string | Uint8Array;
}

export type PoHttpProxyDecision =
  | ({ readonly kind: 'respond' } & PoHttpProxyResponse)
  | {
      readonly kind: 'forward';
      readonly target: URL;
      readonly method?: string;
      readonly headers: PoHttpProxyHeaders;
      readonly allowInsecureHttp?: boolean;
      readonly onError?: (error: Error) => PoHttpProxyResponse | undefined;
    };

export interface PoHttpProxyServer {
  listenSocket(socketPath: string): Promise<void>;
  listenTcp(host: string, port: number): Promise<{ readonly port: number }>;
  close(): Promise<void>;
}

export interface PoHostNetworkService {
  isIP?(address: string): number;
  createHttpServer?(options: {
    readonly host: string;
    readonly port: number;
    readonly handle: (request: Request) => Promise<Response>;
  }): Effect.Effect<{ readonly port: number }, Error, Scope.Scope>;
  /** One GET to the vetted address only. Preserve URL authority and TLS verification. No redirects or DNS fallback. */
  pinnedFetch?(url: string, pinned: PoDnsAddress, signal?: AbortSignal): Promise<Response>;
  resolveDns?(hostname: string, signal?: AbortSignal): Promise<readonly PoDnsAddress[]>;
  /** Resolves IPv4 A records via public DNS (1.1.1.1, 1.0.0.1) rather than the host resolver cache. */
  resolvePublic4?(hostname: string, signal?: AbortSignal): Promise<readonly string[]>;
  connectSocket?(
    host: string,
    port: number,
  ): Effect.Effect<
    {
      readonly incoming: AsyncIterable<Uint8Array>;
      write(data: Uint8Array): Promise<void>;
    },
    Error,
    Scope.Scope
  >;
  isLoopbackPortFree?(port: number): Promise<boolean>;
  allocateLoopbackPort?(): Promise<number>;
  http2Connect?(origin: string): Effect.Effect<
    {
      request(request: Request): Promise<Response>;
    },
    Error,
    Scope.Scope
  >;
  /** Read-only handle for the inherited Desktop frame pipe on fd 4 only. */
  openDesktopFramePipe?(handlers: { readonly onData: (chunk: Uint8Array) => void; readonly onClose: () => void }): {
    close(): void;
  };
  /** Listens on `127.0.0.1:port` and pipes each accepted TCP connection into a fresh guest byte stream. */
  createLoopbackForwarder?(
    port: number,
    connectStream: () => Promise<{
      readonly readable: ReadableStream<Uint8Array>;
      readonly writable: WritableStream<Uint8Array>;
    }>,
  ): Promise<{ close(): Promise<void> }>;
  /** Creates a streaming HTTP proxy server that can bind to a Unix socket or TCP address. */
  createHttpProxyServer?(handle: (request: PoHttpProxyRequest) => PoHttpProxyDecision): PoHttpProxyServer;
  /** Serves newline-delimited UTF-8 request/response traffic on a Unix domain socket. */
  serveUnixLineSocket?(options: {
    readonly socketPath: string;
    readonly handleLine: (line: string) => Promise<string>;
    readonly onError?: (error: Error) => void;
  }): Promise<{ close(): Promise<void> }>;
  /** Sends one newline-delimited UTF-8 request over a Unix domain socket and returns the response line. */
  requestUnixLineSocket?(socketPath: string, line: string, signal?: AbortSignal): Promise<string>;
  /** Starts an unref'd lifeline server on a Unix socket path or loopback TCP (`127.0.0.1:0`) whose close drops all clients. */
  createLifelineServer?(options: {
    readonly path?: string;
    readonly onError?: (error: Error) => void;
  }): Promise<PoLifelineServer>;
  /** Connects to a lifeline Unix socket or loopback `tcp://127.0.0.1:<port>` target. */
  connectLifelineSocket?(target: string): PoLifelineSocket;
}

/** Connected lifeline socket whose close edge notifies watchers when the owner dies. */
export interface PoLifelineSocket {
  unref(): void;
  resume(): void;
  destroy(): void;
  on(event: 'connect' | 'error' | 'close', listener: (...args: readonly unknown[]) => void): unknown;
}

/** Listening lifeline server whose `close()` destroys all active client sockets and stops accepting. */
export interface PoLifelineServer {
  readonly address: string;
  close(): void;
}

export type PoThreadMessage =
  | null
  | boolean
  | number
  | string
  | Uint8Array
  | Float32Array
  | ArrayBuffer
  | readonly PoThreadMessage[]
  | { readonly [key: string]: PoThreadMessage };

export interface PoSkillLoadOptions {
  readonly cwd: string;
  readonly agentDir: string;
  readonly skillPaths: readonly string[];
  readonly includeDefaults: boolean;
}

export interface PoSkillLoadWorkerResult {
  readonly ok: boolean;
  readonly result?: PoThreadMessage;
  readonly error?: string;
}

export type PoShellTitleAction = 'dispose' | 'set' | 'start' | 'stop';

export interface PoShellTitleCommand {
  readonly action: PoShellTitleAction;
  readonly title: string;
}

export interface PoShellTitleWorkerHandle {
  postMessage(command: PoShellTitleCommand): void;
  unref(): void;
}

export interface PoVoiceWorkerMediaPort {
  on(event: 'close', listener: () => void): unknown;
  on(event: 'message', listener: (value: unknown) => void): unknown;
  once(event: 'close', listener: () => void): unknown;
  off(event: 'close', listener: () => void): unknown;
  off(event: 'message', listener: (value: unknown) => void): unknown;
  postMessage(value: unknown): void;
  close(): void;
}

export interface PoVoiceWorkerHandle {
  postMessage(value: unknown): void;
  on(event: 'message', listener: (value: unknown) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'exit', listener: (code: number) => void): this;
  off(event: 'message', listener: (value: unknown) => void): this;
  off(event: 'error', listener: (error: Error) => void): this;
  off(event: 'exit', listener: (code: number) => void): this;
  terminate(): Promise<number>;
  unref(): void;
  readonly mediaPort?: PoVoiceWorkerMediaPort;
}

export interface PoWorkerThreadsService {
  /** Host-admitted local modules only. Terminate on scope exit and never inherit ambient secrets. */
  start(options: {
    readonly module: URL;
    readonly workerData?: PoThreadMessage;
    readonly onMessage: (message: PoThreadMessage) => void;
    readonly onError: (error: Error) => void;
    readonly onExit: (code: number) => void;
  }): Effect.Effect<
    {
      postMessage(message: PoThreadMessage): void;
    },
    Error,
    Scope.Scope
  >;
  /** Load skills through the host-owned isolated worker using an admitted local module URL. */
  loadSkills?(options: {
    readonly moduleUrl: string;
    readonly loadOptions: PoSkillLoadOptions;
    readonly signal?: AbortSignal;
  }): Promise<PoSkillLoadWorkerResult>;
  /** Start the host-owned shell-title animator worker writing ANSI OSC 0 titles to stdout. */
  startShellTitle?(options: {
    readonly frames: readonly string[];
    readonly intervalMs: number;
    readonly onError: (error: Error) => void;
    readonly onExit: (code: number) => void;
  }): PoShellTitleWorkerHandle;
  /** Start the host-owned voice worker thread using an admitted local module URL and Node spool runtime. */
  startVoiceWorker?(options: {
    readonly moduleUrl: string;
    readonly environment: Readonly<Record<string, string | undefined>>;
    readonly withMediaChannel?: boolean;
  }): PoVoiceWorkerHandle;
  /** Start the host-owned spreadsheet WASM worker thread using an admitted local glue module URL. */
  startSpreadsheetWorker?(options: {
    readonly glue: string;
    readonly onMessage: (message: unknown) => void;
    readonly onError: (error: Error) => void;
    readonly onExit: (code: number) => void;
  }): {
    postMessage(message: unknown): void;
    terminate(): Promise<number>;
  };
}

/** Apply host policy after resolution. Only admitted local modules may load, with explicit export validation. */
export interface PoModuleLoaderService {
  resolve(specifier: string, parent: URL): string;
  isBuiltin(specifier: string): boolean;
  readonly builtinModules: readonly string[];
  findPackageJSON?(specifier: string, parent: URL): string | undefined;
  /** `options.fresh` evicts admitted CJS entries in the resolved module directory before reload. */
  createRequire(
    parent: URL,
  ): <T>(specifier: string, decode: (exports: unknown) => T, options?: { readonly fresh?: boolean }) => T;
  importLocal<T>(url: URL, decode: (exports: unknown) => T): Promise<T>;
}

export interface PoEventLoopUtilization {
  readonly idle: number;
  readonly active: number;
  readonly utilization: number;
}

export interface PoRuntimeMetricsService {
  /** Cumulative process CPU time in microseconds. */
  cpuUsage?(): { readonly user: number; readonly system: number };
  activeResources?(): readonly string[];
  listenerCount?(): number;
  eventLoopUtilization?(current?: PoEventLoopUtilization, previous?: PoEventLoopUtilization): PoEventLoopUtilization;
  /** Pause duration in milliseconds. Disconnect on scope exit. */
  observeGc?(
    onEntry: (entry: { duration: number; major: boolean; kind?: 'major' | 'minor' | 'incremental' | 'weakcb' }) => void,
  ): Effect.Effect<void, Error, Scope.Scope>;
  /** Delay samples are nanoseconds. Stop sampling on scope exit. */
  eventLoopDelay?(resolutionMs?: number): Effect.Effect<
    {
      readonly count?: number;
      readonly max: number;
      readonly mean: number;
      percentile(percentile: number): number;
      reset(): void;
    },
    Error,
    Scope.Scope
  >;
  heapStats?(): {
    readonly heapSizeLimit: number;
    readonly usedHeapSize: number;
    readonly totalHeapSize: number;
    readonly largeObjectBytes?: number;
  };
  memoryUsage?(): {
    readonly rss: number;
    readonly heapTotal: number;
    readonly heapUsed: number;
    readonly external: number;
    readonly arrayBuffers: number;
  };
}

export interface PoHostTerminalService {
  readonly isStdoutTTY?: boolean;
  stdoutSize?(): { readonly columns?: number; readonly rows?: number };
  createLinePrompt?(): {
    on(event: 'line', listener: (line: string) => void): unknown;
    on(event: 'SIGINT' | 'close', listener: () => void): unknown;
    close(): void;
  };
  promptLine?(prompt: string, signal?: AbortSignal): Promise<string>;
  readLines?(signal?: AbortSignal): AsyncIterable<string>;
  writeStdout?(text: string): void;
  writeStderr?(text: string): void;
  emitWarning?(message: string, code?: string): void;
}

export interface PoExecutionEnvFactoryService {
  create(options?: {
    readonly cwd?: string;
    readonly environment?: Readonly<Record<string, string | undefined>>;
  }): ExecutionEnv;
}

/**
 * The host-owned observability pipeline. Scopes and sessions borrow `tracer` and `logger`; only the host runtime
 * that built it shuts it down. Both sanitize records before serialization.
 */
export interface PoHostTelemetryService {
  /** Mirror host telemetry to the console in named server environments. Defaults to false. */
  readonly consoleLogs?: boolean;
  /** Minimum log level admitted by the host pipeline. Defaults to 'info' in production. */
  readonly minimumLogLevel?: PoLogLevel;
  /** Fast check whether a candidate log level is admitted by the host pipeline. */
  readonly isLevelEnabled?: (level: PoEmitLogLevel) => boolean;
  readonly tracer: Tracer.Tracer;
  readonly logger: Logger.Logger<unknown, void>;
  readonly endpoint?: string;
  readonly endpointSource: 'env' | 'logsink' | 'none';
  /** Drains queued exports; callers bound it with their own deadline. */
  flush(): Promise<void>;
}

export class Sqlite extends Context.Service<Sqlite, PoSqliteContractService>()(PO_SQLITE_SERVICE) {}

export class DbAdapter extends Context.Service<DbAdapter, PoDbAdapterService>()(PO_DB_ADAPTER_SERVICE) {}

export class FileSystem extends Context.Service<FileSystem, EnvFileSystem>()(PO_FS_SERVICE) {}

export class Shell extends Context.Service<Shell, EnvShell>()(PO_SHELL_SERVICE) {}

export class HostRuntime extends Context.Service<HostRuntime, PoHostRuntimeService>()(PO_HOST_RUNTIME_SERVICE) {}

export class HostProcess extends Context.Service<HostProcess, PoHostProcessService>()(PO_HOST_PROCESS_SERVICE) {}

export class AsyncContext extends Context.Service<AsyncContext, PoAsyncContextService>()(PO_ASYNC_CONTEXT_SERVICE) {}

export class HostCrypto extends Context.Service<HostCrypto, PoHostCryptoService>()(PO_HOST_CRYPTO_SERVICE) {}

export class HostNetwork extends Context.Service<HostNetwork, PoHostNetworkService>()(PO_HOST_NETWORK_SERVICE) {}

export class WorkerThreads extends Context.Service<WorkerThreads, PoWorkerThreadsService>()(
  PO_WORKER_THREADS_SERVICE,
) {}

export class ModuleLoader extends Context.Service<ModuleLoader, PoModuleLoaderService>()(PO_MODULE_LOADER_SERVICE) {}

export class RuntimeMetrics extends Context.Service<RuntimeMetrics, PoRuntimeMetricsService>()(
  PO_RUNTIME_METRICS_SERVICE,
) {}

export class HostTerminal extends Context.Service<HostTerminal, PoHostTerminalService>()(PO_HOST_TERMINAL_SERVICE) {}

export class ExecutionEnvFactory extends Context.Service<ExecutionEnvFactory, PoExecutionEnvFactoryService>()(
  PO_EXECUTION_ENV_SERVICE,
) {}

export class HostTelemetry extends Context.Service<HostTelemetry, PoHostTelemetryService>()(
  PO_HOST_TELEMETRY_SERVICE,
) {}

export class VaultKeyFiles extends Context.Service<VaultKeyFiles, PoVaultKeyFiles>()(PO_VAULT_KEY_FILES_SERVICE) {}

/** Consumer lookup key for a disposable workspace-scoped content-addressable cache entry. */
export interface PoWorkspaceCacheKey {
  /** Calling-package-relative namespace matching `^[a-z0-9][a-z0-9._-]{0,63}$`. */
  readonly namespace: string;
  /** Positive safe integer version owned by the consumer. */
  readonly version: number;
  /** 64-character lowercase hexadecimal SHA-256 fingerprint. */
  readonly fingerprint: string;
}

/** Value stored in a workspace-scoped content-addressable cache. */
export interface PoWorkspaceCacheValue {
  readonly bytes: Uint8Array;
  /** Validated MIME token, at most 128 characters. */
  readonly contentType: string;
  /** Optional opaque JSON or text metadata, at most 4096 UTF-8 bytes. */
  readonly metadata?: string;
  /** Defaults to true; false returns computed bytes without persisting them. */
  readonly cacheable?: boolean;
}

/** Detached entry returned by a workspace-scoped content-addressable cache. */
export interface PoWorkspaceCacheEntry {
  /** 64-character lowercase hexadecimal SHA-256 digest of `bytes`. */
  readonly digest: string;
  /** Detached defensive copy of the cached bytes. */
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly byteLength: number;
  readonly metadata?: string;
  readonly hit: boolean;
}

/** Per-call options for workspace-scoped cache operations. */
export interface PoWorkspaceCacheOptions {
  readonly signal?: AbortSignal;
}

export type PoWorkspaceCacheErrorCode =
  | 'invalid_key'
  | 'invalid_value'
  | 'value_too_large'
  | 'storage_unavailable'
  | 'aborted';

/** Optional limits for a workspace-scoped content-addressable cache. */
export interface PoWorkspaceCacheConfig {
  readonly maxBytes?: number;
  readonly maxObjectBytes?: number;
  readonly idleTtlDays?: number;
}

/** Disposable content-addressable cache scoped to an admitted workspace and calling package. */
export interface PoWorkspaceCache {
  readonly abiVersion: 1;
  get(key: PoWorkspaceCacheKey, options?: PoWorkspaceCacheOptions): Promise<PoWorkspaceCacheEntry | undefined>;
  put(
    key: PoWorkspaceCacheKey,
    value: PoWorkspaceCacheValue,
    options?: PoWorkspaceCacheOptions,
  ): Promise<PoWorkspaceCacheEntry>;
  getOrCompute(
    key: PoWorkspaceCacheKey,
    produce: (signal: AbortSignal) => Promise<PoWorkspaceCacheValue>,
    options?: PoWorkspaceCacheOptions,
  ): Promise<PoWorkspaceCacheEntry>;
  invalidate(key: PoWorkspaceCacheKey, options?: PoWorkspaceCacheOptions): Promise<void>;
}

/** Host-owned workspace cache factory projecting an isolated handle per calling package. */
export interface PoWorkspaceCacheFactory {
  forCaller(
    packageName: string,
    isActive: () => boolean,
    own: (dispose: () => void) => void,
    context?: {
      readonly level: 'host' | 'workspace' | 'session';
      readonly sessionId?: string;
      readonly workspaceId?: string;
    },
  ): PoWorkspaceCache;
  close(): Promise<void>;
}
