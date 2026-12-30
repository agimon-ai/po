/**
 * Restricted, read-only projection of explicitly associated worktrees.
 *
 * Designed for proactive intelligence collection and wake inspection:
 * - Includes only worktrees where this session is the parent or child.
 * - Excludes unassociated ('other') worktrees, absolute filesystem paths,
 *   raw diffs, arbitrary repository scans, commands, mutations, and messages.
 * - Returns { available: false, reason: 'unavailable', worktrees: [] } in
 *   unsupported environments (missing cwd, non-git directory, or unavailable git).
 */

import type { WorktreeRecord, WorktreeSetupStage, WorktreeStatus } from '../../types/worktreeRegistry';
import type { WorktreeOperations } from '../worktreeOperations/shared';

export const WORKTREE_INSPECTION_MAX_WORKTREES = 16;
export const WORKTREE_INSPECTION_MAX_DIRTY_FILES = 20;
export const WORKTREE_INSPECTION_MAX_FILE_PATH_CHARS = 160;

export type WorktreeAssociation = 'parent' | 'child';

export interface WorktreeInspectionEntry {
  readonly id: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly status: WorktreeStatus;
  readonly setupStage?: WorktreeSetupStage;
  readonly relationship: WorktreeAssociation;
  readonly hasChanges: boolean;
  readonly dirtyCount: number;
  readonly dirtyFiles: readonly string[];
  readonly dirtyFilesTruncated?: boolean;
}

export interface WorktreeInspectionResult {
  readonly available: boolean;
  readonly reason?: 'unavailable';
  readonly worktrees: readonly WorktreeInspectionEntry[];
  readonly truncated?: boolean;
}

export interface WorktreeInspectionOptions {
  readonly sessionId: string;
  readonly cwd?: string;
  readonly operations: Pick<WorktreeOperations, 'list' | 'status'>;
  /** Optional explicit worktree id. Unassociated ids return an empty list without leaking existence. */
  readonly worktreeId?: string;
  readonly signal?: AbortSignal;
  /** Returns false once the owning session or namespace run is disposed. */
  readonly isActive?: () => boolean;
  readonly maxWorktrees?: number;
  readonly maxDirtyFiles?: number;
}

/** Returns 'parent' or 'child' only when the record is explicitly associated with sessionId. */
export function projectWorktreeAssociation(
  record: Pick<WorktreeRecord, 'parentSessionId' | 'sessionId'>,
  sessionId: string,
): WorktreeAssociation | undefined {
  if (record.parentSessionId === sessionId) return 'parent';
  if (record.sessionId === sessionId) return 'child';
  return undefined;
}

function unavailableResult(): WorktreeInspectionResult {
  return { available: false, reason: 'unavailable', worktrees: [] };
}

function sanitizeFileEntry(raw: string): string {
  // Strip control characters and collapse whitespace, then bound length.
  let cleaned = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    cleaned += code < 0x20 || code === 0x7f ? ' ' : raw[i];
  }
  const normalized = cleaned.replaceAll(/\s+/g, ' ').trim();
  if (normalized.length <= WORKTREE_INSPECTION_MAX_FILE_PATH_CHARS) return normalized;
  return `${normalized.slice(0, WORKTREE_INSPECTION_MAX_FILE_PATH_CHARS - 3)}...`;
}

function projectDirtyFiles(
  rawFiles: readonly string[],
  maxDirtyFiles: number,
): { dirtyFiles: readonly string[]; dirtyCount: number; dirtyFilesTruncated?: boolean } {
  const dirtyCount = rawFiles.length;
  const dirtyFilesTruncated = dirtyCount > maxDirtyFiles;
  const dirtyFiles = rawFiles
    .slice(0, maxDirtyFiles)
    .map(sanitizeFileEntry)
    .filter((entry) => entry.length > 0);
  return dirtyFilesTruncated ? { dirtyFiles, dirtyCount, dirtyFilesTruncated: true } : { dirtyFiles, dirtyCount };
}

/**
 * Inspect only explicitly associated worktrees for the given session.
 * Never mutates the registry, never emits raw diffs or absolute paths, and
 * degrades cleanly when git or the repository is unavailable.
 */
export async function inspectAssociatedWorktrees(
  options: WorktreeInspectionOptions,
): Promise<WorktreeInspectionResult> {
  options.signal?.throwIfAborted();
  if (options.isActive && !options.isActive()) return unavailableResult();
  if (!options.cwd || !options.sessionId) return unavailableResult();

  const maxWorktrees = Math.max(
    1,
    Math.min(options.maxWorktrees ?? WORKTREE_INSPECTION_MAX_WORKTREES, WORKTREE_INSPECTION_MAX_WORKTREES),
  );
  const maxDirtyFiles = Math.max(
    1,
    Math.min(options.maxDirtyFiles ?? WORKTREE_INSPECTION_MAX_DIRTY_FILES, WORKTREE_INSPECTION_MAX_DIRTY_FILES),
  );

  const requestedId = options.worktreeId === undefined ? undefined : options.worktreeId.trim();
  if (options.worktreeId !== undefined && !requestedId) {
    return { available: true, worktrees: [] };
  }

  const context = { inspectionOnly: true, cwd: options.cwd, sessionId: options.sessionId };
  let listed: WorktreeRecord[];
  try {
    listed = await options.operations.list(context);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return unavailableResult();
  }

  options.signal?.throwIfAborted();
  if (options.isActive && !options.isActive()) return unavailableResult();

  const associated = listed
    .map((record) => ({ record, relationship: projectWorktreeAssociation(record, options.sessionId) }))
    .filter(
      (item): item is { record: WorktreeRecord; relationship: WorktreeAssociation } =>
        item.relationship !== undefined && (requestedId === undefined || item.record.id === requestedId),
    )
    .sort((a, b) => a.record.id.localeCompare(b.record.id));

  const truncated = associated.length > maxWorktrees;
  const selected = associated.slice(0, maxWorktrees);
  const worktrees: WorktreeInspectionEntry[] = [];

  for (const { record, relationship } of selected) {
    options.signal?.throwIfAborted();
    if (options.isActive && !options.isActive()) return unavailableResult();

    let rawDirtyFiles: readonly string[] = [];
    if (record.status !== 'orphaned') {
      try {
        const status = await options.operations.status(context, record.id);
        rawDirtyFiles = status.dirtyFiles;
      } catch (error) {
        if (options.signal?.aborted) throw error;
        // Single-worktree status failure keeps the entry visible without failing the whole read.
        rawDirtyFiles = [];
      }
    }

    options.signal?.throwIfAborted();
    if (options.isActive && !options.isActive()) return unavailableResult();

    const { dirtyFiles, dirtyCount, dirtyFilesTruncated } = projectDirtyFiles(rawDirtyFiles, maxDirtyFiles);
    worktrees.push({
      id: record.id,
      branch: record.branch,
      baseRef: record.baseRef,
      status: record.status,
      ...(record.setupStage === undefined ? {} : { setupStage: record.setupStage }),
      relationship,
      hasChanges: dirtyCount > 0,
      dirtyCount,
      dirtyFiles,
      ...(dirtyFilesTruncated ? { dirtyFilesTruncated: true } : {}),
    });
  }

  return truncated ? { available: true, worktrees, truncated: true } : { available: true, worktrees };
}
