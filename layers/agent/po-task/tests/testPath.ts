import native from 'node:path';

import { Effect, Path } from 'effect';
export const testPath = Path.make({ ...Effect.runSync(Effect.provide(Path.Path, Path.layer)), ...native });
