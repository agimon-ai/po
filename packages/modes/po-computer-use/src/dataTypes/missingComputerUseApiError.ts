import { Data } from 'effect';

export class MissingComputerUseApiError extends Data.TaggedError('MissingComputerUseApiError')<{
  readonly message: string;
}> {}
