import { lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';

import type { PoSessionDirectoryDriver } from '@agimon-ai/po-contract';

/** Rethrows anything but the expected errno, wrapping values that are not Error instances. */
function unless(code: string, error: unknown): void {
  if (!(error instanceof Error)) throw new Error(String(error), { cause: error });
  if (!('code' in error && error.code === code)) throw error;
}

/** Validate every Po-owned ancestor. OS temp itself may be shared. */
async function checkedSessionDirectory(
  temporaryDirectory: string,
  directory: string,
  create: boolean,
): Promise<string> {
  const base = await realpath(temporaryDirectory);
  const relative = path.relative(temporaryDirectory, directory);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Unsafe session temp root.');
  let current = base;
  const uid = userInfo().uid;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    if (create) {
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (error) {
        unless('EEXIST', error);
      }
    }
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid || (info.mode & 0o077) !== 0)
      throw new Error('Unsafe session temporary directory.');
    if ((await realpath(current)) !== current) throw new Error('Session temporary directory changed during access.');
  }
  return current;
}

/** UID-owned, mode 0700, symlink-free session folders on this POSIX host. */
export const nodeSessionDirectories: PoSessionDirectoryDriver = {
  prepare: (temporaryDirectory, directory) => checkedSessionDirectory(temporaryDirectory, directory, true),
  async remove(temporaryDirectory, directory) {
    try {
      const checked = await checkedSessionDirectory(temporaryDirectory, directory, false);
      await rm(checked, { recursive: true, force: true });
    } catch (error) {
      unless('ENOENT', error);
    }
  },
  // Persistent output roots may contain symlinks as files, but the owned root and parent must not redirect removal.
  async removeOutput(directory, requireCanonical) {
    try {
      const parent = path.dirname(directory);
      for (const target of [parent, directory]) {
        const info = await lstat(target);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe session output cleanup target.');
      }
      const realParent = await realpath(parent);
      const realDirectory = await realpath(directory);
      if (
        (requireCanonical && realParent !== parent) ||
        realDirectory !== path.join(realParent, path.basename(directory))
      )
        throw new Error('Session output cleanup target changed during access.');
      await rm(realDirectory, { recursive: true, force: true });
    } catch (error) {
      unless('ENOENT', error);
    }
  },
};
