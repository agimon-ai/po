import { Effect, Path } from 'effect';

// Durable Object keys use the worker's POSIX namespace, independent of the deploying machine.
export const durableObjectPath = Effect.runSync(Effect.provide(Path.Path, Path.layer));
