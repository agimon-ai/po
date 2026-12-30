import { Effect, Path } from 'effect';
export const artifactPath = Effect.runSync(Effect.provide(Path.Path, Path.layer));
