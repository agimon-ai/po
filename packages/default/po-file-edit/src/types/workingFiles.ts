import type { FileEditsWorkingView } from './fileEditsApi';

/** How a manual save ended, in the terms the route answers with. */
export type SaveOutcome =
  | { readonly status: 'saved'; readonly hash: string }
  /** The file no longer holds what the reader opened; `hash` is what it holds now. */
  | { readonly status: 'stale'; readonly hash: string }
  | { readonly status: 'unreadable'; readonly reason: string }
  /** The path stopped naming the file that was checked, so nothing was written. */
  | { readonly status: 'moved' };

/** How a delete ended. A file that was already gone counts as removed. */
export type RemoveOutcome =
  | { readonly status: 'removed' }
  | { readonly status: 'outside' }
  | { readonly status: 'failed'; readonly reason: string };

export interface SaveRequest {
  readonly filePath: string;
  /** The session directory the path has already been shown to sit in. */
  readonly root: string;
  readonly content: string;
  /** The hash the reader loaded. */
  readonly expectedHash: string;
}

/**
 * The few things the routes need from the host's file system.
 *
 * Everything that decides whether a request may proceed lives in the routes and
 * is shared. What differs by host is how a file is read without being fooled by
 * a link, and how a write or a delete is made safe against the file moving
 * underneath it, so only those are asked of the host.
 *
 * Declared here, not beside its implementation: services may import types but
 * never adapters.
 */
export interface WorkingFilesPort {
  /** The file as the source view shows it, confined to `allowedRoot` when one is given. */
  readWorking(filePath: string, allowedRoot?: string): Promise<FileEditsWorkingView>;
  /**
   * Whether the candidate still sits inside the root once links are followed. A
   * path that does not exist yet passes, and the read reports it missing.
   */
  isRealPathInside(root: string, candidate: string): Promise<boolean>;
  /** Replaces the file's content if it still holds what the reader opened. May throw. */
  save(request: SaveRequest): Promise<SaveOutcome>;
  /** Removes the file. */
  remove(filePath: string, root: string): Promise<RemoveOutcome>;
}
