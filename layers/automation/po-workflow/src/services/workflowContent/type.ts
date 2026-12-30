import type { RunDirectoryEntry } from '../../schemas/workflowEngine';

/** The run whose run directory holds the working copies and their sealed versions. */
export interface WorkflowContentRun {
  readonly runId: string;
  readonly runDir: string;
}

export type WorkflowContentEntry = Pick<RunDirectoryEntry, 'path' | 'kind'>;

/**
 * What an entry holds now: `sha` hashes a file's bytes or a directory's listing, or is `missing`,
 * `inaccessible` or `incompatible:<kind>`. `bytes` is set for a readable file only.
 */
export interface WorkflowContentCapture {
  readonly sha: string;
  readonly size: number;
  readonly mtimeMs?: number;
  readonly bytes?: Uint8Array;
}
