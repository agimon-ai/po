import type { DesignCheckFileSystem } from '../designCheck/type';
import type { StyleSystemPath } from '../stylePath';
import type { DesignOperationFiles } from './type';

export interface AtomicDesignOperationFs extends DesignCheckFileSystem {
  mkdir(directoryPath: string, options?: { recursive?: boolean }): Promise<unknown>;
  writeFile(filePath: string, content: string, options: { encoding: 'utf8'; flag: 'wx' }): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(filePath: string, options?: { force?: boolean }): Promise<void>;
}

/** Builds atomic file operations over an injected filesystem and path implementation. */
export function createAtomicDesignOperationFiles(
  fs: AtomicDesignOperationFs,
  hostPath: Pick<StyleSystemPath, 'dirname'>,
): DesignOperationFiles {
  return {
    realpath: (filePath) => fs.realpath(filePath),
    lstat: (filePath) => fs.lstat(filePath),
    readdir: (filePath, options) => fs.readdir(filePath, options),
    readFile: ((filePath: string, encoding?: 'utf8') =>
      encoding === undefined
        ? fs.readFile(filePath)
        : fs.readFile(filePath, encoding)) as DesignCheckFileSystem['readFile'],
    async writeFile(filePath, content) {
      await fs.mkdir(hostPath.dirname(filePath), { recursive: true });
      const temporary = `${filePath}.${crypto.randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, content, { encoding: 'utf8', flag: 'wx' });
        await fs.rename(temporary, filePath);
      } finally {
        await fs.rm(temporary, { force: true });
      }
    },
  };
}
