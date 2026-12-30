import type { SparsePolicyType } from '@agimon-ai/po-sparo';

export interface WorktreeConfig {
  setup?: string;
  sparse?: SparsePolicyType;
  defaults?: WorktreeSparseDefaults;
}

export interface WorktreeSparseDefaults {
  sparseProfile?: string;
  extraFolders?: string[];
}

/** The composition supplies admitted filesystem access and owns the reader's lifetime. */
export interface WorktreeConfigReaderInput {
  readTextFile(file: string): Promise<string>;
  readMetadata?(): Promise<unknown>;
}
