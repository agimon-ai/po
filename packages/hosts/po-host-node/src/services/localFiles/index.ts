import { constants, lstatSync, readFileSync, renameSync } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';

import type { PoLocalFileHandle, PoLocalFileReader, PoLocalWritableFileHandle } from '@agimon-ai/po-contract';

function wrapReadableHandle(handle: FileHandle): PoLocalFileHandle {
  return {
    stat: () => handle.stat(),
    statBigInt: () => handle.stat({ bigint: true }),
    read: (buffer, offset, length, position) => handle.read(buffer, offset, length, position),
    close: () => handle.close(),
  };
}

function wrapWritableHandle(handle: FileHandle): PoLocalWritableFileHandle {
  return {
    stat: () => handle.stat(),
    statBigInt: () => handle.stat({ bigint: true }),
    writeFile: (data) => handle.writeFile(data),
    close: () => handle.close(),
  };
}

/** This host's local disk; a handle's `stat` is the opened descriptor's. */
export const nodeLocalFiles: PoLocalFileReader = {
  realpath: (path) => fs.realpath(path),
  open: async (path) => wrapReadableHandle(await fs.open(path, 'r')),
  openNoFollow: async (path) =>
    wrapReadableHandle(await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)),
  openWriteExclusive: async (path, mode = 0o600) => wrapWritableHandle(await fs.open(path, 'wx', mode)),
  openAppend: async (path) => wrapWritableHandle(await fs.open(path, 'a')),
  lstatBigInt: (path) => fs.lstat(path, { bigint: true }),
  statBigInt: (path) => fs.stat(path, { bigint: true }),
  writeExclusive: (path, content, mode = 0o600) => fs.writeFile(path, content, { flag: 'wx', mode }),
  linkExclusive: (source, destination) => fs.link(source, destination),
  detachOwnedDirectorySync: (storeDirectory, directory, ownerFile, generation) => {
    try {
      const root = lstatSync(storeDirectory);
      if (root.isSymbolicLink() || !root.isDirectory()) throw new Error('Unsafe runner cleanup root');
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return undefined;
      throw error;
    }
    if (generation === undefined) return directory;
    try {
      if (readFileSync(ownerFile, 'utf8') !== generation) return undefined;
      const detached = `${directory}.removing-${generation}`;
      renameSync(directory, detached);
      return detached;
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return undefined;
      throw error;
    }
  },
};
