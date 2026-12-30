import type { FileSystem } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { getOrThrow, readTextIfExists } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { SessionMcpDirectories, SessionMcpFiles } from './type';

const FILE_MODE = 0o600;

/** The session MCP files inside the host's own file system, such as a Durable Object's. */
export function fileSystemSessionMcpFiles(
  path: Path.Path,
  files: FileSystem,
  setMode?: (file: string, mode: number) => Promise<void>,
): SessionMcpFiles {
  const applyMode =
    setMode ??
    (files.setMode
      ? async (file: string, mode: number) => {
          getOrThrow(await files.setMode!(file, mode, BACKGROUND_CONTEXT));
        }
      : undefined);
  return {
    async read(file) {
      const text = await readTextIfExists(files, file, BACKGROUND_CONTEXT);
      if (text !== undefined && !setMode && files.setMode) {
        getOrThrow(await files.setMode(file, FILE_MODE, BACKGROUND_CONTEXT));
      }
      return text;
    },
    async replace(file, text) {
      getOrThrow(await files.createDir(path.dirname(file), { recursive: true }, BACKGROUND_CONTEXT));
      const temporary = `${file}.${crypto.randomUUID()}.tmp`;
      try {
        // Created empty and restricted before the content arrives, so it is never readable by others. The edge has no modes.
        getOrThrow(await files.writeFile(temporary, '', BACKGROUND_CONTEXT));
        if (applyMode) await applyMode(temporary, FILE_MODE);
        getOrThrow(await files.writeFile(temporary, text, BACKGROUND_CONTEXT));
        getOrThrow(await files.flushFile(temporary, BACKGROUND_CONTEXT));
        getOrThrow(await files.renameFile(temporary, file, BACKGROUND_CONTEXT));
      } finally {
        // The temporary file never grants access; a failed removal leaves it unloaded.
        await files.remove(temporary, { force: true }, BACKGROUND_CONTEXT);
      }
    },
  };
}

export function fileSystemSessionMcpDirectories(files: FileSystem): SessionMcpDirectories {
  return {
    async resolve(directory) {
      const resolved = await files.canonicalPath(directory, BACKGROUND_CONTEXT);
      if (!resolved.ok && resolved.error.code === 'not_found') return undefined;
      return getOrThrow(resolved);
    },
    async isDirectory(directory) {
      return getOrThrow(await files.fileInfo(directory, BACKGROUND_CONTEXT)).kind === 'directory';
    },
    async exists(directory) {
      const reached = await files.exists(directory, BACKGROUND_CONTEXT);
      return reached.ok && reached.value;
    },
  };
}
