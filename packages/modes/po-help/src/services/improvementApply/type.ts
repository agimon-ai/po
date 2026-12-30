import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

/** Where and through what an approved improvement is read and written. */
export interface ImprovementFiles {
  readonly fs: FileSystem;
  readonly path: Path.Path;
  readonly configRoot: string;
  readonly homeDirectory?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}
