import { Data } from 'effect';

export class DesignCheckError extends Data.TaggedError('DesignCheckError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
