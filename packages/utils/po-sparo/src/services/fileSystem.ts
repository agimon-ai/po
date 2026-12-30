/** Portable capabilities. Exclusive createDir must fail if the directory already exists. */
export interface SparoFileSystem {
  absolutePath(path: string, signal: AbortSignal): Promise<string>;
  joinPath(parts: string[], signal: AbortSignal): Promise<string>;
  readTextFile(path: string, signal: AbortSignal): Promise<string>;
  writeFile(path: string, content: string, signal: AbortSignal): Promise<void>;
  exists(path: string, signal: AbortSignal): Promise<boolean>;
  createDir(path: string, recursive: boolean, signal: AbortSignal): Promise<void>;
  remove(path: string, signal: AbortSignal): Promise<void>;
}

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && (('code' in error && error.code === code) || hasCode(error.cause, code));
}

/** A per-operation binding. Cleanup uses a fresh signal, never an already-aborted operation. */
export class ScopedFileSystem {
  constructor(
    private readonly fs: SparoFileSystem,
    private readonly signal: AbortSignal,
  ) {}
  absolute(path: string): Promise<string> {
    return this.fs.absolutePath(path, this.signal);
  }
  join(...parts: string[]): Promise<string> {
    return this.fs.joinPath(parts, this.signal);
  }
  read(path: string): Promise<string> {
    return this.fs.readTextFile(path, this.signal);
  }
  write(path: string, content: string, cleanup = false): Promise<void> {
    return this.fs.writeFile(path, content, cleanup ? new AbortController().signal : this.signal);
  }
  exists(path: string): Promise<boolean> {
    return this.fs.exists(path, this.signal);
  }
  createDir(path: string, recursive: boolean): Promise<void> {
    return this.fs.createDir(path, recursive, this.signal);
  }
  remove(path: string): Promise<void> {
    return this.fs.remove(path, new AbortController().signal);
  }
}

type FsResult<T> = { ok: true; value: T } | { ok: false; error: Error };

/** Structural subset of po/fs (pi-durable FileSystem), not Node fs. Context is supplied by the host. */
export interface PoFileSystem<Context> {
  absolutePath(path: string, context: Context): Promise<FsResult<string>>;
  joinPath(parts: string[], context: Context): Promise<FsResult<string>>;
  readTextFile(path: string, context: Context): Promise<FsResult<string>>;
  writeFile(path: string, content: string | Uint8Array, context: Context): Promise<FsResult<void>>;
  exists(path: string, context: Context): Promise<FsResult<boolean>>;
  createDir(path: string, options: { recursive?: boolean } | undefined, context: Context): Promise<FsResult<void>>;
  remove(
    path: string,
    options: { recursive?: boolean; force?: boolean } | undefined,
    context: Context,
  ): Promise<FsResult<void>>;
}

function unwrap<T>(result: FsResult<T>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

/** The host must put the given signal into its context, including fresh cleanup contexts. */
export function createPoFsAdapter<Context>(
  fs: PoFileSystem<Context>,
  context: (signal: AbortSignal) => Context,
): SparoFileSystem {
  return {
    absolutePath: async (path, signal) => unwrap(await fs.absolutePath(path, context(signal))),
    joinPath: async (parts, signal) => unwrap(await fs.joinPath(parts, context(signal))),
    readTextFile: async (path, signal) => unwrap(await fs.readTextFile(path, context(signal))),
    writeFile: async (path, content, signal) => unwrap(await fs.writeFile(path, content, context(signal))),
    exists: async (path, signal) => unwrap(await fs.exists(path, context(signal))),
    // Pass false explicitly: PoFs defaults recursive to true, unlike Node mkdir.
    createDir: async (path, recursive, signal) => unwrap(await fs.createDir(path, { recursive }, context(signal))),
    remove: async (path, signal) => unwrap(await fs.remove(path, { recursive: true, force: true }, context(signal))),
  };
}
