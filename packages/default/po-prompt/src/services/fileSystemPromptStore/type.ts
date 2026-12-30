import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

/** Where saved prompt templates live: the filesystem to read and write, and the directory holding them. */
export interface FileSystemPromptStoreOptions {
  fs: FileSystem;
  path: Pick<Path.Path, 'join'>;
  directory: string;
}
