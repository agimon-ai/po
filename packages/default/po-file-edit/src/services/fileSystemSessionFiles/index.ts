import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { Path } from 'effect';

import type { FilesItemView } from '../../types/webFiles';
import { sessionFileRows } from '../sessionFileRows';

export async function readSessionFilesFrom(
  path: Path.Path,
  files: FileSystem,
  timelinePath: string,
  cwd: string,
  invocation?: PoInvocation['Service'],
): Promise<FilesItemView[]> {
  const result = await files.readTextFile(timelinePath, BACKGROUND_CONTEXT);
  if (!result.ok) return [];
  return sessionFileRows({
    path,
    invocation,
    content: result.value,
    cwd,
    async exists(filePath) {
      const real = await files.canonicalPath(filePath, BACKGROUND_CONTEXT);
      if (!real.ok) return false;
      const info = await files.fileInfo(real.value, BACKGROUND_CONTEXT);
      return info.ok && info.value.kind === 'file';
    },
    readIgnoreFile: async () => getOrThrow(await files.readTextFile(path.join(cwd, '.poignore'), BACKGROUND_CONTEXT)),
  });
}
