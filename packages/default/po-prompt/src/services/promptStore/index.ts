import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { SavedPromptStore } from '../../types/prompt';
import { createFileSystemSavedPromptStore, promptsDirectory } from '../fileSystemPromptStore';

/**
 * Saved prompts on disk, as Pi prompt templates, for callers that own their process.
 *
 * DESIGN PATTERNS:
 * - Writes into Pi's own global prompts directory, so `/<name>` resolves on the
 *   next start with no resource contribution from this package.
 * - The caller supplies the environment, home directory, host paths and an admitted
 *   filesystem; this module only resolves the directory and delegates to the
 *   portable store in src/services/fileSystemPromptStore.
 *
 * AVOID:
 * - Inventing a parallel store. The template file is the only source of truth.
 */

export interface PromptsDirectoryOptions {
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  path: Pick<Path.Path, 'join' | 'resolve'>;
}

export interface NodeSavedPromptStoreOptions extends PromptsDirectoryOptions {
  fs: FileSystem;
}

/** `<agentDir>/prompts`, honouring the same override Pi itself reads. */
export function resolvePromptsDirectory(options: PromptsDirectoryOptions): string {
  return promptsDirectory(options.env, options.home, options.path);
}

export function createNodeSavedPromptStore(options: NodeSavedPromptStoreOptions): SavedPromptStore {
  return createFileSystemSavedPromptStore({
    fs: options.fs,
    path: options.path,
    directory: resolvePromptsDirectory(options),
  });
}
