import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Effect, Path } from 'effect';

export interface LlmConfigOptions {
  readonly run: <A, E>(program: Effect.Effect<A, E>) => Promise<A>;
  readonly fs: () => FileSystem | undefined;
  readonly path: Path.Path;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly homeDirectory?: string;
}
