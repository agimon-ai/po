import {
  err,
  FileError,
  ok,
  type FileErrorCode,
  type FileInfo,
  type FileSystem,
  type Result,
} from '@agimon-ai/po-agent/env';

export interface MemoryFileSystemOptions {
  /** Absolute directories that exist before the test starts. Nothing here exists on the host disk. */
  readonly directories?: readonly string[];
  /** Absolute path to the absolute path it resolves to, as a symbolic link would. */
  readonly links?: Readonly<Record<string, string>>;
}

export interface MemoryFileSystem {
  readonly fileSystem: FileSystem;
  /** Absolute path to text content, live: what the stores wrote. */
  readonly files: Map<string, string>;
  readonly directories: Set<string>;
  /** Calls made to the file system, by method name and path. */
  readonly calls: string[];
  /** Makes every later call of `method` whose path matches fail with `code`, until the returned function runs. */
  failOn(method: keyof FileSystem, code: FileErrorCode, match?: RegExp): () => void;
}

const name = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
const parent = (path: string): string => path.slice(0, path.lastIndexOf('/')) || '/';

/** The write, rename and lookup calls the session MCP stores make, over files that live only here. */
export function memoryFileSystem(options: MemoryFileSystemOptions = {}): MemoryFileSystem {
  const files = new Map<string, string>();
  const directories = new Set<string>(['/']);
  const calls: string[] = [];
  const failures: { method: string; code: FileErrorCode; match: RegExp }[] = [];
  const addDirectory = (path: string): void => {
    for (let at = path; at !== '/' && at !== ''; at = parent(at)) directories.add(at);
  };
  for (const directory of options.directories ?? []) addDirectory(directory);
  const fail = <T>(code: FileErrorCode, at: string): Result<T, FileError> =>
    err(new FileError({ code, message: code, path: at }));
  const injected = <T>(method: string, at: string): Result<T, FileError> | undefined => {
    calls.push(`${method} ${at}`);
    const failure = failures.find((entry) => entry.method === method && entry.match.test(at));
    return failure ? fail<T>(failure.code, at) : undefined;
  };
  const infoOf = (path: string): FileInfo | undefined =>
    directories.has(path)
      ? { name: name(path), path, kind: 'directory', size: 0, mtimeMs: 0 }
      : files.has(path)
        ? { name: name(path), path, kind: 'file', size: files.get(path)!.length, mtimeMs: 1 }
        : undefined;
  const resolved = (path: string): string => options.links?.[path] ?? path;

  const fileSystem = {
    id: 'memory',
    cwd: '/',
    async readTextFile(path: string) {
      const refused = injected<string>('readTextFile', path);
      if (refused) return refused;
      if (directories.has(path)) return fail<string>('is_directory', path);
      const text = files.get(path);
      return text === undefined ? fail<string>('not_found', path) : ok<string, FileError>(text);
    },
    async writeFile(path: string, content: string | Uint8Array) {
      const refused = injected<void>('writeFile', path);
      if (refused) return refused;
      if (!directories.has(parent(path))) return fail<void>('not_found', parent(path));
      files.set(path, typeof content === 'string' ? content : new TextDecoder().decode(content));
      return ok<void, FileError>(undefined);
    },
    async flushFile(path: string) {
      const refused = injected<void>('flushFile', path);
      if (refused) return refused;
      return files.has(path) ? ok<void, FileError>(undefined) : fail<void>('not_found', path);
    },
    async flushDir(path: string) {
      const refused = injected<void>('flushDir', path);
      if (refused) return refused;
      if (directories.has(path)) return ok<void, FileError>(undefined);
      return files.has(path) ? fail<void>('not_directory', path) : fail<void>('not_found', path);
    },
    async renameFile(source: string, destination: string) {
      const refused = injected<void>('renameFile', `${source} -> ${destination}`);
      if (refused) return refused;
      const text = files.get(source);
      if (text === undefined) return fail<void>('not_found', source);
      files.delete(source);
      files.set(destination, text);
      return ok<void, FileError>(undefined);
    },
    async remove(path: string, removal?: { recursive?: boolean; force?: boolean }) {
      const refused = injected<void>('remove', path);
      if (refused) return refused;
      const existed = files.delete(path) || directories.delete(path);
      return existed || removal?.force ? ok<void, FileError>(undefined) : fail<void>('not_found', path);
    },
    async createDir(path: string) {
      const refused = injected<void>('createDir', path);
      if (refused) return refused;
      addDirectory(path);
      return ok<void, FileError>(undefined);
    },
    async exists(path: string) {
      const refused = injected<boolean>('exists', path);
      if (refused) return refused;
      return ok<boolean, FileError>(infoOf(resolved(path)) !== undefined);
    },
    async fileInfo(path: string) {
      const refused = injected<FileInfo>('fileInfo', path);
      if (refused) return refused;
      const info = infoOf(resolved(path));
      return info ? ok<FileInfo, FileError>(info) : fail<FileInfo>('not_found', path);
    },
    async canonicalPath(path: string) {
      const refused = injected<string>('canonicalPath', path);
      if (refused) return refused;
      const target = resolved(path);
      return infoOf(target) ? ok<string, FileError>(target) : fail<string>('not_found', path);
    },
  };

  return {
    fileSystem: fileSystem as unknown as FileSystem,
    files,
    directories,
    calls,
    failOn(method, code, match = /./u) {
      const entry = { method: String(method), code, match };
      failures.push(entry);
      return () => {
        failures.splice(failures.indexOf(entry), 1);
      };
    },
  };
}
