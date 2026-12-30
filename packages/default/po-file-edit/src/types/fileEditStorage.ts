import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { Path } from 'effect';

import type { IFileEditPaths } from './fileEditPaths';
import type { GitStatusPort } from './gitStatus';
import type { PresenceFiles } from './presenceFiles';
import type { SnapshotStorePort } from './snapshotStore';
import type { ITimelineStore } from './timelineStore';
import type { TreeManifestPort } from './treeManifest';
import type { FilesItemView } from './webFiles';
import type { WorkingFilesPort } from './workingFiles';

type Environment = Readonly<Record<string, string | undefined>>;

/** The folders outside the working directory that the preview route may also read. */
export type ReadableRoots = () => readonly string[] | Promise<readonly string[]>;

/**
 * Everything this package needs from the host to keep a session's file history.
 *
 * The routes, the tracker and the dock decide what to record and what to show.
 * This is where the host's files come in: Node reads the real file system and
 * a Durable Object reads the one its session was given.
 *
 * Declared here, not beside its implementation: services may import types but
 * never adapters.
 */
export interface FileEditStorage {
  readonly path: Path.Path;
  /** Paths for a session's state, named from the environment the host admitted for it. */
  paths(environment?: Environment): IFileEditPaths;
  timeline(warn?: (message: string) => void): ITimelineStore;
  snapshots(): SnapshotStorePort;
  manifests(): TreeManifestPort;
  git(): GitStatusPort;
  workingFiles(): WorkingFilesPort;
  presenceFiles(): PresenceFiles;
  /** The rows the files dock lists for one timeline. */
  sessionFiles(timelinePath: string, cwd: string, invocation?: PoInvocation['Service']): Promise<FilesItemView[]>;
  /** Resolves the extra readable folders (the plans directory) from the host's own config. */
  readableRoots(request: { cwd: string; environment: Environment; homeDirectory?: string }): ReadableRoots;
  /**
   * Removes state that sessions abandoned without cleaning up. Absent where
   * state belongs to a single session and goes with it.
   */
  sweepAbandoned?(directory: string, keep: string): Promise<number>;
  /**
   * Whether closing the session clears its timeline and snapshots. Where a
   * session is released when idle and rebuilt on the next connection, closing
   * is not the end of the session, so its history must outlive it.
   */
  readonly clearOnClose: boolean;
}
