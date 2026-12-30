import { Data } from 'effect';

export class InvalidDbPrefix extends Data.TaggedError('InvalidDbPrefix')<{ readonly message: string }> {}
export class DbPrefixViolation extends Data.TaggedError('DbPrefixViolation')<{ readonly message: string }> {}

export class DbOpenError extends Data.TaggedError('DbOpenError')<{
  readonly operation: 'createDir' | 'setMode' | 'open';
  readonly rejection: unknown;
}> {}
