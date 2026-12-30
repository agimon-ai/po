import { Data } from 'effect';

export class HelpSourceError extends Data.TaggedError('HelpSourceError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {
  get code() {
    return this.cause instanceof Error && 'code' in this.cause ? this.cause.code : undefined;
  }
}
