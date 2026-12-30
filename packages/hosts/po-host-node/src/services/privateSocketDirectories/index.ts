import fs from 'node:fs/promises';

import type { PoPrivateSocketDirectories } from '@agimon-ai/po-contract';

const OWNER_ONLY_DIR = 0o700;

/** Owner-only short temporary directories for Unix domain sockets, verified before removal. */
export const nodePrivateSocketDirectories: PoPrivateSocketDirectories = {
  async create(prefix: string): Promise<string> {
    const created = await fs.mkdtemp(prefix);
    await fs.chmod(created, OWNER_ONLY_DIR);
    return fs.realpath(created);
  },

  async verifyOwned(dir: string): Promise<boolean> {
    try {
      const stats = await fs.lstat(dir);
      if (!stats.isDirectory() || stats.isSymbolicLink()) return false;
      if (process.getuid !== undefined && stats.uid !== process.getuid()) return false;
      if ((stats.mode & 0o077) !== 0) return false;
      return (await fs.realpath(dir)) === dir;
    } catch {
      return false;
    }
  },

  async remove(dir: string): Promise<void> {
    if (!(await this.verifyOwned(dir)))
      throw new Error(`Refusing to remove ${dir}: it is not an owned socket directory.`);
    await fs.rm(dir, { recursive: true, force: true });
  },
};
