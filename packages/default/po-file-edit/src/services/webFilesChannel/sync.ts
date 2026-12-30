import type { PoHubChannel } from '@agimon-ai/po-core/hubChannel';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { Path } from 'effect';

import type { FilesItemView } from '../../types/webFiles';
import { FileEditPaths } from '../fileEditPaths/sync';
import { createFilesChannel as createChannel } from '../filesChannel';
import { readSessionFilesFrom } from '../fileSystemSessionFiles';

/** Reads one session's timeline from the injected file system and presents it as the rows the dock lists. */
export async function readSessionFiles(
  path: Path.Path,
  files: FileSystem,
  timelinePath: string,
  cwd: string,
  invocation?: PoInvocation['Service'],
): Promise<FilesItemView[]> {
  return readSessionFilesFrom(path, files, timelinePath, cwd, invocation);
}

/** The files data channel over the injected file system. */
export function createFilesChannel(path: Path.Path, files: FileSystem): PoHubChannel {
  return createChannel({
    paths: (environment) => new FileEditPaths(path, files, environment),
    sessionFiles: (timelinePath, cwd, invocation) => readSessionFiles(path, files, timelinePath, cwd, invocation),
  });
}
