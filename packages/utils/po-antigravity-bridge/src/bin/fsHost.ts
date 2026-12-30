import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { BridgeFileSystem } from '../../fs.js';

/** Node composition root for synchronous bridge config, home, and catalog filesystem access. */
export function createNodeBridgeFileSystem(): BridgeFileSystem {
  return {
    existsSync: (path) => existsSync(path),
    lstatSync: (path) => lstatSync(path, { throwIfNoEntry: false }),
    readFileSync: ((path: string, encoding?: 'utf8' | 'utf-8') =>
      encoding ? readFileSync(path, encoding) : readFileSync(path)) as BridgeFileSystem['readFileSync'],
    writeFileSync: (path, data, options) => writeFileSync(path, data, options),
    mkdirSync: (path, options) => {
      mkdirSync(path, options);
    },
    chmodSync: (path, mode) => chmodSync(path, mode),
    renameSync: (oldPath, newPath) => renameSync(oldPath, newPath),
    rmSync: (path, options) => rmSync(path, options),
    join: (...paths) => join(...paths),
    homedir: () => homedir(),
  };
}
