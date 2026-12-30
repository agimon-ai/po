import type { FileSystem } from '@agimon-ai/po-core/platform';

import type { WorktreeGit } from '../../types/worktreeRegistry';
import type { GitHostCapabilities } from '../gitHostCapabilities';

export interface SparoImportOptions {
  repositoryRoot: string;
  homeDirectory: string;
  environment: Readonly<Record<string, string | undefined>>;
  /** Deliberate cutover only. Stop the old provider before invoking this entry. */
  sourceProviderStopped: true;
  fs: Pick<FileSystem, 'readTextFile' | 'canonicalPath' | 'fileInfo'>;
  /** Bind to admitted host Git execution, never an ambient process environment. */
  git: Pick<WorktreeGit, 'listWorktreePaths' | 'currentBranch'>;
  signal?: AbortSignal;
  host?: Pick<GitHostCapabilities, 'fs' | 'path' | 'hostProcess'>;
}

export interface SparoImportResult {
  status: 'imported' | 'already-imported' | 'source-absent';
  imported: number;
  duplicates: number;
  source: string;
  destination: string;
}
