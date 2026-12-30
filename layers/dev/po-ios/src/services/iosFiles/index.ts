import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';

import type { IosFiles } from './type';

export function createIosFiles(fs: FileSystem): IosFiles {
  return {
    exists: async (path) => getOrThrow(await fs.exists(path, BACKGROUND_CONTEXT)),
    readText: async (path) => getOrThrow(await fs.readTextFile(path, BACKGROUND_CONTEXT)),
    readBinary: async (path) => getOrThrow(await fs.readBinaryFile(path, BACKGROUND_CONTEXT)),
    writeText: async (path, text) => getOrThrow(await fs.writeFile(path, text, BACKGROUND_CONTEXT)),
    createDir: async (path) => getOrThrow(await fs.createDir(path, { recursive: true }, BACKGROUND_CONTEXT)),
    listDir: async (path) => getOrThrow(await fs.listDir(path, BACKGROUND_CONTEXT)),
    fileInfo: async (path) => getOrThrow(await fs.fileInfo(path, BACKGROUND_CONTEXT)),
    remove: async (path) => getOrThrow(await fs.remove(path, { force: true }, BACKGROUND_CONTEXT)),
  };
}
