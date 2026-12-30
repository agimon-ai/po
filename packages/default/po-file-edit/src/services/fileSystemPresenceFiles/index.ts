import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';

import type { PresenceFiles } from '../../types/presenceFiles';

export function createFileSystemPresenceFiles(files: FileSystem): PresenceFiles {
  return {
    async isFile(filePath) {
      const real = await files.canonicalPath(filePath, BACKGROUND_CONTEXT);
      if (!real.ok) return false;
      const info = await files.fileInfo(real.value, BACKGROUND_CONTEXT);
      return info.ok && info.value.kind === 'file';
    },
    async realpath(filePath) {
      const result = await files.canonicalPath(filePath, BACKGROUND_CONTEXT);
      return result.ok ? result.value : undefined;
    },
    async read(filePath) {
      const result = await files.readBinaryFile(filePath, BACKGROUND_CONTEXT);
      return result.ok ? result.value : undefined;
    },
  };
}
