import type { FileSystem, PoGuardedFiles, Shell } from '@agimon-ai/po-core/platform';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import type { FileEditStorage } from '../../types/fileEditStorage';
import type { GitStatusPort } from '../../types/gitStatus';
import { FileSystemEditPaths } from '../fileSystemEditPaths';
import { createFileSystemPresenceFiles } from '../fileSystemPresenceFiles';
import { readSessionFilesFrom } from '../fileSystemSessionFiles';
import { FileSystemSnapshotStore } from '../fileSystemSnapshotStore';
import { FileSystemTimelineStore } from '../fileSystemTimelineStore';
import { FileSystemTreeManifestAdapter } from '../fileSystemTreeManifest';
import { FileSystemWorkingFiles } from '../fileSystemWorkingFiles';
import { readableRootsFor } from './readableRoots';

export interface FileEditStorageCapabilities {
  readonly shell?: Shell;
  readonly guardedFiles?: PoGuardedFiles;
}

/**
 * The storage a session's file history uses where the host gives it a file
 * system and nothing else: a Durable Object's.
 *
 * Replaces `index.ts` in the edge build and exports the same name. Everything
 * is read and written through the injected file system, and the session's
 * environment and home directory come from what the host admitted for it.
 */

/**
 * A session's file system holds no git repository, so git can vouch for no
 * path. Saying so is the real answer for such a tree, not a stand-in: the
 * tracker then keeps recording every path it saw change.
 */
const noRepositoryGit: GitStatusPort = { unchanged: async () => new Set(), dirty: async () => undefined };

export function createFileEditStorage(
  path: Path.Path,
  fileSystem?: FileSystem,
  scope?: Pick<PoServerScopeService, 'resolve'>,
  _capabilities?: FileEditStorageCapabilities,
): FileEditStorage {
  if (fileSystem === undefined) throw new Error('File-edit storage on the edge requires the session file system.');
  const files = fileSystem;
  return {
    path,
    paths: (environment = {}) => new FileSystemEditPaths(path, files, environment),
    timeline: (warn) => new FileSystemTimelineStore(files, warn),
    snapshots: () => new FileSystemSnapshotStore(path, files),
    manifests: () => new FileSystemTreeManifestAdapter(files),
    git: () => noRepositoryGit,
    workingFiles: () => new FileSystemWorkingFiles(path, files),
    presenceFiles: () => createFileSystemPresenceFiles(files),
    sessionFiles: (timelinePath, cwd, invocation) => readSessionFilesFrom(path, files, timelinePath, cwd, invocation),
    readableRoots: readableRootsFor(path, scope),
    // A session is released when idle and rebuilt on the next connection, so nothing here may clear or sweep its history.
    clearOnClose: false,
  };
}
