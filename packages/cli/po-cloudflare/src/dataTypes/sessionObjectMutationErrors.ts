import { Data } from 'effect';

export class SessionMutationError extends Data.TaggedError('SessionMutationError')<{
  readonly status: 413 | 503;
  readonly message: string;
}> {
  readonly retryAfter = 1;
}
