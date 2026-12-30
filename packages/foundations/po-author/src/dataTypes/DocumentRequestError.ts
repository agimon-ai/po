import { Data } from 'effect';

/** A document request the host refuses for a stated reason, carrying the HTTP status it means. */
export class DocumentRequestError extends Data.TaggedError('DocumentRequestError')<{
  readonly message: string;
  readonly status: 400 | 403 | 404 | 409 | 412 | 413 | 429 | 503;
}> {}
