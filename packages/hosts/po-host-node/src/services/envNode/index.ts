import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, createWriteStream, type Dir, type Stats, type WriteStream } from 'node:fs';
import {
  access,
  appendFile,
  chmod,
  copyFile,
  type FileHandle,
  link,
  lstat,
  mkdir,
  mkdtemp,
  opendir,
  open as openFile,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { homedir, constants as osConstants, tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve, win32 } from 'node:path';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

import {
  type BinaryReader,
  type DirReader,
  type ExecutionEnv,
  ExecutionError,
  err,
  type FileChange,
  FileError,
  type FileInfo,
  type FileKind,
  type FileWatcher,
  type LineScan,
  LineScanner,
  ok,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type ShellOutputInfo,
  StreamDecoder,
  type TextLine,
  type TextLineReader,
  toError,
  type WatchTarget,
} from '@agimon-ai/po-agent/env';
import type { PoArtifactFilesDriver } from '@agimon-ai/po-contract';
import type { Context } from '@agimon-ai/po-contract/context';
import { Effect } from 'effect';

import { nodeArtifactFiles } from '../artifactFiles';
import { nodeEnvironment } from '../nodePlatform/sync';
import { NodeFileWatcher, type NodeWatchOptions } from './nodeWatch';

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;
const EXIT_STDIO_GRACE_MS = 100;
const SPILL_HIGH_WATER_MARK = 1024 * 1024;
/** Largest single read of a `BinaryReader`, so a huge `length` allocates only as much as the file yields. */
const BINARY_READ_CHUNK = 1024 * 1024;

type SpillChunk = string | Uint8Array;

function resolveTimeoutMs(timeout: number | undefined): Result<number | undefined, ExecutionError> {
  if (timeout === undefined) return ok(undefined);
  if (!Number.isFinite(timeout) || timeout <= 0) {
    return err(new ExecutionError({ code: 'timeout', message: 'Invalid timeout: must be a finite number of seconds' }));
  }

  const timeoutMs = timeout * 1000;
  if (timeoutMs > MAX_TIMEOUT_MS) {
    return err(
      new ExecutionError({ code: 'timeout', message: `Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds` }),
    );
  }
  return ok(timeoutMs);
}

function resolvePath(cwd: string, path: string): string {
  let normalized = path;
  if (normalized === '~') {
    normalized = homedir();
  } else if (normalized.startsWith('~/') || (process.platform === 'win32' && normalized.startsWith('~\\'))) {
    normalized = join(homedir(), normalized.slice(2));
  } else if (normalized.startsWith('file://')) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {
      // Keep malformed URLs as ordinary paths so filesystem methods preserve their non-throwing contract.
      return resolve(cwd, path);
    }
  }
  return isAbsolute(normalized) ? resolve(normalized) : resolve(cwd, normalized);
}

function fileKindFromStats(stats: {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}): FileKind | undefined {
  if (stats.isFile()) return 'file';
  if (stats.isDirectory()) return 'directory';
  if (stats.isSymbolicLink()) return 'symlink';
  return undefined;
}

function fileInfoFromStats(
  path: string,
  stats: {
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
    size: number;
    mtimeMs: number;
    atimeMs?: number;
  },
): Result<FileInfo, FileError> {
  const kind = fileKindFromStats(stats);
  if (!kind) return err(new FileError({ code: 'invalid', message: 'Unsupported file type', path }));
  return ok({
    name: basename(path),
    path,
    kind,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    ...(stats.atimeMs === undefined ? {} : { atimeMs: stats.atimeMs }),
  });
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function toFileError(error: unknown, fallbackPath?: string): FileError {
  if (error instanceof FileError) return error;
  const cause = toError(error);
  const nodeError = isNodeError(error) ? error : undefined;
  const path = typeof nodeError?.path === 'string' ? nodeError.path : fallbackPath;
  if (nodeError) {
    const message = nodeError.message;
    const dest =
      'dest' in nodeError && typeof (nodeError as { dest?: unknown }).dest === 'string'
        ? (nodeError as { dest: string }).dest
        : undefined;
    const details = {
      ...(typeof nodeError.code === 'string' ? { nativeCode: nodeError.code } : {}),
      ...(typeof nodeError.syscall === 'string' ? { syscall: nodeError.syscall } : {}),
      ...(dest !== undefined ? { dest } : {}),
    };
    switch (nodeError.code) {
      case 'ABORT_ERR':
        return new FileError({ code: 'aborted', message, path, cause, ...details });
      case 'ENOENT':
        return new FileError({ code: 'not_found', message, path, cause, ...details });
      case 'EACCES':
      case 'EPERM':
        return new FileError({ code: 'permission_denied', message, path, cause, ...details });
      case 'EEXIST':
        return new FileError({ code: 'already_exists', message, path, cause, ...details });
      case 'ENOTDIR':
        return new FileError({ code: 'not_directory', message, path, cause, ...details });
      case 'EISDIR':
      case 'ERR_FS_EISDIR':
        return new FileError({ code: 'is_directory', message, path, cause, ...details });
      case 'ENOTEMPTY':
        return new FileError({ code: 'not_empty', message, path, cause, ...details });
      case 'ELOOP':
        return new FileError({ code: 'loop', message, path, cause, ...details });
      case 'EINVAL':
        return new FileError({ code: 'invalid', message, path, cause, ...details });
      case 'ENOTSUP':
      case 'EOPNOTSUPP':
        return new FileError({ code: 'not_supported', message, path, cause, ...details });
    }
    return new FileError({ code: 'unknown', message, path, cause, ...details });
  }
  return new FileError({ code: 'unknown', message: cause.message, path, cause });
}

function abortResult<TValue>(signal: AbortSignal | undefined, path?: string): Result<TValue, FileError> | undefined {
  return signal?.aborted ? err(new FileError({ code: 'aborted', message: 'aborted', path })) : undefined;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    // Shell discovery skips inaccessible candidates just like missing ones.
    return false;
  }
}

async function runCommand(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; status: number | null }> {
  return Effect.runPromise(
    Effect.callback<{ stdout: string; status: number | null }>((resume) => {
      let stdout = '';
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(command, args, {
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        });
      } catch {
        // A failed probe has no exit status; discovery can try the next shell.
        resume(Effect.succeed({ stdout: '', status: null }));
        return;
      }
      const timeout = setTimeout(() => {
        if (child.pid) killProcessTree(child.pid);
      }, timeoutMs);
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.on('error', () => {
        clearTimeout(timeout);
        resume(Effect.succeed({ stdout: '', status: null }));
      });
      child.on('close', (status) => {
        clearTimeout(timeout);
        resume(Effect.succeed({ stdout, status }));
      });
      return Effect.sync(() => {
        clearTimeout(timeout);
        if (child.pid) killProcessTree(child.pid);
      });
    }),
  );
}

async function findExecutableOnPath(executable: string): Promise<string | null> {
  const result = await runCommand(process.platform === 'win32' ? 'where' : 'which', [executable], 5000);
  if (result.status !== 0 || !result.stdout) return null;
  const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
  return firstMatch && (await pathExists(firstMatch)) ? firstMatch : null;
}

// Keep in sync with packages/coding-agent/src/utils/shell.ts.
// Git for Windows reports its POSIX shell as `<root>/usr/bin/sh.exe`.
const GIT_FOR_WINDOWS_SHELL_SUFFIX = win32.join('usr', 'bin', 'sh.exe');

// Git Bash of the Git for Windows installation whose git.exe is on PATH, wherever it is installed.
// Returns the `<root>\bin\bash.exe` launcher, which sets up MSYSTEM and PATH for `usr\bin\bash.exe`.
async function findGitBashOfGitOnPath(): Promise<string | null> {
  const git = await findExecutableOnPath('git.exe');
  if (!git) return null;
  const result = await runCommand(git, ['var', 'GIT_SHELL_PATH'], 5000);
  if (result.status !== 0) return null;
  const gitShell = win32.normalize(result.stdout.trim());
  if (!gitShell.toLowerCase().endsWith(`\\${GIT_FOR_WINDOWS_SHELL_SUFFIX}`)) return null;
  const bash = win32.join(gitShell.slice(0, -GIT_FOR_WINDOWS_SHELL_SUFFIX.length), 'bin', 'bash.exe');
  return (await pathExists(bash)) ? bash : null;
}

interface ShellConfig {
  shell: string;
  args: string[];
  commandTransport?: 'argv' | 'stdin' | 'env';
}

const SHELL_COMMAND_ENV_VAR = 'PI_BASH_COMMAND';

// Keep in sync with packages/coding-agent/src/utils/shell.ts.
function isLegacyWslBashPath(path: string): boolean {
  const normalized = win32.normalize(path).toLowerCase();
  const systemRoot = nodeEnvironment().SystemRoot;
  if (systemRoot) {
    if (!/^[a-z]:[\\/]/i.test(systemRoot)) return false;
    return ['System32', 'Sysnative'].some(
      (directory) => normalized === win32.join(systemRoot, directory, 'bash.exe').toLowerCase(),
    );
  }
  // Fall back to conventional launcher paths only when the Windows directory is unknown.
  return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized);
}

// Keep in sync with packages/coding-agent/src/utils/shell.ts.
// Bash builds for Windows (Git Bash, MSYS2, Cygwin) parse their command line with the Cygwin
// runtime, which silently cuts quoted arguments after about 8 KB and splits unquoted ones at
// newlines (#12340), so `bash -c <command>` can run only part of a command. The command goes in
// an environment variable instead, which arrives whole or not at all. The runner drops the
// variable before the command runs so child processes do not inherit it, and fails if it is
// missing, for callers that still append the command to `args`. The `unset` shares the
// command's first line, so `$LINENO` and error line numbers match `bash -c`; `--` keeps a
// command that starts with `-` from being read as an option of `eval`.
const WINDOWS_ENV_COMMAND_RUNNER = `: "\${${SHELL_COMMAND_ENV_VAR}?pi: the command was not passed in ${SHELL_COMMAND_ENV_VAR}}"; eval -- "unset ${SHELL_COMMAND_ENV_VAR}; $${SHELL_COMMAND_ENV_VAR}"`;

function getBashShellConfig(shell: string): ShellConfig {
  if (isLegacyWslBashPath(shell)) return { shell, args: ['-s'], commandTransport: 'stdin' };
  if (process.platform === 'win32' && isWindowsBashPath(shell)) {
    return { shell, args: ['-c', WINDOWS_ENV_COMMAND_RUNNER], commandTransport: 'env' };
  }
  return { shell, args: ['-c'] };
}

// Other custom shells keep argv. Launchers under WindowsApps (the `bash.exe` alias and its
// package directories) start WSL, which does not receive Windows environment variables.
function isWindowsBashPath(path: string): boolean {
  const segments = win32.normalize(path).toLowerCase().split('\\');
  const name = segments.pop();
  return (name === 'bash.exe' || name === 'bash') && !segments.includes('windowsapps');
}

async function getShellConfig(customShellPath?: string): Promise<Result<ShellConfig, ExecutionError>> {
  if (customShellPath) {
    if (await pathExists(customShellPath)) {
      return ok(getBashShellConfig(customShellPath));
    }
    return err(
      new ExecutionError({ code: 'shell_unavailable', message: `Custom shell path not found: ${customShellPath}` }),
    );
  }
  if (process.platform === 'win32') {
    const candidates: string[] = [];
    const programFiles = nodeEnvironment().ProgramFiles;
    if (programFiles) candidates.push(`${programFiles}\\Git\\bin\\bash.exe`);
    const programFilesX86 = nodeEnvironment()['ProgramFiles(x86)'];
    if (programFilesX86) candidates.push(`${programFilesX86}\\Git\\bin\\bash.exe`);
    for (const candidate of candidates) {
      if (await pathExists(candidate)) {
        return ok(getBashShellConfig(candidate));
      }
    }
    // Must precede the generic bash.exe lookup, which usually finds the WSL launcher in System32 first.
    const gitBash = await findGitBashOfGitOnPath();
    if (gitBash) {
      return ok(getBashShellConfig(gitBash));
    }
    const bashOnPath = await findExecutableOnPath('bash.exe');
    if (bashOnPath) {
      return ok(getBashShellConfig(bashOnPath));
    }
    return err(
      new ExecutionError({
        code: 'shell_unavailable',
        message:
          `No bash shell found. Options:\n` +
          `  1. Install Git for Windows: https://git-scm.com/download/win\n` +
          `  2. Add your bash to PATH (Cygwin, MSYS2, etc.)\n` +
          '  3. Configure an explicit shellPath\n\n' +
          `Searched Git Bash in:\n${candidates.map((path) => `  ${path}`).join('\n')}\n` +
          '  the Git for Windows installation of git.exe on PATH',
      }),
    );
  }

  if (await pathExists('/bin/bash')) {
    return ok(getBashShellConfig('/bin/bash'));
  }
  const bashOnPath = await findExecutableOnPath('bash');
  if (bashOnPath) {
    return ok(getBashShellConfig(bashOnPath));
  }
  return ok({ shell: 'sh', args: ['-c'] });
}

function getShellEnv(
  baseEnv?: NodeJS.ProcessEnv,
  extraEnv?: Record<string, string>,
  inheritEnv = true,
): NodeJS.ProcessEnv {
  if (!inheritEnv) return { ...extraEnv };
  return {
    ...process.env,
    ...baseEnv,
    ...extraEnv,
  };
}

// Cleanup must not replace the original I/O or cancellation result. Avoid logging paths and command arguments.
function warnCleanup(operation: string, error: unknown): void {
  const code = isNodeError(error) ? error.code : undefined;
  process.emitWarning(`${operation} failed (${code ?? 'unknown'})`, { code: 'PO_ENV_CLEANUP' });
}

function warnClose(error: unknown): void {
  warnCleanup('Closing a filesystem handle', error);
}

function killProcessTree(pid: number): void {
  if (process.platform === 'win32') {
    try {
      const child = spawn(
        join(nodeEnvironment().SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/F', '/T', '/PID', String(pid)],
        {
          stdio: 'ignore',
          detached: true,
          windowsHide: true,
        },
      );
      child.once('error', (error) => warnCleanup('Starting taskkill', error));
    } catch (error) {
      warnCleanup('Starting taskkill', error);
    }
    return;
  }

  try {
    process.kill(-pid, 'SIGKILL');
  } catch (groupError) {
    // A non-detached child may not have a process group. Still try its PID.
    if (!isNodeError(groupError) || groupError.code !== 'ESRCH') warnCleanup('Killing a process group', groupError);
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      // A child that exited before cancellation already satisfies the request.
      if (isNodeError(error) && error.code === 'ESRCH') return;
      warnCleanup('Killing a child process', error);
    }
  }
}

function waitForChildProcess(
  child: ChildProcess,
  spillIsDraining: () => boolean,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return Effect.runPromise(
    Effect.callback<{ code: number | null; signal: NodeJS.Signals | null }, Error>((resume) => {
      let settled = false;
      let exited = false;
      let exitCode: number | null = null;
      let exitSignal: NodeJS.Signals | null = null;
      let postExitTimer: ReturnType<typeof setTimeout> | undefined;
      let stdoutEnded = child.stdout === null;
      let stderrEnded = child.stderr === null;

      const cleanup = (): void => {
        if (postExitTimer) clearTimeout(postExitTimer);
        child.removeListener('error', onError);
        child.removeListener('exit', onExit);
        child.removeListener('close', onClose);
        child.stdout?.removeListener('end', onStdoutEnd);
        child.stderr?.removeListener('end', onStderrEnd);
        child.stdout?.removeListener('data', onData);
        child.stderr?.removeListener('data', onData);
      };
      const finalize = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        child.stdout?.destroy();
        child.stderr?.destroy();
        resume(Effect.succeed({ code: exitCode, signal: exitSignal }));
      };
      const maybeFinalizeAfterExit = (): void => {
        if (exited && stdoutEnded && stderrEnded) finalize();
      };
      const armIdleTimer = (): void => {
        if (postExitTimer) clearTimeout(postExitTimer);
        postExitTimer = setTimeout(() => {
          if (spillIsDraining()) armIdleTimer();
          else finalize();
        }, EXIT_STDIO_GRACE_MS);
      };
      const onData = (): void => {
        if (exited && !settled) armIdleTimer();
      };
      const onStdoutEnd = (): void => {
        stdoutEnded = true;
        maybeFinalizeAfterExit();
      };
      const onStderrEnd = (): void => {
        stderrEnded = true;
        maybeFinalizeAfterExit();
      };
      const onError = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resume(Effect.fail(error));
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        exited = true;
        exitCode = code;
        exitSignal = signal;
        maybeFinalizeAfterExit();
        if (!settled) armIdleTimer();
      };
      const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
        exitCode = code;
        exitSignal = signal;
        finalize();
      };

      child.stdout?.once('end', onStdoutEnd);
      child.stderr?.once('end', onStderrEnd);
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.once('error', onError);
      child.once('exit', onExit);
      child.once('close', onClose);
      return Effect.sync(() => {
        if (settled) return;
        settled = true;
        cleanup();
      });
    }),
  );
}

/** Strict LF reader; Node readline does not report whether its final line was newline-terminated. */
class NodeTextLineReader implements TextLineReader {
  private readonly file: Awaited<ReturnType<typeof openFile>>;
  private readonly path: string;
  private readonly decoder = new StreamDecoder();
  private readonly chunk = new Uint8Array(64 * 1024);
  private byteOffset = 0;
  private buffered = '';
  private ended = false;
  private closed = false;

  constructor(file: Awaited<ReturnType<typeof openFile>>, path: string) {
    this.file = file;
    this.path = path;
  }

  async readLine(context: Context): Promise<Result<TextLine | undefined, FileError>> {
    const aborted = abortResult<TextLine | undefined>(context.abortSignal, this.path);
    if (aborted) return aborted;
    if (this.closed)
      return err(new FileError({ code: 'invalid', message: 'Text line reader is closed', path: this.path }));

    try {
      let newline = this.buffered.indexOf('\n');
      while (newline === -1 && !this.ended) {
        // Explicit positions allow an aborted read to be retried without skipping bytes.
        const { bytesRead } = await this.file.read(this.chunk, 0, this.chunk.length, this.byteOffset);
        const afterReadAbort = abortResult<TextLine | undefined>(context.abortSignal, this.path);
        if (afterReadAbort) return afterReadAbort;
        this.byteOffset += bytesRead;
        this.ended = bytesRead === 0;
        const text = this.ended ? this.decoder.decode() : this.decoder.decode(this.chunk.subarray(0, bytesRead));
        // Only the new text is scanned, so a line longer than one read is not rescanned per read.
        const found = text.indexOf('\n');
        if (found !== -1) newline = this.buffered.length + found;
        this.buffered += text;
      }
      if (newline !== -1) {
        const text = this.buffered.slice(0, newline);
        this.buffered = this.buffered.slice(newline + 1);
        return ok({ text, terminated: true });
      }
      if (this.buffered.length === 0) return ok(undefined);
      const text = this.buffered;
      this.buffered = '';
      return ok({ text, terminated: false });
    } catch (error) {
      return err(toFileError(error, this.path));
    }
  }

  async close(_context: Context): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.buffered = '';
    await this.file.close().catch(warnClose);
  }
}

function closedResult<TValue>(what: string, path: string): Result<TValue, FileError> {
  return err(new FileError({ code: 'invalid', message: `${what} is closed`, path }));
}

class NodeBinaryReader implements BinaryReader {
  private readonly file: FileHandle;
  private readonly path: string;
  private closed = false;

  constructor(file: FileHandle, path: string) {
    this.file = file;
    this.path = path;
  }

  async info(context: Context): Promise<Result<FileInfo, FileError>> {
    const aborted = abortResult<FileInfo>(context.abortSignal, this.path);
    if (aborted) return aborted;
    if (this.closed) return closedResult('Binary reader', this.path);
    try {
      return fileInfoFromStats(this.path, await this.file.stat());
    } catch (error) {
      return err(toFileError(error, this.path));
    }
  }

  async read(offset: number, length: number, context: Context): Promise<Result<Uint8Array, FileError>> {
    const aborted = abortResult<Uint8Array>(context.abortSignal, this.path);
    if (aborted) return aborted;
    if (this.closed) return closedResult('Binary reader', this.path);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
      return err(
        new FileError({
          code: 'invalid',
          message: 'Offset and length must be non-negative safe integers',
          path: this.path,
        }),
      );
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < length) {
        const chunk = new Uint8Array(Math.min(length - total, BINARY_READ_CHUNK));
        const { bytesRead } = await this.file.read(chunk, 0, chunk.length, offset + total);
        const afterReadAbort = abortResult<Uint8Array>(context.abortSignal, this.path);
        if (afterReadAbort) return afterReadAbort;
        if (bytesRead === 0) break;
        chunks.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
        total += bytesRead;
      }
    } catch (error) {
      return err(toFileError(error, this.path));
    }
    if (chunks.length === 1) return ok(chunks[0]!);
    const bytes = new Uint8Array(total);
    let position = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, position);
      position += chunk.length;
    }
    return ok(bytes);
  }

  async scanLines(
    options: { startLine: number; endLine?: number },
    context: Context,
  ): Promise<Result<LineScan, FileError>> {
    const aborted = abortResult<LineScan>(context.abortSignal, this.path);
    if (aborted) return aborted;
    if (this.closed) return closedResult('Binary reader', this.path);
    let scanner: LineScanner;
    try {
      scanner = new LineScanner(options.startLine, options.endLine);
    } catch {
      return err(new FileError({ code: 'invalid', message: 'Invalid line range', path: this.path }));
    }
    const chunk = new Uint8Array(64 * 1024);
    try {
      for (let position = 0; ;) {
        const { bytesRead } = await this.file.read(chunk, 0, chunk.length, position);
        const afterReadAbort = abortResult<LineScan>(context.abortSignal, this.path);
        if (afterReadAbort) return afterReadAbort;
        if (bytesRead === 0) return ok(scanner.finish());
        scanner.push(chunk.subarray(0, bytesRead));
        position += bytesRead;
      }
    } catch (error) {
      return err(toFileError(error, this.path));
    }
  }

  async close(_context: Context): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.file.close().catch(warnClose);
  }
}

class NodeDirReader implements DirReader {
  private readonly dir: Dir;
  private readonly path: string;
  private done = false;
  private closed = false;

  constructor(dir: Dir, path: string) {
    this.dir = dir;
    this.path = path;
  }

  async next(maxEntries: number, context: Context): Promise<Result<{ entries: FileInfo[]; done: boolean }, FileError>> {
    const aborted = abortResult<{ entries: FileInfo[]; done: boolean }>(context.abortSignal, this.path);
    if (aborted) return aborted;
    if (this.closed) return closedResult('Directory reader', this.path);
    if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
      return err(
        new FileError({ code: 'invalid', message: 'maxEntries must be a positive safe integer', path: this.path }),
      );
    }
    const entries: FileInfo[] = [];
    try {
      while (!this.done && entries.length < maxEntries) {
        const entry = await this.dir.read();
        if (entry === null) {
          this.done = true;
          break;
        }
        const loopAbort = abortResult<{ entries: FileInfo[]; done: boolean }>(context.abortSignal, this.path);
        if (loopAbort) return loopAbort;
        const entryPath = resolve(this.path, entry.name);
        let stats: Stats;
        try {
          stats = await lstat(entryPath);
        } catch (error) {
          // Removed between enumeration and lstat: not part of the listing any more.
          if (isNodeError(error) && error.code === 'ENOENT') continue;
          return err(toFileError(error, entryPath));
        }
        const info = fileInfoFromStats(entryPath, stats);
        if (info.ok) entries.push(info.value);
      }
      return ok({ entries, done: this.done });
    } catch (error) {
      return err(toFileError(error, this.path));
    }
  }

  async close(_context: Context): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.dir.close().catch(warnClose);
  }
}

function symlinkRefused(path: string, cause?: Error): FileError {
  return new FileError({ code: 'invalid', message: 'Refusing to follow a symbolic link', path, cause });
}

export class NodeExecutionEnv implements ExecutionEnv {
  /** Every local environment sees the same files. */
  readonly id: string = 'node:local';
  readonly artifactFiles: PoArtifactFilesDriver = nodeArtifactFiles;
  cwd: string;
  private shellPath?: string;
  private shellEnv?: NodeJS.ProcessEnv;
  private watchOptions: NodeWatchOptions;
  private activeChildPids = new Set<number>();

  private readonly temporaryDirectory: string;

  constructor(options: {
    cwd: string;
    temporaryDirectory?: string;
    shellPath?: string;
    shellEnv?: NodeJS.ProcessEnv;
    watch?: NodeWatchOptions;
  }) {
    this.temporaryDirectory = options.temporaryDirectory ?? tmpdir();
    this.cwd = options.cwd;
    this.shellPath = options.shellPath;
    this.shellEnv = options.shellEnv;
    this.watchOptions = options.watch ?? {};
  }

  async watch(
    targets: readonly WatchTarget[],
    onChange: (change: FileChange) => void,
    context: Context,
  ): Promise<Result<FileWatcher, FileError>> {
    const aborted = abortResult<FileWatcher>(context.abortSignal);
    if (aborted) return aborted;
    try {
      const watcher = await NodeFileWatcher.open(
        targets,
        (path) => resolvePath(this.cwd, path),
        onChange,
        this.watchOptions,
      );
      const afterOpenAbort = abortResult<FileWatcher>(context.abortSignal);
      if (afterOpenAbort) {
        await watcher.stop(context);
        return afterOpenAbort;
      }
      return ok(watcher);
    } catch (error) {
      return err(toFileError(error));
    }
  }

  async absolutePath(path: string, _context: Context): Promise<Result<string, FileError>> {
    return ok(resolvePath(this.cwd, path));
  }

  async joinPath(parts: string[], _context: Context): Promise<Result<string, FileError>> {
    return ok(join(...parts));
  }

  async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const signal = context.abortSignal;
    if (signal?.aborted) return err(new ExecutionError({ code: 'aborted', message: 'aborted' }));
    const timeoutMsResult = resolveTimeoutMs(options?.timeout);
    if (!timeoutMsResult.ok) return err(timeoutMsResult.error);
    const timeoutMs = timeoutMsResult.value;

    const cwd = options?.cwd ? resolvePath(this.cwd, options.cwd) : this.cwd;
    // A string runs through the shell; an argv array runs its program directly, without shell parsing.
    let program: string;
    let args: readonly string[];
    let stdinCommand: string | undefined;
    let envCommand: string | undefined;
    if (typeof command === 'string') {
      const shellConfig = await getShellConfig(this.shellPath);
      if (!shellConfig.ok) return shellConfig;
      const transport = shellConfig.value.commandTransport ?? 'argv';
      program = shellConfig.value.shell;
      args = transport === 'argv' ? [...shellConfig.value.args, command] : shellConfig.value.args;
      stdinCommand = transport === 'stdin' ? command : undefined;
      envCommand = transport === 'env' ? command : undefined;
    } else {
      const [first, ...rest] = command;
      if (first === undefined)
        return err(new ExecutionError({ code: 'spawn_error', message: 'Empty argv: no program to run' }));
      program = first;
      args = rest;
    }
    try {
      await access(cwd, constants.F_OK);
    } catch (error) {
      const cause = toError(error);
      return err(
        new ExecutionError({
          code: 'spawn_error',
          message: `Working directory does not exist: ${cwd}\nCannot execute bash commands.`,
          cause,
        }),
      );
    }

    return Effect.runPromise(
      Effect.callback<Result<ShellExecResult, ExecutionError>>((resume) => {
        let settled = false;
        let timedOut = false;
        let callbackError: ExecutionError | undefined;
        let spillError: ExecutionError | undefined;
        let child: ReturnType<typeof spawn> | undefined;
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        const spillPrefix: SpillChunk[] = [];
        let spillPath: string | undefined;
        const spillQueue: SpillChunk[] = [];
        let spillStart: Promise<void> | undefined;
        let spillStream: WriteStream | undefined;
        let spillBackpressured = false;

        const onAbort = () => {
          if (child?.pid) killProcessTree(child.pid);
        };
        const failCallback = (error: unknown) => {
          if (callbackError !== undefined) return;
          const cause = toError(error);
          callbackError = new ExecutionError({ code: 'callback_error', message: cause.message, cause });
          onAbort();
        };
        // One decoder per stream, so a character split across chunks of one stream survives interleaving.
        const stdoutDecoder = new StreamDecoder();
        const stderrDecoder = new StreamDecoder();
        // No output reaches the caller after exec() settled, for example from a descendant holding stdio open.
        const emit = (text: string, stream: ShellOutputInfo['stream']): void => {
          if (settled || text === '' || options?.onOutput === undefined || callbackError !== undefined) return;
          try {
            options.onOutput(text, context, { stream });
          } catch (error) {
            failCallback(error);
          }
        };
        // Output seen before the spill starts: counted against the thresholds and kept for the spill's prefix.
        let seenBytes = 0;
        let seenNewlines = 0;

        const settle = (result: Result<ShellExecResult, ExecutionError>) => {
          if (settled) return;
          settled = true;
          if (timeoutId) clearTimeout(timeoutId);
          if (signal) signal.removeEventListener('abort', onAbort);
          if (child?.pid) this.activeChildPids.delete(child.pid);
          resume(Effect.succeed(result));
        };
        const pauseOutput = () => {
          child?.stdout?.pause();
          child?.stderr?.pause();
        };
        const resumeOutput = () => {
          if (callbackError || spillError || timedOut || signal?.aborted || spillBackpressured) return;
          child?.stdout?.resume();
          child?.stderr?.resume();
        };
        const failSpill = (error: unknown) => {
          if (spillError !== undefined) return;
          const cause = toError(error);
          spillError = new ExecutionError({
            code: 'unknown',
            message: `Failed to preserve complete shell output: ${cause.message}`,
            cause,
          });
          spillBackpressured = false;
          onAbort();
        };
        const writeSpill = (chunk: SpillChunk): void => {
          if (spillStream === undefined || chunk.length === 0) return;
          if (spillStream.write(chunk) || spillBackpressured) return;
          spillBackpressured = true;
          pauseOutput();
          spillStream.once('drain', () => {
            spillBackpressured = false;
            resumeOutput();
          });
        };
        const startSpill = (chunk: SpillChunk): void => {
          if (spillStream !== undefined) {
            writeSpill(chunk);
            return;
          }
          spillQueue.push(chunk);
          if (spillStart !== undefined) return;
          pauseOutput();
          spillStart = (async () => {
            const created = await this.createTempFile({ prefix: 'pi-output-', suffix: '.log' }, context);
            if (!created.ok) throw created.error;
            spillPath = created.value;
            spillStream = createWriteStream(spillPath, { flags: 'a', highWaterMark: SPILL_HIGH_WATER_MARK });
            spillStream.on('error', failSpill);
            for (const queued of spillQueue) writeSpill(queued);
            spillQueue.length = 0;
          })()
            .catch(failSpill)
            .finally(resumeOutput);
        };
        const finishSpill = async (): Promise<void> => {
          await spillStart;
          const stream = spillStream;
          if (stream === undefined || spillError !== undefined || stream.destroyed) return;
          const done = finished(stream, { readable: false, cleanup: true });
          stream.end();
          await done.catch(failSpill);
        };

        try {
          child = spawn(program, args, {
            cwd,
            detached: process.platform !== 'win32',
            env: getShellEnv(
              this.shellEnv,
              envCommand === undefined ? options?.env : { ...options?.env, [SHELL_COMMAND_ENV_VAR]: envCommand },
              options?.inheritEnv,
            ),
            stdio: [stdinCommand === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
            windowsHide: true,
          });
          if (child.pid) this.activeChildPids.add(child.pid);
          if (stdinCommand !== undefined) {
            child.stdin?.on('error', () => {});
            child.stdin?.end(stdinCommand);
          }
        } catch (error) {
          const cause = toError(error);
          settle(err(new ExecutionError({ code: 'spawn_error', message: cause.message, cause })));
          return;
        }

        timeoutId =
          timeoutMs === undefined
            ? undefined
            : setTimeout(() => {
                timedOut = true;
                onAbort();
              }, timeoutMs);

        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }

        const feed = (source: ShellOutputInfo['stream'], decoder: StreamDecoder) => (chunk: Uint8Array) => {
          emit(decoder.decode(chunk), source);
          const spill = options?.spill;
          if (spill === undefined || chunk.length === 0) return;
          if (spillStart !== undefined) {
            startSpill(chunk);
            return;
          }
          seenBytes += chunk.length;
          for (let index = chunk.indexOf(0x0a); index !== -1; index = chunk.indexOf(0x0a, index + 1)) seenNewlines++;
          const lines = seenNewlines + (chunk[chunk.length - 1] === 0x0a ? 0 : 1);
          if (seenBytes <= spill.afterBytes && lines <= spill.afterLines) {
            spillPrefix.push(chunk);
            return;
          }
          for (const prefix of spillPrefix) startSpill(prefix);
          spillPrefix.length = 0;
          startSpill(chunk);
        };
        child.stdout?.on('data', feed('stdout', stdoutDecoder));
        child.stderr?.on('data', feed('stderr', stderrDecoder));

        void waitForChildProcess(
          child,
          () =>
            spillError === undefined && spillStart !== undefined && (spillStream === undefined || spillBackpressured),
        ).then(
          async ({ code, signal: exitSignal }) => {
            await finishSpill();
            emit(stdoutDecoder.decode(), 'stdout');
            emit(stderrDecoder.decode(), 'stderr');
            if (callbackError) {
              settle(err(callbackError));
              return;
            }
            const interrupted = timedOut
              ? new ExecutionError({ code: 'timeout', message: `timeout:${options?.timeout}`, spillPath })
              : signal?.aborted
                ? new ExecutionError({ code: 'aborted', message: 'aborted', spillPath })
                : undefined;
            if (interrupted !== undefined) {
              settle(err(interrupted));
              return;
            }
            if (spillError) {
              settle(err(spillError));
              return;
            }
            // A process killed by a signal (e.g. OOM killer) has no exit code; map it
            // to the conventional 128 + signal number so callers do not mistake it
            // for a successful exit.
            const exitCode = code ?? (exitSignal ? 128 + (osConstants.signals[exitSignal] ?? 0) : 1);
            settle(ok({ exitCode, ...(spillPath === undefined ? {} : { spillPath }) }));
          },
          (error: Error) =>
            settle(err(new ExecutionError({ code: 'spawn_error', message: error.message, cause: error }))),
        );
        return Effect.sync(() => {
          if (settled) return;
          settled = true;
          if (timeoutId) clearTimeout(timeoutId);
          if (signal) signal.removeEventListener('abort', onAbort);
          if (child?.pid) {
            this.activeChildPids.delete(child.pid);
            killProcessTree(child.pid);
          }
        });
      }),
    );
  }

  async openTextLineReader(path: string, context: Context): Promise<Result<TextLineReader, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const aborted = abortResult<TextLineReader>(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      const file = await openFile(resolved, 'r');
      const afterOpenAbort = abortResult<TextLineReader>(context.abortSignal, resolved);
      if (afterOpenAbort) {
        await file.close().catch(warnClose);
        return afterOpenAbort;
      }
      return ok(new NodeTextLineReader(file, resolved));
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const signal = context.abortSignal;
    const aborted = abortResult<string>(signal, resolved);
    if (aborted) return aborted;
    try {
      return ok(await readFile(resolved, { encoding: 'utf8', signal }));
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async readTextLines(
    path: string,
    options: { maxLines?: number } | undefined,
    context: Context,
  ): Promise<Result<string[], FileError>> {
    if (options?.maxLines !== undefined && options.maxLines <= 0) return ok([]);
    const opened = await this.openTextLineReader(path, context);
    if (!opened.ok) return opened;
    const lines: string[] = [];
    try {
      while (options?.maxLines === undefined || lines.length < options.maxLines) {
        const line = await opened.value.readLine(context);
        if (!line.ok) return line;
        if (line.value === undefined) break;
        lines.push(line.value.text);
      }
      return ok(lines);
    } finally {
      await opened.value.close(context);
    }
  }

  async readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const signal = context.abortSignal;
    const aborted = abortResult<Uint8Array>(signal, resolved);
    if (aborted) return aborted;
    try {
      return ok(await readFile(resolved, { signal }));
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async openBinaryReader(
    path: string,
    options: { noFollow?: boolean } | undefined,
    context: Context,
  ): Promise<Result<BinaryReader, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const aborted = abortResult<BinaryReader>(context.abortSignal, resolved);
    if (aborted) return aborted;
    const noFollow = options?.noFollow === true;
    let file: FileHandle | undefined;
    try {
      let flags = constants.O_RDONLY;
      if (process.platform === 'win32') {
        // Windows has no O_NOFOLLOW; check the final component before opening (not race-free).
        if (noFollow && (await lstat(resolved)).isSymbolicLink()) return err(symlinkRefused(resolved));
      } else {
        // Nonblocking, so opening a FIFO does not wait for a writer.
        flags |= constants.O_NONBLOCK;
        if (noFollow) flags |= constants.O_NOFOLLOW;
      }
      file = await openFile(resolved, flags);
      const stats = await file.stat();
      if (!stats.isFile()) {
        await file.close().catch(warnClose);
        return err(
          stats.isDirectory()
            ? new FileError({
                code: 'is_directory',
                message: 'EISDIR: illegal operation on a directory, read',
                path: resolved,
              })
            : new FileError({ code: 'invalid', message: 'Not a regular file', path: resolved }),
        );
      }
      const afterOpenAbort = abortResult<BinaryReader>(context.abortSignal, resolved);
      if (afterOpenAbort) {
        await file.close().catch(warnClose);
        return afterOpenAbort;
      }
      return ok(new NodeBinaryReader(file, resolved));
    } catch (error) {
      await file?.close().catch(warnClose);
      // O_NOFOLLOW reports a final-component symlink as ELOOP (EMLINK on some BSDs).
      if (noFollow && isNodeError(error) && (error.code === 'ELOOP' || error.code === 'EMLINK')) {
        return err(symlinkRefused(resolved, toError(error)));
      }
      return err(toFileError(error, resolved));
    }
  }

  async writeFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const signal = context.abortSignal;
    const aborted = abortResult<void>(signal, resolved);
    if (aborted) return aborted;
    try {
      await mkdir(resolve(resolved, '..'), { recursive: true });
      const afterMkdirAbort = abortResult<void>(signal, resolved);
      if (afterMkdirAbort) return afterMkdirAbort;
      await writeFile(resolved, content, { signal });
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async writeFileWithOptions(
    path: string,
    content: string | Uint8Array,
    options: { flag?: string; mode?: number; createParentDirs?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const signal = context.abortSignal;
    const aborted = abortResult<void>(signal, resolved);
    if (aborted) return aborted;
    try {
      if (options?.createParentDirs === true) {
        await mkdir(resolve(resolved, '..'), { recursive: true });
        const afterMkdirAbort = abortResult<void>(signal, resolved);
        if (afterMkdirAbort) return afterMkdirAbort;
      }
      await writeFile(resolved, content, {
        signal,
        ...(options?.flag !== undefined ? { flag: options.flag } : {}),
        ...(options?.mode !== undefined ? { mode: options.mode } : {}),
      });
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async appendFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const signal = context.abortSignal;
    const aborted = abortResult<void>(signal, resolved);
    if (aborted) return aborted;
    try {
      await mkdir(resolve(resolved, '..'), { recursive: true });
      const afterMkdirAbort = abortResult<void>(signal, resolved);
      if (afterMkdirAbort) return afterMkdirAbort;
      await appendFile(resolved, content);
      const afterAppendAbort = abortResult<void>(signal, resolved);
      return afterAppendAbort ?? ok(undefined);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async truncateFile(path: string, size: number, context: Context): Promise<Result<void, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const signal = context.abortSignal;
    const aborted = abortResult<void>(signal, resolved);
    if (aborted) return aborted;
    if (!Number.isSafeInteger(size) || size < 0) {
      return err(
        new FileError({ code: 'invalid', message: 'File size must be a non-negative safe integer', path: resolved }),
      );
    }
    let file: Awaited<ReturnType<typeof openFile>> | undefined;
    try {
      file = await openFile(resolved, 'r+');
      await file.truncate(size);
      const afterTruncateAbort = abortResult<void>(signal, resolved);
      return afterTruncateAbort ?? ok(undefined);
    } catch (error) {
      return err(toFileError(error, resolved));
    } finally {
      await file?.close().catch(warnClose);
    }
  }

  async flushFile(path: string, context: Context): Promise<Result<void, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const signal = context.abortSignal;
    const aborted = abortResult<void>(signal, resolved);
    if (aborted) return aborted;
    let file: Awaited<ReturnType<typeof openFile>> | undefined;
    try {
      file = await openFile(resolved, 'r+');
      // POSIX refuses to open a directory for writing; Windows opens it, so check explicitly.
      if ((await file.stat()).isDirectory())
        return err(new FileError({ code: 'is_directory', message: 'Is a directory', path: resolved }));
      await file.sync();
      const afterSyncAbort = abortResult<void>(signal, resolved);
      return afterSyncAbort ?? ok(undefined);
    } catch (error) {
      return err(toFileError(error, resolved));
    } finally {
      await file?.close().catch(warnClose);
    }
  }

  async flushDir(path: string, context: Context): Promise<Result<void, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const signal = context.abortSignal;
    const aborted = abortResult<void>(signal, resolved);
    if (aborted) return aborted;
    let directory: Awaited<ReturnType<typeof openFile>> | undefined;
    try {
      if (process.platform === 'win32') {
        // Windows flushes a handle only with write access, and opens a file that way too: check the kind first.
        if (!(await stat(resolved)).isDirectory()) {
          return err(new FileError({ code: 'not_directory', message: 'Not a directory', path: resolved }));
        }
        directory = await openFile(resolved, 'r+');
        // Again on the handle: the path may have changed since.
        if (!(await directory.stat()).isDirectory()) {
          return err(new FileError({ code: 'not_directory', message: 'Not a directory', path: resolved }));
        }
      } else {
        // POSIX opens a directory read-only only. O_DIRECTORY refuses anything else at the open itself: without it
        // a FIFO would block the open until a writer came.
        directory = await openFile(resolved, constants.O_RDONLY | constants.O_DIRECTORY);
      }
      await directory.sync();
      const afterSyncAbort = abortResult<void>(signal, resolved);
      return afterSyncAbort ?? ok(undefined);
    } catch (error) {
      return err(toFileError(error, resolved));
    } finally {
      await directory?.close().catch(warnClose);
    }
  }

  async renameFile(sourcePath: string, destinationPath: string, context: Context): Promise<Result<void, FileError>> {
    const source = resolvePath(this.cwd, sourcePath);
    const destination = resolvePath(this.cwd, destinationPath);
    const aborted = abortResult<void>(context.abortSignal, destination);
    if (aborted) return aborted;
    try {
      await rename(source, destination);
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, source));
    }
  }

  async linkFile(existingPath: string, newPath: string, context: Context): Promise<Result<void, FileError>> {
    const source = resolvePath(this.cwd, existingPath);
    const destination = resolvePath(this.cwd, newPath);
    const aborted = abortResult<void>(context.abortSignal, destination);
    if (aborted) return aborted;
    try {
      await link(source, destination);
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, source));
    }
  }

  async fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const aborted = abortResult<FileInfo>(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      return fileInfoFromStats(resolved, await lstat(resolved));
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async statInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const aborted = abortResult<FileInfo>(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      return fileInfoFromStats(resolved, await stat(resolved));
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async utimes(path: string, atime: number, mtime: number, context: Context): Promise<Result<void, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const aborted = abortResult<void>(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      // Node treats negative numeric inputs as now, unlike pre-epoch dates and numeric strings.
      await utimes(resolved, atime < 0 ? String(atime) : atime, mtime < 0 ? String(mtime) : mtime);
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async copyFile(
    sourcePath: string,
    destinationPath: string,
    options: { mode?: number } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const source = resolvePath(this.cwd, sourcePath);
    const destination = resolvePath(this.cwd, destinationPath);
    const aborted = abortResult<void>(context.abortSignal, destination);
    if (aborted) return aborted;
    try {
      await copyFile(source, destination, options?.mode ?? 0);
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, source));
    }
  }

  async access(path: string, mode: number | undefined, context: Context): Promise<Result<void, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const aborted = abortResult<void>(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      await access(resolved, mode ?? constants.F_OK);
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async listDirKinds(path: string, context: Context): Promise<Result<Pick<FileInfo, 'name' | 'kind'>[], FileError>> {
    const resolved = resolvePath(this.cwd, path);
    type Entry = Pick<FileInfo, 'name' | 'kind'>;
    const aborted = abortResult<Entry[]>(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      const entries = await readdir(resolved, { withFileTypes: true });
      const afterRead = abortResult<Entry[]>(context.abortSignal, resolved);
      if (afterRead) return afterRead;
      const kinds: Entry[] = [];
      for (const entry of entries) {
        const kind = fileKindFromStats(entry);
        if (kind) kinds.push({ name: entry.name, kind });
      }
      return ok(kinds);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }
  async listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const signal = context.abortSignal;
    const aborted = abortResult<FileInfo[]>(signal, resolved);
    if (aborted) return aborted;
    try {
      const entries = await readdir(resolved, { withFileTypes: true });
      const infos: FileInfo[] = [];
      for (const entry of entries) {
        const loopAbort = abortResult<FileInfo[]>(signal, resolved);
        if (loopAbort) return loopAbort;
        const entryPath = resolve(resolved, entry.name);
        try {
          const info = fileInfoFromStats(entryPath, await lstat(entryPath));
          if (info.ok) infos.push(info.value);
        } catch (error) {
          // Removed between enumeration and lstat: not part of the listing any more.
          if (isNodeError(error) && error.code === 'ENOENT') continue;
          return err(toFileError(error, entryPath));
        }
      }
      return ok(infos);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const aborted = abortResult<DirReader>(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      const dir = await opendir(resolved);
      const afterOpenAbort = abortResult<DirReader>(context.abortSignal, resolved);
      if (afterOpenAbort) {
        await dir.close().catch(warnClose);
        return afterOpenAbort;
      }
      return ok(new NodeDirReader(dir, resolved));
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async canonicalPath(path: string, context: Context): Promise<Result<string, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const aborted = abortResult<string>(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      return ok(await realpath(resolved));
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
    const result = await this.fileInfo(path, context);
    if (result.ok) return ok(true);
    if (result.error.code === 'not_found') return ok(false);
    return err(result.error);
  }

  async setMode(path: string, mode: number, context: Context): Promise<Result<void, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const aborted = abortResult<void>(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      await chmod(resolved, mode);
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async createDir(
    path: string,
    options: { recursive?: boolean; mode?: number } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const aborted = abortResult<void>(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      await mkdir(resolved, {
        recursive: options?.recursive ?? true,
        ...(options?.mode !== undefined ? { mode: options.mode } : {}),
      });
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async remove(
    path: string,
    options: { recursive?: boolean; force?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const aborted = abortResult<void>(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      await rm(resolved, { recursive: options?.recursive ?? false, force: options?.force ?? false });
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async createTempDir(prefix: string | undefined, context: Context): Promise<Result<string, FileError>> {
    const aborted = abortResult<string>(context.abortSignal);
    if (aborted) return aborted;
    try {
      prefix ??= 'tmp-';
      return ok(await mkdtemp(join(this.temporaryDirectory, prefix)));
    } catch (error) {
      return err(toFileError(error));
    }
  }

  async createTempFile(
    options: { prefix?: string; suffix?: string } | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    const dir = await this.createTempDir('tmp-', context);
    if (!dir.ok) return dir;
    const filePath = join(dir.value, `${options?.prefix ?? ''}${randomUUID()}${options?.suffix ?? ''}`);
    try {
      await writeFile(filePath, '');
      return ok(filePath);
    } catch (error) {
      return err(toFileError(error, filePath));
    }
  }

  async cleanup(_context: Context): Promise<void> {
    for (const pid of this.activeChildPids) killProcessTree(pid);
    this.activeChildPids.clear();
  }
}
export type { NodeWatchOptions } from './nodeWatch';
