import type { RunDirectory, RunDirectoryEntry } from '../../schemas/workflowEngine';

export type RunDirectoryEntryStatus = 'missing' | 'initial' | 'populated' | 'empty' | 'incompatible' | 'inaccessible';

export type RunDirectoryEntryRelation = 'built-in' | 'input' | 'output' | 'future' | 'shared';

export interface RunDirectoryInspectedEntry {
  description: string;
  fingerprint?: string;
  kind: RunDirectoryEntry['kind'];
  path: string;
  producedBy: string[];
  relation: RunDirectoryEntryRelation;
  status: RunDirectoryEntryStatus;
}

export interface RunDirectoryInspection {
  description: string;
  entries: RunDirectoryInspectedEntry[];
  jobName?: string;
  runDir: string;
}

export interface RunDirectorySnapshot {
  fingerprints: Record<string, string | undefined>;
}

export interface StepArtifactSnapshot {
  fingerprint?: string;
  path: string;
  /** A job's output may be a directory; a step's own artifacts are files. */
  kind?: 'file' | 'directory';
  /** What the run directory says it holds, so a reminder can tell the agent what to write. */
  description?: string;
  /**
   * Set on a job's output: the job that must write it. Such an output counts as
   * written once it changed in any way since `fingerprint` and `mtimeMs` were
   * taken, removal included; a step's own artifact must also not be empty.
   */
  job?: string;
  mtimeMs?: number;
}

/**
 * What a declared entry holds now: `sha` hashes a file's content or a
 * directory's listing, or is `missing` or `inaccessible`; `mtimeMs` tells a
 * rewrite of the same content from no write at all.
 */
export interface RunDirectoryEntryState {
  sha: string;
  mtimeMs?: number;
}

/** The step a write is recorded against. */
export interface RunDirectoryWriter {
  job: string;
  step: string;
  /** The job run's id, which tells apart two runs of the same job in one workflow run. */
  jobId?: string;
}

/**
 * One change to a declared entry, as its sealed version records it. A record with
 * no job is a change made outside any step, such as the run directory being
 * created or a file edited between jobs.
 */
export interface RunDirectoryWrite extends RunDirectoryEntryState, Partial<RunDirectoryWriter> {
  path: string;
  at: string;
}

export interface StepArtifactWarning {
  path: string;
  status: 'empty' | 'inaccessible' | 'missing' | 'unchanged';
  description?: string;
}

export interface RunDirectoryInspectOptions {
  jobName?: string;
  jobOrder?: string[];
  planned?: boolean;
}

export type { RunDirectory };
