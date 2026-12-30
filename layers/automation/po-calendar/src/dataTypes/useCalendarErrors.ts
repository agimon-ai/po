import { Data } from 'effect';

/** A calendar read the server refused; `status` 401 or 403 means this level is not shared with the session. */
export class CalendarReadError extends Data.TaggedError('CalendarReadError')<{
  readonly message: string;
  readonly status: number;
}> {}
