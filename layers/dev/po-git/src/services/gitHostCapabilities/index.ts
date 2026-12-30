import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type FileError,
  type FileSystem,
  type Result,
} from '@agimon-ai/po-core/platform';
import {
  PO_FS_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';

import type {
  GitExecError,
  GitHostCapabilities,
  GitHostFilesystem,
  GitHostPath,
  GitHostProcess,
  GitHostStat,
} from './type';

export type {
  GitExecError,
  GitHostCapabilities,
  GitHostFilesystem,
  GitHostPath,
  GitHostProcess,
  GitHostRuntime,
  GitHostStat,
} from './type';

type Environment = Readonly<Record<string, string | undefined>>;

const FILE_ERROR_TO_NODE_CODE: Readonly<Record<string, string>> = {
  aborted: 'ABORT_ERR',
  not_found: 'ENOENT',
  permission_denied: 'EACCES',
  already_exists: 'EEXIST',
  not_directory: 'ENOTDIR',
  is_directory: 'EISDIR',
  not_empty: 'ENOTEMPTY',
  loop: 'ELOOP',
  invalid: 'EINVAL',
  not_supported: 'ENOTSUP',
};

function toCodedFsError(error: FileError): Error & { code: string } {
  const code =
    error.nativeCode && error.nativeCode !== 'ERR_FS_EISDIR'
      ? error.nativeCode
      : (FILE_ERROR_TO_NODE_CODE[error.code] ?? 'EIO');
  return Object.assign(new Error(error.message), { code });
}

function unwrap<T>(result: Result<T, FileError>): T {
  if (!result.ok) throw toCodedFsError(result.error);
  return result.value;
}

function toStat(info: { kind: string; size: number; mtimeMs: number }): GitHostStat {
  return {
    size: info.size,
    mtimeMs: info.mtimeMs,
    isFile: () => info.kind === 'file',
    isDirectory: () => info.kind === 'directory',
    isSymbolicLink: () => info.kind === 'symlink',
  };
}

export function requireGitHost(host: GitHostCapabilities | undefined): GitHostCapabilities {
  if (!host) throw new Error('Git host capabilities are unavailable.');
  return host;
}

export function resolveGitHostFromScope(
  scope: Pick<PoServerScopeService, 'resolve'>,
  path: GitHostPath,
): GitHostCapabilities | undefined {
  const fs = scope.resolve(PO_FS_CONTRACT);
  const hostRuntime = scope.resolve(PO_HOST_RUNTIME_CONTRACT);
  const hostProcess = scope.resolve(PO_HOST_PROCESS_CONTRACT);
  if (!fs || !hostRuntime || !hostProcess) return undefined;
  return { fs, path, hostRuntime, hostProcess };
}

export function createGitFs(
  fs: FileSystem,
  hostProcess?: Pick<GitHostProcess, 'fileMode' | 'setFileMode'>,
): GitHostFilesystem {
  return {
    async access(target) {
      if (fs.access) {
        unwrap(await fs.access(target, 0, BACKGROUND_CONTEXT));
        return;
      }
      const present = unwrap(await fs.exists(target, BACKGROUND_CONTEXT));
      if (!present)
        throw Object.assign(new Error(`ENOENT: no such file or directory, access '${target}'`), { code: 'ENOENT' });
    },
    async chmod(target, mode) {
      if (hostProcess?.setFileMode) {
        await hostProcess.setFileMode(target, mode);
        return;
      }
      if (fs.setMode) {
        unwrap(await fs.setMode(target, mode, BACKGROUND_CONTEXT));
      }
    },
    async fileMode(target) {
      if (hostProcess?.fileMode) return hostProcess.fileMode(target);
      return undefined;
    },
    async link(existingPath, newPath) {
      if (!fs.linkFile) {
        throw Object.assign(new Error('Host filesystem does not support hard links.'), { code: 'ENOTSUP' });
      }
      unwrap(await fs.linkFile(existingPath, newPath, BACKGROUND_CONTEXT));
    },
    async lstat(target) {
      return toStat(unwrap(await fs.fileInfo(target, BACKGROUND_CONTEXT)));
    },
    async stat(target) {
      const read = fs.statInfo ? fs.statInfo(target, BACKGROUND_CONTEXT) : fs.fileInfo(target, BACKGROUND_CONTEXT);
      return toStat(unwrap(await read));
    },
    async mkdir(target, options) {
      unwrap(
        await fs.createDir(
          target,
          {
            recursive: options?.recursive ?? false,
            ...(options?.mode !== undefined ? { mode: options.mode } : {}),
          },
          BACKGROUND_CONTEXT,
        ),
      );
    },
    async readdir(target) {
      return unwrap(await fs.listDir(target, BACKGROUND_CONTEXT)).map((entry) => entry.name);
    },
    async readTextFile(target, signal) {
      const context = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
      return unwrap(await fs.readTextFile(target, context));
    },
    async readBinaryFile(target, signal) {
      const context = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
      return unwrap(await fs.readBinaryFile(target, context));
    },
    async realpath(target) {
      return unwrap(await fs.canonicalPath(target, BACKGROUND_CONTEXT));
    },
    async rename(from, to) {
      unwrap(await fs.renameFile(from, to, BACKGROUND_CONTEXT));
    },
    async rm(target, options) {
      unwrap(await fs.remove(target, options, BACKGROUND_CONTEXT));
    },
    async writeFile(target, content, options) {
      if (options?.mode !== undefined && fs.writeFileWithOptions) {
        unwrap(await fs.writeFileWithOptions(target, content, { mode: options.mode }, BACKGROUND_CONTEXT));
        return;
      }
      unwrap(await fs.writeFile(target, content, BACKGROUND_CONTEXT));
      if (options?.mode !== undefined) {
        if (hostProcess?.setFileMode) await hostProcess.setFileMode(target, options.mode);
        else if (fs.setMode) unwrap(await fs.setMode(target, options.mode, BACKGROUND_CONTEXT));
      }
    },
  };
}

export function writeLockOwner(
  lock: string,
  host: Pick<GitHostCapabilities, 'fs' | 'path' | 'hostProcess'>,
): Promise<void> {
  const fs = createGitFs(host.fs, host.hostProcess);
  return fs.writeFile(
    host.path.join(lock, 'owner.json'),
    JSON.stringify({ pid: host.hostProcess.pid, createdAt: new Date().toISOString() }),
    { mode: 0o600 },
  );
}

export function isHostGrantExpired(error: unknown): error is GitExecError & { readonly _tag: 'HostGrantExpired' } {
  return typeof error === 'object' && error !== null && '_tag' in error && error._tag === 'HostGrantExpired';
}

export function executeGit(
  host: Pick<GitHostCapabilities, 'hostRuntime'>,
  args: readonly string[],
  options: { cwd: string; env: Environment; timeout: number; signal?: AbortSignal; maxBuffer: number },
  done: (error: GitExecError | null, stdout: string, stderr: string) => void,
): void {
  const spawnExtended = host.hostRuntime.spawnExtendedProcess;
  if (!spawnExtended) {
    done(Object.assign(new Error('Host runtime cannot spawn git subprocesses.'), { code: 'ENOTSUP' }), '', '');
    return;
  }

  let child: ReturnType<typeof spawnExtended>;
  try {
    // Do not forward signal to spawnExtendedProcess: Node's signal option calls back before close.
    // Kill directly so cancellation waits for the process and its pipes before a transaction releases its lock.
    child = spawnExtended('git', args, {
      cwd: options.cwd,
      env: { ...options.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const failure: GitExecError = error instanceof Error ? error : new Error(String(error));
    done(failure, '', '');
    return;
  }

  const stdoutDecoder = new TextDecoder('utf-8');
  const stderrDecoder = new TextDecoder('utf-8');
  let stdout = '';
  let stderr = '';
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let overflow = false;
  let timedOut = false;
  let settled = false;

  const cleanup = () => {
    if (timer !== undefined) clearTimeout(timer);
    if (abortListener && options.signal) options.signal.removeEventListener('abort', abortListener);
  };

  const finish = (error: GitExecError | null) => {
    if (settled) return;
    settled = true;
    cleanup();
    stdout += stdoutDecoder.decode();
    stderr += stderrDecoder.decode();
    done(error, stdout, stderr);
  };

  const killChild = () => {
    try {
      child.kill('SIGKILL');
    } catch (error) {
      if (isHostGrantExpired(error)) {
        finish(error);
        return;
      }
      throw error;
    }
  };

  const appendChunk = (
    chunk: Uint8Array,
    currentBytes: number,
    decoder: TextDecoder,
    assign: (text: string, nextBytes: number) => void,
  ) => {
    if (overflow) return;
    const nextBytes = currentBytes + chunk.byteLength;
    if (nextBytes > options.maxBuffer) {
      const remaining = Math.max(0, options.maxBuffer - currentBytes);
      if (remaining > 0) assign(decoder.decode(chunk.subarray(0, remaining), { stream: true }), options.maxBuffer);
      else assign('', nextBytes);
      overflow = true;
      killChild();
      return;
    }
    assign(decoder.decode(chunk, { stream: true }), nextBytes);
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortListener: (() => void) | undefined;

  try {
    child.stdout?.on('data', (chunk) => {
      appendChunk(chunk, stdoutBytes, stdoutDecoder, (text, nextBytes) => {
        stdout += text;
        stdoutBytes = nextBytes;
      });
    });

    child.stderr?.on('data', (chunk) => {
      appendChunk(chunk, stderrBytes, stderrDecoder, (text, nextBytes) => {
        stderr += text;
        stderrBytes = nextBytes;
      });
    });

    if (options.timeout > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, options.timeout);
    }

    if (options.signal) {
      abortListener = () => {
        killChild();
      };
      options.signal.addEventListener('abort', abortListener, { once: true });
      if (options.signal.aborted) abortListener();
    }

    child.once('error', (error) => {
      finish(error as GitExecError);
    });

    child.once('close', (code, signalCode) => {
      if (overflow) {
        finish(
          Object.assign(new Error('git maxBuffer length exceeded'), {
            code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
            killed: true,
            signal: signalCode,
          }),
        );
        return;
      }
      if (timedOut) {
        finish(
          Object.assign(new Error('git timed out'), {
            code: code ?? undefined,
            killed: true,
            signal: signalCode ?? 'SIGKILL',
          }),
        );
        return;
      }
      if (code !== 0 || signalCode !== null) {
        finish(
          Object.assign(new Error(`git exited with code ${String(code)}`), {
            code: code ?? undefined,
            killed: signalCode !== null,
            signal: signalCode,
          }),
        );
        return;
      }
      finish(null);
    });
  } catch (error) {
    if (isHostGrantExpired(error)) {
      finish(error);
      return;
    }
    throw error;
  }
}

export function spawnRift(
  host: Pick<GitHostCapabilities, 'hostRuntime'>,
  args: readonly string[],
  cwd: string,
  env: Environment,
  timeout: number,
) {
  const spawnExtended = host.hostRuntime.spawnExtendedProcess;
  if (!spawnExtended) {
    throw Object.assign(new Error('Host runtime cannot spawn rift subprocesses.'), { code: 'ENOTSUP' });
  }
  const child = spawnExtended('rift', args, {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (timeout > 0) {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, timeout);
    const clear = () => clearTimeout(timer);
    child.once('exit', clear);
    child.once('close', clear);
    child.once('error', clear);
  }
  return child;
}
