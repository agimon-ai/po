import { Data } from 'effect';

export class CodexTokenRequestFailure extends Data.TaggedError('CodexTokenRequestFailure')<{
  readonly message: string;
}> {}
