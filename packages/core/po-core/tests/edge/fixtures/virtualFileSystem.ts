import {
  err,
  FileError,
  ok,
  type FileErrorCode,
  type FileInfo,
  type FileSystem,
  type Result,
} from '@agimon-ai/po-agent/env';

const encoder = new TextEncoder();

export interface VirtualFileSystemOptions {
  /** Absolute path to text content. Nothing here exists on the host disk. */
  readonly files: Readonly<Record<string, string>>;
  /** Absolute path to the absolute path it resolves to, as a symbolic link would. */
  readonly links?: Readonly<Record<string, string>>;
  /** Reported size instead of the content's own, so a limit can be tested without allocating the bytes. */
  readonly sizes?: Readonly<Record<string, number>>;
  /** Runs when a read starts, so a test can change or cancel the file while it is being read. */
  readonly onRead?: (path: string) => void;
  /** Answers every read with one byte fewer than asked, as a file that shrank would. */
  readonly shortRead?: boolean;
  /** Makes an opened file fail to report its own metadata. */
  readonly failInfo?: boolean;
}

export interface VirtualFileSystem {
  readonly fileSystem: FileSystem;
  /** Moves a file's modification time on, as a write would. */
  touch(path: string): void;
  /** Deletes a file, as another writer could while it is being read. */
  remove(path: string): void;
  /** Calls made to the file system, by method name. */
  readonly calls: string[];
}

function fail<T>(code: FileErrorCode, at: string): Result<T, FileError> {
  return err(new FileError({ code, message: code, path: at }));
}

/** The three calls the session file reader makes, over files that exist only here. */
export function virtualFileSystem(options: VirtualFileSystemOptions): VirtualFileSystem {
  const contents = new Map(Object.entries(options.files).map(([path, text]) => [path, encoder.encode(text)]));
  const mtimes = new Map([...contents.keys()].map((path) => [path, 1_000]));
  const directories = new Set<string>(['/']);
  for (const file of [...contents.keys(), ...Object.keys(options.links ?? {})]) {
    for (let at = file.slice(0, file.lastIndexOf('/')); at !== ''; at = at.slice(0, at.lastIndexOf('/')))
      directories.add(at);
  }
  const calls: string[] = [];
  const resolved = (path: string): string => options.links?.[path] ?? path;
  const infoOf = (path: string): FileInfo | undefined => {
    if (directories.has(path))
      return { name: path.slice(path.lastIndexOf('/') + 1), path, kind: 'directory', size: 0, mtimeMs: 0 };
    const bytes = contents.get(path);
    if (bytes === undefined) return undefined;
    return {
      name: path.slice(path.lastIndexOf('/') + 1),
      path,
      kind: 'file',
      size: options.sizes?.[path] ?? bytes.byteLength,
      mtimeMs: mtimes.get(path) ?? 0,
    };
  };
  const cancelled = <T>(signal: AbortSignal | undefined, at: string): Result<T, FileError> | undefined =>
    signal?.aborted ? fail('aborted', at) : undefined;

  const fileSystem = {
    async canonicalPath(input: string, context: { abortSignal?: AbortSignal }) {
      calls.push('canonicalPath');
      const stopped = cancelled<string>(context.abortSignal, input);
      if (stopped) return stopped;
      const target = resolved(input);
      return infoOf(target) ? ok(target) : fail<string>('not_found', input);
    },
    async fileInfo(input: string, context: { abortSignal?: AbortSignal }) {
      calls.push('fileInfo');
      const stopped = cancelled<FileInfo>(context.abortSignal, input);
      if (stopped) return stopped;
      const info = infoOf(resolved(input));
      return info ? ok(info) : fail<FileInfo>('not_found', input);
    },
    async openBinaryReader(input: string, _options: unknown, context: { abortSignal?: AbortSignal }) {
      calls.push('openBinaryReader');
      const stopped = cancelled<never>(context.abortSignal, input);
      if (stopped) return stopped;
      const path = resolved(input);
      const info = infoOf(path);
      if (!info) return fail<never>('not_found', input);
      if (info.kind !== 'file') return fail<never>('is_directory', input);
      const bytes = contents.get(path)!;
      return ok({
        async info() {
          return options.failInfo ? fail<FileInfo>('unknown', path) : ok(info);
        },
        async read(offset: number, length: number, readContext: { abortSignal?: AbortSignal }) {
          calls.push('read');
          options.onRead?.(path);
          const aborted = cancelled<Uint8Array>(readContext.abortSignal, path);
          if (aborted) return aborted;
          const slice = bytes.slice(offset, offset + length);
          return ok(options.shortRead && slice.byteLength > 0 ? slice.slice(0, slice.byteLength - 1) : slice);
        },
        async close() {},
      });
    },
  };

  return {
    fileSystem: fileSystem as unknown as FileSystem,
    touch(path) {
      mtimes.set(path, (mtimes.get(path) ?? 0) + 1);
    },
    remove(path) {
      contents.delete(path);
    },
    calls,
  };
}
