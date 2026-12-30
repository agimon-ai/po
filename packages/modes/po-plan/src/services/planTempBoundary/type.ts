import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

/** Inputs for checking whether a path stays strictly inside the session temporary folder. */
export interface PlanTempPathOptions {
  readonly path: Path.Path;
  readonly cwd: unknown;
  readonly tempDir: unknown;
  readonly fileSystem: FileSystem | undefined;
  readonly allowRoot?: boolean;
}
