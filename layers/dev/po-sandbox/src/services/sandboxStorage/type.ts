import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

/** What the shared sandbox storage helpers read and write through. */
export interface SandboxStorageDeps {
  readonly path: Path.Path;
  readonly fs: FileSystem;
  readonly context: Parameters<FileSystem['readTextFile']>[1];
  setMode(filePath: string, mode: number): Promise<void>;
}

/** A sandboxed workspace record from `workspaces.json`. */
export interface SandboxWorkspaceRecord {
  readonly id: string;
  readonly root: string;
}

/** The host Artifacts shelf and the Pi agent directory, both real paths. */
export interface SandboxShelf {
  readonly shelf: string;
  readonly agentDirectory: string;
}
