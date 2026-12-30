import type { ArtifactWorkflowVisibility } from '@agimon-ai/po-artifact';
import type { FileSystem, PoGuardedFiles } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { CanvasDocument } from '../../schemas/canvasDocument';

/** What every canvas file operation needs from the session that asks for it. */
export interface CanvasFileContext {
  readonly path: Path.Path;
  /** The session working directory; workspace boards stay under its canonical path. */
  cwd: string;
  /** The session's `po/fs`. */
  fileSystem: FileSystem;
  /** The host's descriptor-checked local disk; board saves use it instead of `fileSystem` when bound. */
  guardedFiles?: PoGuardedFiles;
  /** The session identity and host-admitted environment that locate its artifact folder. */
  sessionId?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  /**
   * Which files under the artifact folder's private workflow area this session may see. Absent hides them all, as
   * Author's reads do; every canvas read, create and update applies the same rule.
   */
  workflowVisible?: ArtifactWorkflowVisibility;
  signal?: AbortSignal;
}

/**
 * Where a board lives. `path` is the canonical spelling clients use (`docs/a.canvas.json`,
 * `artifact:boards/a.canvas.json`, or `temporary:boards/a.canvas.json`); `root` is the canonical
 * admitted root and `relative` is the path under it.
 */
export interface CanvasLocation {
  kind: 'workspace' | 'artifact' | 'temporary';
  path: string;
  root: string;
  relative: string;
}

export interface CanvasReadResult {
  path: string;
  kind: CanvasLocation['kind'];
  document: CanvasDocument;
  sha256: string;
  writable: boolean;
}

export interface CanvasWriteResult {
  path: string;
  sha256: string;
}

export type CanvasFileStatus = 400 | 403 | 404 | 409 | 412 | 413 | 429 | 503;
