import { Data } from 'effect';

export class BodyError extends Data.TaggedError('BodyError')<{
  readonly message: string;
  readonly status: 400 | 413;
}> {}
