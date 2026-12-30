import { Data } from 'effect';

export class RequestError extends Data.TaggedError('RequestError')<{
  readonly message: string;
  readonly status: 400 | 403 | 404 | 409 | 413;
}> {}
