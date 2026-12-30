import type { Path } from 'effect';

import { defineServiceContract } from '../../schemas/serverScope';

export { readAccessibleFile } from './accessibleFile';

export const PO_FILE_ACCESS_SERVICE = 'po/file-access';

/**
 * The folders a person may open from any paired client: the session's own, its workspace and temp
 * folder, and those an extension created and registered. Reads only; nothing here grants writes.
 */
export interface PoFileAccess {
  /** Opens `directory` and everything under it for reading; the returned function closes it again. */
  register(directory: string): () => void;
  /** The directories open now, each once, in registration order. */
  roots(): readonly string[];
}

export const PO_FILE_ACCESS_CONTRACT = defineServiceContract<PoFileAccess>()(PO_FILE_ACCESS_SERVICE, {
  scope: 'session',
  description: 'Read and write files within the access a session is granted.',
});

export function createFileAccess(path: Pick<Path.Path, 'resolve' | 'isAbsolute'>): PoFileAccess {
  const entries: string[] = [];
  return {
    register(directory) {
      if (directory.includes('\0') || !path.isAbsolute(directory))
        throw new Error('File access opens absolute folders only.');
      const entry = path.resolve(directory);
      entries.push(entry);
      let open = true;
      return () => {
        if (!open) return;
        open = false;
        entries.splice(entries.indexOf(entry), 1);
      };
    },
    roots: () => [...new Set(entries)],
  };
}
