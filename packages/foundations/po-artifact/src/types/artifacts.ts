/** `linked` reads the artifact folders of the sessions this one started; its paths begin with the child's id. */
export type ArtifactScope = 'artifacts' | 'temporary' | 'linked';

/** Workflow owns the visibility of its reserved folders; `relativePath` is session-relative and starts with that folder. */
export type ArtifactWorkflowVisibility = (relativePath: string, kind: 'file' | 'directory') => boolean;

export interface ArtifactListTiming {
  readonly scope: ArtifactScope;
  readonly localWalkMs: number;
  readonly linkedFanoutMs: number;
  readonly spacesMs: number;
  readonly symlinkOpenMs: number;
  readonly cacheHit: boolean;
}

/** Opt-in for read-only session views. Links may point to regular files outside the session folder. */
export interface ArtifactReadOptions {
  followFileSymlinks?: boolean;
  /** Monotonic counter bumped whenever workflow visibility policies change. */
  workflowPolicyRevision?: () => number;
  /** Optional sub-stage timing observer for list operations. */
  onListTiming?: (timing: ArtifactListTiming) => void;
}
export interface ArtifactItem {
  /** Relative to its root: the session's artifact directory or temporary folder, or `<child id>/...` when linked. */
  path: string;
  name: string;
  size: number;
  modifiedAt: number;
}

export interface ArtifactSnapshot {
  items: ArtifactItem[];
  /** Host-admitted root used only to recognize session temporary-file references. */
  temporaryRoot?: string;
  error?: string;
  /** The folder holds more entries than one scan visits, so `items` is partial. Shallow files come first. */
  truncated?: true;
  /** Present only while po-space is bound: the spaces a session file can move to, Personal first. */
  spaces?: { id: string; label: string }[];
  /** Only in a `linked` listing: the child sessions its paths begin with. `removedAt` marks a removed child. */
  linked?: { id: string; name: string; removedAt?: string }[];
}

export interface ArtifactMoveResult {
  path: string;
  /** `@space:<id>/<path>` for the moved file. */
  reference: string;
  /** Set when the file was published but its session copy was kept. */
  partial?: string;
}

export interface ArtifactPreview {
  path: string;
  content: string;
  mimeType: string;
  unavailable?: boolean;
  reason?: string;
}

export interface ArtifactActions {
  reveal: boolean;
  share: boolean;
}

export interface ArtifactRevealResult {
  ok: true;
}

export interface ArtifactShareResult {
  url: string;
  expiresAt: number;
  maxDownloads: number;
}

export const artifactsChannelType = 'artifacts';
