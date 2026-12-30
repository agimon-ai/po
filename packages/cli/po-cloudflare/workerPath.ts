import { Effect, Path } from 'effect';

/** Worker filesystem helpers use POSIX paths independently of the build host. */
export const path = Effect.runSync(Effect.provide(Path.Path, Path.layer));
