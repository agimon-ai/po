import type { ArtifactWorkflowVisibility } from '@agimon-ai/po-artifact';
import type { Effect } from 'effect';

import type { VideoAssetKind } from '../../types/videoEditor';

type ProcessSignal = Exclude<import('effect/process').ChildProcess.Signal, 'SIGEMT'>;

export interface StudioProcess {
  readonly exitCode: number | null;
  readonly signalCode: ProcessSignal | null;
  onOutput(listener: (chunk: string) => void): void;
  onError(listener: (error: Error) => void): void;
  onExit(listener: (code: number | null, signal: ProcessSignal | null) => void): void;
  kill(signal?: ProcessSignal): void;
}

export interface StudioLauncher {
  /** Starts `hyperframes preview` bound to loopback for `dir` on `port` and returns its process handle. */
  spawn(dir: string, port: number): StudioProcess;
  freePort(): Promise<number>;
  fetch: typeof fetch;
}

export interface NoFollowStat {
  exists: boolean;
  isSymlink: boolean;
  isFile: boolean;
  isDirectory: boolean;
  size: number;
}

export interface AssetSourceLocation {
  scope: 'artifact' | 'workspace';
  root: string;
  /** Forward-slash relative path inside `root`. */
  relative: string;
  workflowVisible?: ArtifactWorkflowVisibility;
}

export interface ProjectMediaEntry {
  name: string;
  size: number;
  updatedAt: string;
}

export interface ProjectAssetEntry extends ProjectMediaEntry {
  kind: VideoAssetKind;
}

export interface ProjectMediaListing {
  sourceSha256: string;
  assets: ProjectAssetEntry[];
  assetsTruncated: boolean;
  renders: ProjectMediaEntry[];
  rendersTruncated: boolean;
}

export interface NodeFileGuard {
  inspectNoFollow(filePath: string): Promise<NoFollowStat>;
  ensureSafeSubdir(root: string, parentDir: string, subdirName: string): Promise<string>;
  writeFileNoFollow(filePath: string, data: Uint8Array | string): Promise<void>;
  /**
   * Opens `relative` under the session artifact folder through Artifacts' guarded reader: no links in any segment,
   * no traversal, no workflow folders. Refusals arrive as `VideoEditorError` with Artifacts' status.
   */
  inspectArtifact(
    root: string,
    relative: string,
    workflowVisible?: ArtifactWorkflowVisibility,
  ): Promise<{ size: number }>;
  /** Lists `<dir>/assets` media and `<dir>/renders` MP4s newest-first before capping, plus composition `sourceSha256`. */
  listProjectMedia(options: {
    root: string;
    dir: string;
    compositionFile: string;
    maxEntries?: number;
  }): Effect.Effect<ProjectMediaListing, Error>;
  /** Validates a source media file without copying (used for `already_in_project` checks). */
  validateMediaSource(source: AssetSourceLocation): Promise<{ kind: VideoAssetKind; size: number }>;
  /**
   * Copies an admitted session artifact or workspace media file into `<destRoot>/<destParentSegments>/assets/<targetName>`
   * using platform-bound no-follow filesystem guards. Never overwrites existing files.
   */
  importAssetFile(options: {
    source: AssetSourceLocation;
    destRoot: string;
    destParentSegments: string[];
    targetName: string;
    signal?: AbortSignal;
  }): Promise<{ status: 'copied' | 'already_present'; kind: VideoAssetKind; size: number }>;
}
