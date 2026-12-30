import { Data } from 'effect';

export class BrowserCapacityError extends Data.TaggedError('BrowserCapacityError')<{
  readonly reason: 'queue-full' | 'timeout' | 'context-limit' | 'page-limit';
  readonly message: string;
}> {}
