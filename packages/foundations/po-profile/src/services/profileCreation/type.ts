import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';
import type { Static } from 'typebox';

import type { CreateProfileSchema } from '../../schemas/apiContracts';

export type CreateProfileRequest = Static<typeof CreateProfileSchema>;

export interface CreateProfileDependencies {
  readonly path: Path.Path;
  readonly fs: FileSystem;
  /** The host's explicit home; `~/.po` is resolved from it exactly as the profile loader does. */
  readonly homeDirectory: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly context: Parameters<FileSystem['readTextFile']>[1];
}
