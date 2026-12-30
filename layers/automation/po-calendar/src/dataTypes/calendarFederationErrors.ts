import { Data } from 'effect';

export class CalendarReadError extends Data.TaggedError('CalendarReadError')<{
  readonly message: string;
  readonly status: number;
}> {}
