import { Data } from 'effect';

export class CalendarRequestError extends Data.TaggedError('CalendarRequestError')<{
  readonly message: string;
  readonly status: 400 | 403 | 404 | 409;
}> {}

export class CalendarQueueFailure extends Data.TaggedError('CalendarQueueFailure')<{ readonly cause: unknown }> {}
