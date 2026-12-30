import { Data } from 'effect';

export class HelpActivationError extends Data.TaggedError('HelpActivationError')<{
  readonly message: string;
}> {}
