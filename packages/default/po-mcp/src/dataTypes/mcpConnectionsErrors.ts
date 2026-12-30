import { Data } from 'effect';

export class PrivateMcpLimitError extends Data.TaggedError('PrivateMcpLimitError')<{
  readonly message: string;
}> {}
