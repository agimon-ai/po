import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { emitWarning } from 'node:process';
import { Readable } from 'node:stream';

import type { PoArtifactFileHandle, PoArtifactFilesDriver } from '@agimon-ai/po-contract';

// Darwin O_NOFOLLOW_ANY checks every component atomically. Do not combine it with O_NOFOLLOW.
const DARWIN_NOFOLLOW_ANY = 0x20000000;
// Linux O_PATH permits walking search-only directories without opening them for reading.
const LINUX_O_PATH = 0x200000;

function wrapReadHandle(handle: fs.FileHandle): PoArtifactFileHandle {
  return {
    stat: () => handle.stat(),
    read: (buffer, offset, length, position) => handle.read(buffer, offset, length, position),
    toWebStream: (start, end) => Readable.toWeb(handle.createReadStream({ start, end })) as ReadableStream<Uint8Array>,
    close: () => handle.close(),
  };
}

/** Local-disk guarded artifact filesystem driver for Node hosts. */
export const nodeArtifactFiles: PoArtifactFilesDriver = {
  get platform(): string {
    return process.platform;
  },

  lstat: (target) => fs.lstat(target),
  realpath: (target) => fs.realpath(target),
  readlink: (target) => fs.readlink(target),

  async mkdir(target, options) {
    await fs.mkdir(target, options);
  },

  readdir: (target) => fs.readdir(target, { withFileTypes: true }),
  unlink: (target) => fs.unlink(target),
  rmdir: (target) => fs.rmdir(target),
  rename: (source, destination) => fs.rename(source, destination),
  link: (source, destination) => fs.link(source, destination),

  async openContainedRead(root, segments) {
    if (process.platform === 'darwin') {
      const handle = await fs.open(
        path.join(root, ...segments),
        constants.O_RDONLY | constants.O_NONBLOCK | DARWIN_NOFOLLOW_ANY,
      );
      return wrapReadHandle(handle);
    }
    if (process.platform !== 'linux') {
      const error = new Error('Secure artifact reads require macOS or Linux.') as NodeJS.ErrnoException;
      error.code = 'ENOTSUP';
      throw error;
    }
    const flags = LINUX_O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    let directory = await fs.open(path.dirname(root), flags);
    try {
      for (const segment of [path.basename(root), ...segments.slice(0, -1)].filter(Boolean)) {
        const child = await fs.open(`/proc/self/fd/${directory.fd}/${segment}`, flags);
        await directory.close();
        directory = child;
      }
      const handle = await fs.open(
        `/proc/self/fd/${directory.fd}/${segments.at(-1)!}`,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      return wrapReadHandle(handle);
    } finally {
      await directory.close();
    }
  },

  openExclusiveWrite(filePath, mode) {
    const flags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (process.platform === 'darwin' ? DARWIN_NOFOLLOW_ANY : 0);
    return fs.open(filePath, flags, mode);
  },

  emitWarning(message, code) {
    emitWarning(message, { code });
  },
};
