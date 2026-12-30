import path from 'node:path';

import { ArtifactAccessError } from '@agimon-ai/po-artifact/artifactFiles';
import { BACKGROUND_CONTEXT, type FileSystem, type PoConfinedWriteService } from '@agimon-ai/po-core/platform';

class MemoryFsError extends Error {
  constructor(
    readonly code: string,
    target: string,
  ) {
    super(`${code}: ${target}`);
  }
}

export interface MemoryFsOptions {
  /** Writes fail once this many files exist. */
  readonly failAfter?: number;
  /** Renames for which this returns true fail. */
  readonly failRename?: (from: string, to: string) => boolean;
  /** Awaited before each write, so a test can pause a caller mid-save. */
  readonly beforeWrite?: (target: string) => Promise<void>;
}

/** Absolute POSIX paths in memory: files, directories, and symlinks that point at a file. */
export function memoryFs(options: MemoryFsOptions = {}) {
  const files = new Map<string, string | Uint8Array>();
  const dirs = new Set<string>(['/']);
  const links = new Map<string, string>();
  const ok = <T>(value?: T) => ({ ok: true as const, value: value as T });
  const fail = (code: string, target: string) => ({ ok: false as const, error: new MemoryFsError(code, target) });
  const addDirs = (dir: string) => {
    for (let current = dir; !dirs.has(current); current = path.posix.dirname(current)) dirs.add(current);
  };
  const under = (target: string) => (key: string) => key === target || key.startsWith(`${target}/`);
  const move = <T>(map: Map<string, T>, from: string, to: string) => {
    for (const [key, value] of [...map].filter(([key]) => under(from)(key))) {
      map.delete(key);
      map.set(to + key.slice(from.length), value);
    }
  };

  const fs = {
    fileInfo: async (target: string) => {
      if (links.has(target)) return ok({ path: target, kind: 'symlink', size: 0, mtimeMs: 0 });
      if (files.has(target)) return ok({ path: target, kind: 'file', size: files.get(target)!.length, mtimeMs: 0 });
      if (dirs.has(target)) return ok({ path: target, kind: 'directory', size: 0, mtimeMs: 0 });
      return fail('not_found', target);
    },
    canonicalPath: async (target: string) => {
      if (links.has(target)) return ok(links.get(target)!);
      if (files.has(target) || dirs.has(target)) return ok(target);
      return fail('not_found', target);
    },
    exists: async (target: string) => ok(files.has(target) || dirs.has(target) || links.has(target)),
    createDir: async (target: string, flags?: { recursive?: boolean }) => {
      // Like mkdir without -p: exclusive, and the parent must exist.
      if (flags?.recursive === false) {
        if (files.has(target) || dirs.has(target) || links.has(target)) return fail('exists', target);
        if (!dirs.has(path.posix.dirname(target))) return fail('not_found', target);
      }
      addDirs(target);
      return ok();
    },
    writeFile: async (target: string, content: string) => {
      await options.beforeWrite?.(target);
      if (files.size >= (options.failAfter ?? Number.POSITIVE_INFINITY)) return fail('disk_full', target);
      addDirs(path.posix.dirname(target));
      files.set(target, content);
      return ok();
    },
    readTextFile: async (target: string) => {
      const real = links.get(target) ?? target;
      return files.has(real) ? ok(files.get(real)!) : fail('not_found', target);
    },
    listDir: async (target: string) => {
      if (!dirs.has(target)) return fail('not_found', target);
      const children = new Map<string, 'file' | 'directory' | 'symlink'>();
      const add = (key: string, kind: 'file' | 'directory' | 'symlink') => {
        if (key !== target && path.posix.dirname(key) === target) children.set(path.posix.basename(key), kind);
      };
      for (const key of files.keys()) add(key, 'file');
      for (const key of dirs) add(key, 'directory');
      for (const key of links.keys()) add(key, 'symlink');
      return ok([...children].map(([name, kind]) => ({ name, kind })));
    },
    renameFile: async (from: string, to: string) => {
      if (options.failRename?.(from, to)) return fail('busy', from);
      if (!files.has(from) && !dirs.has(from)) return fail('not_found', from);
      move(files, from, to);
      move(links, from, to);
      for (const dir of [...dirs].filter(under(from))) {
        dirs.delete(dir);
        dirs.add(to + dir.slice(from.length));
      }
      return ok();
    },
    remove: async (target: string) => {
      for (const key of [...files.keys()].filter(under(target))) files.delete(key);
      for (const key of [...links.keys()].filter(under(target))) links.delete(key);
      for (const key of [...dirs].filter(under(target))) dirs.delete(key);
      return ok();
    },
  } as unknown as FileSystem;

  const confinedWrite: PoConfinedWriteService = {
    async write(root, relativePath, content) {
      if (!dirs.has(root)) throw new ArtifactAccessError({ message: 'The checkout root does not exist.', status: 404 });
      const target = path.posix.join(root, relativePath);
      if (files.has(target) || dirs.has(target) || links.has(target)) {
        throw new ArtifactAccessError({
          message: 'Artifacts already has a file with this name. Rename one first.',
          status: 409,
        });
      }
      const written = await fs.writeFile(target, content, BACKGROUND_CONTEXT);
      if (!written.ok) throw written.error;
    },
  };

  return {
    fs,
    files,
    confinedWrite,
    mkdir(target: string) {
      addDirs(target);
    },
    /** Seeds a file and its folders without counting against `failAfter`. */
    put(target: string, content: string) {
      addDirs(path.posix.dirname(target));
      files.set(target, content);
    },
    link(target: string, pointsAt: string) {
      addDirs(path.posix.dirname(target));
      links.set(target, pointsAt);
    },
  };
}
