import { Data } from 'effect';

export class ScaffoldLockedError extends Data.TaggedError('ScaffoldLockedError')<{
  readonly message: string;
}> {
  readonly code = 'scaffold_locked' as const;
}

export class ScaffoldFenceError extends Data.TaggedError('ScaffoldFenceError')<{
  readonly message: string;
}> {
  readonly code = 'scaffold_locked' as const;
}
