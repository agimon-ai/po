import type { FileSystem, PoGuardedFiles, Shell } from '@agimon-ai/po-core/platform';
import {
  PO_GUARDED_FILES_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_SHELL_CONTRACT,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import type { FileEditStorage } from '../../types/fileEditStorage';
import { FileEditPaths } from '../fileEditPaths/sync';
import { createFileSystemPresenceFiles } from '../fileSystemPresenceFiles';
import { FileSystemWorkingFiles } from '../fileSystemWorkingFiles';
import { NodeGitStatusAdapter } from '../gitStatus/sync';
import { NodeWorkingFiles } from '../nodeWorkingFiles/sync';
import { sweepSessionState } from '../sessionStateSweep/sync';
import { NodeSnapshotStoreAdapter } from '../snapshotStore/sync';
import { TimelineStore } from '../timelineStore/sync';
import { NodeTreeManifestAdapter } from '../treeManifest/sync';
import { readSessionFiles } from '../webFilesChannel/sync';
import { readableRootsFor } from './readableRoots';

export interface FileEditStorageCapabilities {
  readonly shell?: Shell;
  readonly guardedFiles?: PoGuardedFiles;
}

/**
 * The storage a session's file history uses on a host with injected file
 * system, guarded-file, and shell capabilities, preserving the cross-process
 * lock a subagent child's appends need.
 *
 * The edge build replaces this module with `index.edge.ts`, which omits git
 * status and session-close sweeps.
 */
export function createFileEditStorage(
  path: Path.Path,
  fileSystem: FileSystem,
  scope?: Pick<PoServerScopeService, 'resolve'>,
  capabilities?: FileEditStorageCapabilities,
): FileEditStorage {
  const shell = capabilities?.shell ?? scope?.resolve(PO_SHELL_CONTRACT);
  const guardedFiles =
    capabilities?.guardedFiles ??
    scope?.resolve(PO_GUARDED_FILES_CONTRACT) ??
    scope?.resolve(PO_HOST_RUNTIME_CONTRACT)?.guardedFiles;
  return {
    path,
    paths: (environment) => new FileEditPaths(path, fileSystem, environment),
    timeline: (warn) => new TimelineStore(fileSystem, warn),
    snapshots: () => new NodeSnapshotStoreAdapter(path, fileSystem),
    manifests: () => new NodeTreeManifestAdapter(fileSystem),
    git: () => new NodeGitStatusAdapter(path, shell),
    workingFiles: () =>
      guardedFiles !== undefined
        ? new NodeWorkingFiles(path, fileSystem, guardedFiles)
        : new FileSystemWorkingFiles(path, fileSystem),
    presenceFiles: () => createFileSystemPresenceFiles(fileSystem),
    sessionFiles: (timelinePath, cwd, invocation) => readSessionFiles(path, fileSystem, timelinePath, cwd, invocation),
    readableRoots: readableRootsFor(path, scope),
    sweepAbandoned: (directory, keep) => sweepSessionState({ path, files: fileSystem, directory, keep }),
    clearOnClose: true,
  };
}
