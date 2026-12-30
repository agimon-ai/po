import { Data } from 'effect';

/** A refused root-bound save, with the HTTP status a route answers it with. */
export class RootBoundReplaceError extends Data.TaggedError('RootBoundReplaceError')<{
  readonly message: string;
  readonly status: 400 | 403 | 409 | 413;
}> {}
