import { Data } from 'effect';

export class AuthorBridgeError extends Data.TaggedError('AuthorBridgeError')<{
  readonly message: string;
  readonly status: 400 | 404 | 409 | 503;
}> {}
