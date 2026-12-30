import { Data } from 'effect';

export class AuthorTransportError extends Data.TaggedError('AuthorTransportError')<{
  message: string;
  cause: unknown;
}> {}
