import { Data } from 'effect';

export class NotificationOperationError extends Data.TaggedError('NotificationOperationError')<{
  readonly cause: unknown;
}> {}
